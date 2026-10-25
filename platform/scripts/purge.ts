/**
 * Enforce the retention policy.
 *
 *   npm run agents:purge               report what is overdue, change nothing
 *   npm run agents:purge -- --confirm  actually destroy it
 *
 * This is the command the watchdog has been telling you to run. It did not
 * exist until now, which meant `purgeAfter` dates were set at collection,
 * counted by the watchdog, and never acted on.
 *
 * WHY DRY RUN IS THE DEFAULT
 * --------------------------
 * It destroys customer records irreversibly. A destructive command whose
 * default is to destroy is a command that eventually runs by accident, so the
 * default here reports and the destruction needs `--confirm` — the same shape
 * as `linkedin-poster.ts`, for the same reason.
 *
 * The policy itself — what is destroyed, what is kept as proof, and for how
 * long — lives in `src/lib/retention.ts`, not here. This file is the mechanism.
 *
 * The mechanism is split in two: `runPurge()` does the work against whatever
 * client it is handed and prints nothing, and `main()` is the command line
 * around it. That split is what lets `retention-test.ts` drive the real purge
 * against a throwaway copy of the database rather than asserting on source text.
 */

import { loadEnvConfig } from "@next/env";

import {
  datedModels,
  AUDIT_RETENTION_DAYS,
  KEEP_SIGNED_DOCUMENTS,
  REDACTED,
} from "../src/lib/retention";

const CONFIRM = process.argv.includes("--confirm");

export interface Row {
  what: string;
  action: "delete" | "redact" | "keep";
  count: number;
  note?: string;
}

/** Alias so a test can name the row type without re-declaring it. */
export type PurgeRow = Row;

/**
 * Count what is overdue and, when `opts.confirm` is set, act on it.
 *
 * Prints nothing and does not disconnect: the caller owns both the client and
 * the output. `opts.now` is injectable so a test is not time-dependent, and
 * `opts.target` is only the human-readable database name recorded on the audit
 * row — it is never used to decide what to destroy.
 */
