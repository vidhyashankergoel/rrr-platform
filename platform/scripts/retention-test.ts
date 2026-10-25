/**
 * RETENTION TESTS
 *
 * `src/lib/retention.ts` claims two things that are only true if something
 * checks them, and until this file existed nothing did:
 *
 *   1. "adding a dated model to the schema and forgetting to purge it is a
 *      test failure rather than a quiet indefinite retention" — Group 1 derives
 *      the list from the schema text and compares it to the policy list.
 *   2. "destroy the content, keep the proof" — Groups 3 and 4 run the real
 *      purge and then read the rows back, rather than asserting on source text.
 *
 * WHY IT RUNS AGAINST A COPY
 * --------------------------
 * The thing under test destroys customer records irreversibly. A test that
 * drives it needs real rows with real relations, so it copies `prisma/dev.db`
 * to a throwaway file in the system temp directory and points both the client
 * it creates and `process.env.DATABASE_URL` at the copy. Nothing here can
 * write to development data, and the copy is deleted in a `finally`.
 *
 *   npx tsx scripts/retention-test.ts
 */

import { loadEnvConfig } from "@next/env";
import { copyFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { OpsContext } from "../src/lib/agents/ops/types";
import type { Finding } from "../src/lib/agents/ops/watchdog";

loadEnvConfig(process.cwd());

let passed = 0;
const failures: string[] = [];

function check(name: string, ok: boolean, detail = "") {
  if (ok) passed += 1;
  else failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
}

function heading(text: string) {
  console.log(`\n${text}`);
}

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

async function main() {
  const source = path.resolve("prisma/dev.db");
  if (!existsSync(source)) {
    throw new Error(
      `No development database at ${source}. This suite needs real rows and relations to ` +
        "purge, so it copies that file. Create it with: npx prisma db push",
    );
  }

  const tmpPath = path.join(os.tmpdir(), `retention-test-${Date.now()}.db`);
  copyFileSync(source, tmpPath);

  // Point the ambient connection string at the copy as well. The client below
  // is explicit, but importing the watchdog pulls in `src/lib/db`, which builds
  // its own client from DATABASE_URL at module load. Repointing it means even
  // an accidental use of that client cannot reach development data.
  process.env.DATABASE_URL = `file:${tmpPath}`;

  const { PrismaClient } = await import("@prisma/client");
  const { datedModels, AUDIT_RETENTION_DAYS, REDACTED } = await import("../src/lib/retention");
  const { runPurge } = await import("./purge");
  const { inspect } = await import("../src/lib/agents/ops/watchdog");

  const db = new PrismaClient({ datasources: { db: { url: `file:${tmpPath}` } } });

  console.log(`copy under test: ${tmpPath}`);

  try {
    // =======================================================================
    heading("1. The policy list matches the schema");
    // =======================================================================
    // Derived from the schema text rather than written down twice, so adding a
    // dated model and forgetting `datedModels()` fails here.
    const schemaText = readFileSync(path.resolve("prisma/schema.prisma"), "utf8");
    const fromSchema = new Set<string>();
    for (const m of schemaText.matchAll(/model\s+(\w+)\s*\{([^}]*)\}/g)) {
      const name = m[1]!;
      const body = m[2]!;
      if (/\bpurgeAfter\b/.test(body)) fromSchema.add(name[0]!.toLowerCase() + name.slice(1));
    }
    const fromPolicy = new Set(datedModels(db).map((m) => m.label));

    const unpurged = [...fromSchema].filter((l) => !fromPolicy.has(l));
    const phantom = [...fromPolicy].filter((l) => !fromSchema.has(l));
    check(
      "every model with purgeAfter is in the purge policy",
      unpurged.length === 0 && phantom.length === 0,
      [
        unpurged.length ? `in the schema but never purged: ${unpurged.join(", ")}` : "",
        phantom.length ? `in the policy but not in the schema: ${phantom.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("; "),
    );
    console.log(
      `  ${fromSchema.size} dated model(s) in the schema, ${fromPolicy.size} in the policy: ` +
        `${[...fromPolicy].join(", ")}`,
    );

    // =======================================================================
    heading("2. Seed one person who is overdue and one who is not");
    // =======================================================================
    const expiredLead = await db.lead.create({
      data: {
        name: "Expiring Person",
        email: "expiring@example.test",
        purgeAfter: new Date(Date.now() - DAY),
      },
    });
    const freshLead = await db.lead.create({
      data: {
        name: "Current Person",
        email: "current@example.test",
        purgeAfter: new Date(Date.now() + 365 * DAY),
      },
    });

    const expiredEmail = await db.emailMessage.create({
      data: {
        leadId: expiredLead.id,
        toEmail: "expiring@example.test",
        subject: "Your enquiry",
        bodyText: "Hello Expiring Person, here are the details.",
        category: "TRANSACTIONAL",
      },
    });
    const freshEmail = await db.emailMessage.create({
      data: {
        leadId: freshLead.id,
        toEmail: "current@example.test",
        subject: "Keep me",
        bodyText: "Keep this body.",
      },
    });

    const approval = await db.approval.create({
      data: {
        leadId: expiredLead.id,
        kind: "OUTBOUND_EMAIL",
        title: "Reply to Expiring Person",
        summary: "A drafted reply",
        payloadJson: '{"body":"personal draft text"}',
      },
    });

    const agentRun = await db.agentRun.create({
      data: {
        leadId: expiredLead.id,
        agentKey: "qualifier",
        trigger: "chat",
        inputJson: '{"message":"what the visitor typed"}',
      },
    });

    const unsignedDoc = await db.document.create({
      data: {
        leadId: expiredLead.id,
        kind: "PROPOSAL",
        title: "Draft proposal",
        bodyMd: "Unsigned draft body",
        signedAt: null,
      },
    });
    const signedDoc = await db.document.create({
      data: {
        leadId: expiredLead.id,
        kind: "MASTER_SERVICES_AGREEMENT",
        title: "Signed MSA",
        bodyMd: "Signed contract body",
        signedAt: new Date(Date.now() - 10 * DAY),
        signerName: "Expiring Person",
        signerEmail: "expiring@example.test",
      },
    });

    const oldAudit = await db.auditEvent.create({
      data: {
        actor: "unknown",
        action: "admin.auth.failed",
        createdAt: new Date(Date.now() - (AUDIT_RETENTION_DAYS + 10) * DAY),
      },
    });
    const recentAudit = await db.auditEvent.create({
      data: {
        actor: "unknown",
        action: "admin.auth.failed",
        createdAt: new Date(Date.now() - HOUR),
      },
    });

    console.log(
      `  seeded: 2 leads, 2 emails, 1 approval, 1 agent run, 2 documents, 2 audit rows ` +
        `(overdue lead ${expiredLead.id})`,
    );

    // =======================================================================
    heading("3. A dry run reports and changes nothing");
    // =======================================================================
    const dryRows = await runPurge(db, { confirm: false });

    check(
      "the overdue lead survives a dry run",
      (await db.lead.findUnique({ where: { id: expiredLead.id } })) !== null,
    );
    check(
      "the email body survives a dry run",
      (await db.emailMessage.findUnique({ where: { id: expiredEmail.id } }))?.bodyText ===
        "Hello Expiring Person, here are the details.",
    );
    check(
      "a stale audit row survives a dry run",
      (await db.auditEvent.findUnique({ where: { id: oldAudit.id } })) !== null,
    );
    const dryLeadRow = dryRows.find((r) => r.what === "lead");
    check(
      "the dry run still reports the overdue lead",
      (dryLeadRow?.count ?? 0) > 0,
      `lead row reported ${dryLeadRow?.count ?? "nothing"}`,
    );
    console.log(
      `  reported ${dryRows.filter((r) => r.count > 0).length} non-empty row(s), wrote nothing`,
    );

    // =======================================================================
    heading("4. A confirmed purge destroys the content and keeps the proof");
    // =======================================================================
    await runPurge(db, { confirm: true });

    check(
      "the overdue lead is gone",
      (await db.lead.findUnique({ where: { id: expiredLead.id } })) === null,
    );
    check(
      "the lead whose date has not arrived is untouched",
      (await db.lead.findUnique({ where: { id: freshLead.id } })) !== null,
    );
    check(
      "only the overdue lead's dependents are redacted",
      (await db.emailMessage.findUnique({ where: { id: freshEmail.id } }))?.bodyText ===
        "Keep this body.",
      "the current lead's email body was redacted too",
    );

    const purgedEmail = await db.emailMessage.findUnique({ where: { id: expiredEmail.id } });
    check("the send record itself is kept for CASL s.13", purgedEmail !== null);
    check(
      "the recipient address and body are redacted",
      purgedEmail?.toEmail === REDACTED &&
        purgedEmail?.bodyText === REDACTED &&
        purgedEmail?.bodyHtml === null,
      `toEmail=${purgedEmail?.toEmail}, bodyHtml=${String(purgedEmail?.bodyHtml)}`,
    );

    const purgedApproval = await db.approval.findUnique({ where: { id: approval.id } });
    check("the approval row is kept as a decision trail", purgedApproval !== null);
    check(
      "the approval payload is redacted but the decision is not",
      purgedApproval?.payloadJson === REDACTED &&
        purgedApproval?.status === "PENDING" &&
        purgedApproval?.kind === "OUTBOUND_EMAIL",
      `payloadJson=${purgedApproval?.payloadJson}, status=${purgedApproval?.status}`,
    );

    const purgedRun = await db.agentRun.findUnique({ where: { id: agentRun.id } });
    check("the agent run is kept", purgedRun !== null);
    check(
      "the visitor's own words are redacted, the metrics kept",
      purgedRun?.inputJson === REDACTED && purgedRun?.agentKey === "qualifier",
      `inputJson=${purgedRun?.inputJson}, agentKey=${purgedRun?.agentKey}`,
    );

    check(
      "an unsigned draft is redacted",
      (await db.document.findUnique({ where: { id: unsignedDoc.id } }))?.bodyMd === REDACTED,
    );
    const keptSigned = await db.document.findUnique({ where: { id: signedDoc.id } });
    check(
      "a signed document is exempt as a CRA six-year record",
      keptSigned?.bodyMd === "Signed contract body" &&
        keptSigned?.signerEmail === "expiring@example.test",
      `bodyMd=${keptSigned?.bodyMd}, signerEmail=${String(keptSigned?.signerEmail)}`,
    );

    check(
      `an audit row older than ${AUDIT_RETENTION_DAYS} days is deleted`,
      (await db.auditEvent.findUnique({ where: { id: oldAudit.id } })) === null,
    );
    check(
      "a recent audit row is kept",
      (await db.auditEvent.findUnique({ where: { id: recentAudit.id } })) !== null,
    );

    const purgeAudits = await db.auditEvent.count({ where: { action: "retention.purged" } });
    check(
      "the purge records exactly one audit row of its own",
      purgeAudits === 1,
      `${purgeAudits} retention.purged row(s)`,
    );
    console.log("  content destroyed, send record / decision trail / signed contract kept");

    // =======================================================================
    heading("5. The watchdog notices a credential attack, and only then");
    // =======================================================================
    // A gate that has only ever passed may be asserting nothing, so this drives
    // it from below the threshold, through it, and into the escalated case.
    const ctx: OpsContext = { db, dryRun: true, now: new Date(), log: () => {} };
    const authFinding = (findings: Finding[]) =>
      findings.find((f) => f.what.includes("failed admin login"));

    await db.auditEvent.deleteMany({
      where: { action: { in: ["admin.auth.failed", "admin.auth.ok"] } },
    });
    const addAuthRows = async (action: string, count: number, at: Date) => {
      for (let i = 0; i < count; i++) {
        await db.auditEvent.create({ data: { actor: "unknown", action, createdAt: at } });
      }
    };

    await addAuthRows("admin.auth.failed", 9, new Date(Date.now() - HOUR));
    const below = authFinding(await inspect(ctx));
    check(
      "nine failed logins do not raise an alert",
      below === undefined,
      below ? `fired below its threshold: ${below.what}` : "",
    );
    console.log(`  9 failures: ${below ? "FIRED (wrong)" : "silent"}`);

    await addAuthRows("admin.auth.failed", 3, new Date(Date.now() - HOUR));
    const warned = authFinding(await inspect(ctx));
    check("twelve failed logins raise an alert", warned !== undefined, "the gate did not fire");
    check(
      "a run of failures alone is a warning",
      warned?.severity === "warning",
      `severity=${warned?.severity}`,
    );
    check("the alert counts every attempt", warned?.count === 12, `count=${warned?.count}`);
    console.log(`  12 failures: ${warned?.severity ?? "silent"}, count ${warned?.count ?? 0}`);

    await addAuthRows("admin.auth.ok", 1, new Date(Date.now() - 30 * 60 * 1000));
    const escalated = authFinding(await inspect(ctx));
    check(
      "a success after the failures is critical",
      escalated?.severity === "critical",
      `severity=${escalated?.severity}`,
    );
    check(
      "the alert says a login succeeded",
      (escalated?.what ?? "").includes("successful"),
      escalated?.what ?? "no finding",
    );
    check(
      "the fix is to rotate the token",
      (escalated?.fix ?? "").toLowerCase().includes("rotate"),
      escalated?.fix ?? "no finding",
    );
    console.log(`  12 failures + 1 success: ${escalated?.severity ?? "silent"}`);
  } finally {
    await db.$disconnect();
    rmSync(tmpPath, { force: true });
    rmSync(`${tmpPath}-journal`, { force: true });
  }

  console.log(`\n${"=".repeat(46)}`);
  console.log(` ${passed} passed, ${failures.length} failed`);
  console.log("=".repeat(46));
  if (failures.length) {
    console.log("\nFAILURES:");
    for (const f of failures) console.log(`  - ${f}`);
    console.log("");
  }
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