export async function runPurge(
  db: import("@prisma/client").PrismaClient,
  opts: { confirm: boolean; now?: Date; target?: string },
): Promise<Row[]> {
  const CONFIRM = opts.confirm;
  const now = opts.now ?? new Date();
  const target = opts.target ?? "unknown";
  const rows: Row[] = [];

  // ---- 1. Which rows are past their date? -----------------------------
  const expired: Record<string, string[]> = {};
  for (const { label, model } of datedModels(db)) {
    const found = await model.findMany({ where: { purgeAfter: { lt: now } }, select: { id: true } });
    expired[label] = found.map((r) => r.id);
  }

  const leadIds = expired.lead ?? [];
  const conversationIds = expired.conversation ?? [];

  // ---- 2. Dependent personal data -------------------------------------
  // These relations are onDelete: SetNull, so without this step the content
  // outlives the person it belongs to. Redaction runs BEFORE the deletes,
  // because once leadId is null these rows can no longer be found.
  if (leadIds.length > 0) {
    const emails = await db.emailMessage.count({ where: { leadId: { in: leadIds } } });
    rows.push({
      what: "emailMessage.toEmail/subject/body",
      action: "redact",
      count: emails,
      note: "send record kept for CASL s.13",
    });

    const docWhere = KEEP_SIGNED_DOCUMENTS
      ? { leadId: { in: leadIds }, signedAt: null }
      : { leadId: { in: leadIds } };
    const docs = await db.document.count({ where: docWhere });
    const signedKept = await db.document.count({
      where: { leadId: { in: leadIds }, signedAt: { not: null } },
    });
    rows.push({ what: "document.bodyMd/signer*", action: "redact", count: docs });
    if (signedKept > 0) {
      rows.push({
        what: "document (signed)",
        action: "keep",
        count: signedKept,
        note: "CRA six-year record",
      });
    }

    const approvals = await db.approval.count({ where: { leadId: { in: leadIds } } });
    rows.push({
      what: "approval.payloadJson/title/summary",
      action: "redact",
      count: approvals,
      note: "decision trail kept",
    });

    if (CONFIRM) {
      await db.emailMessage.updateMany({
        where: { leadId: { in: leadIds } },
        data: { toEmail: REDACTED, subject: REDACTED, bodyText: REDACTED, bodyHtml: null },
      });
      await db.document.updateMany({
        where: docWhere,
        data: { bodyMd: REDACTED, signerName: null, signerEmail: null },
      });
      await db.approval.updateMany({
        where: { leadId: { in: leadIds } },
        data: { payloadJson: REDACTED, title: REDACTED, summary: REDACTED },
      });
    }
  }

  // Agent runs hold the visitor's own typed words in inputJson, for both an
  // expired lead and an expired conversation.
  if (leadIds.length > 0 || conversationIds.length > 0) {
    const where = {
      OR: [{ leadId: { in: leadIds } }, { conversationId: { in: conversationIds } }],
    };
    const runs = await db.agentRun.count({ where });
    rows.push({
      what: "agentRun.inputJson/outputJson",
      action: "redact",
      count: runs,
      note: "latency and status kept",
    });
    if (CONFIRM) {
      await db.agentRun.updateMany({
        where,
        data: { inputJson: REDACTED, outputJson: null, error: null },
      });
    }
  }

  // ---- 3. The dated rows themselves ------------------------------------
  for (const { label, model } of datedModels(db)) {
    const n = expired[label]?.length ?? 0;
    rows.push({ what: label, action: "delete", count: n });
    if (CONFIRM && n > 0) await model.deleteMany({ where: { purgeAfter: { lt: now } } });
  }

  // ---- 4. Audit rows, by age ------------------------------------------
  const auditCutoff = new Date(now.getTime() - AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const staleAudit = await db.auditEvent.count({ where: { createdAt: { lt: auditCutoff } } });
  rows.push({
    what: `auditEvent older than ${AUDIT_RETENTION_DAYS}d`,
    action: "delete",
    count: staleAudit,
  });
  if (CONFIRM && staleAudit > 0) {
    await db.auditEvent.deleteMany({ where: { createdAt: { lt: auditCutoff } } });
  }

  if (CONFIRM) {
    await db.auditEvent.create({
      data: {
        actor: "system",
        action: "retention.purged",
        subject: target,
        detail: JSON.stringify(rows.filter((r) => r.count > 0)).slice(0, 900),
      },
    });
  }

  return rows;
}

async function main() {
  loadEnvConfig(process.cwd());

  const { PrismaClient } = await import("@prisma/client");

  const db = new PrismaClient();

  // Which database is this? A purge that cannot tell you what it is about to
  // destroy is not a purge anybody should run.
  const url = (process.env.DATABASE_URL ?? "").trim();
  const target = url.startsWith("file:")
    ? `sqlite ${url.replace(/^file:/, "")}`
    : url.replace(/^postgres(ql)?:\/\/[^@]*@/, "").split(/[/?]/)[0] || "unknown";

  console.log(`\nRetention purge  ${CONFIRM ? "— CONFIRMED, WILL DESTROY" : "— dry run"}`);
  console.log(`target: ${target}`);
  console.log(`audit retention: ${AUDIT_RETENTION_DAYS} days`);
  console.log(`signed documents exempt: ${KEEP_SIGNED_DOCUMENTS}\n`);

  try {
    const rows = await runPurge(db, { confirm: CONFIRM, target });

    // ---- Report ----------------------------------------------------------
    const width = Math.max(...rows.map((r) => r.what.length), 10);
    let touched = 0;
    for (const r of rows) {
      if (r.action !== "keep") touched += r.count;
      const flag = r.count === 0 ? " " : r.action === "delete" ? "-" : r.action === "redact" ? "~" : "=";
      console.log(
        `  ${flag} ${r.what.padEnd(width)}  ${String(r.count).padStart(5)}  ${r.action}` +
          (r.note ? `  (${r.note})` : ""),
      );
    }

    console.log("");
    if (touched === 0) {
      console.log("Nothing is past its retention date. No action needed.\n");
    } else if (CONFIRM) {
      console.log(`Done. ${touched} row(s) destroyed or redacted. This cannot be undone.\n`);
    } else {
      console.log(`${touched} row(s) are overdue. Re-run with --confirm to act on them.\n`);
    }
  } finally {
    await db.$disconnect();
  }
}

// Only run the CLI when invoked directly — this file is imported by
// retention-test.ts, which drives runPurge() against a throwaway copy.
if (process.argv[1]?.endsWith("purge.ts")) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
