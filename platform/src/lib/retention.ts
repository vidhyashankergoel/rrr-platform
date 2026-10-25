/**
 * RETENTION POLICY
 *
 * PIPEDA Principle 5 requires personal information to be destroyed, erased or
 * made anonymous once the purpose for collecting it is fulfilled. The schema
 * has carried a `purgeAfter` date since it was written, and the watchdog has
 * counted overdue rows and told you to run `npm run agents:purge` — a command
 * that did not exist. Retention was documented and monitored, never enforced.
 *
 * The watchdog's own wording is the fair verdict on that state: "a retention
 * date nobody acts on is worse than none — it documents that you knew."
 *
 * WHY THIS IS NOT SIMPLY "DELETE THE EXPIRED ROWS"
 * ------------------------------------------------
 * Almost every relation to Lead is `onDelete: SetNull`, not `Cascade`. So
 * deleting an expired Lead leaves its sent emails, drafted documents and
 * approval payloads in place with `leadId` set to null — the personal data
 * survives, and is now detached from the person, which makes it *harder* to
 * answer a subject-access or deletion request than before the purge ran.
 *
 * Two obligations pull in opposite directions here:
 *
 *   • PIPEDA Principle 5 — destroy personal information when done with it.
 *   • CASL s.13 and CRA record-keeping — keep proof of what you sent, who
 *     approved it, and what was signed. s.13 puts the burden of proving a
 *     message was lawful on the sender, and records supporting a transaction
 *     must be kept six years.
 *
 * Deleting everything fails the second. Keeping everything fails the first.
 * So this policy separates the two: **destroy the content, keep the proof.**
 * An expired lead's email body and address are erased; the row recording that
 * a transactional message was sent on a date, and who approved it, remains.
 *
 * THE TWO NUMBERS THAT ARE JUDGEMENT CALLS
 * ----------------------------------------
 * Everything else here follows from the obligations above. These two are
 * policy choices, set conservatively, and are the ones to review:
 *
 *   1. AUDIT_RETENTION_DAYS (90) — how long security audit rows are kept.
 *   2. KEEP_SIGNED_DOCUMENTS (true) — whether a signed document is exempt.
 *
 * Both are deliberately single constants so changing the policy is a one-line
 * change rather than an archaeology exercise.
 */

import type { PrismaClient } from "@prisma/client";

/**
 * How long audit rows are kept, in days.
 *
 * AuditEvent has no per-row `purgeAfter` and does not need one: unlike a lead,
 * whose retention depends on the purpose it consented to, every audit row is
 * governed by the same policy, so age alone decides. Adding the column would
 * have meant a production migration to express a uniform rule.
 *
 * 90 days is long enough to investigate a credential attack across several
 * months of attempts and short enough that the table is not an indefinite
 * store of request metadata. These rows are also no longer a store of raw IP
 * addresses — the admin auth path hashes the source now.
 */
export const AUDIT_RETENTION_DAYS = 90;

/**
 * Whether a document that has been signed is exempt from the purge.
 *
 * True, deliberately. A signed document is evidence of a transaction, and the
 * CRA requires records supporting one to be kept six years — which outlives
 * any marketing-retention date on the lead it belongs to. Destroying a signed
 * contract to satisfy a 730-day lead retention would trade one compliance
 * failure for a worse one.
 *
 * Unsigned drafts carry no such obligation and are purged normally.
 */
export const KEEP_SIGNED_DOCUMENTS = true;

/**
 * The minimum surface a model needs to take part in the purge. Declared as an
 * interface rather than using Prisma's generated delegate types because those
 * differ per model and cannot be held in one list.
 */
interface DatedModel {
  count(args: { where: { purgeAfter: { lt: Date } } }): Promise<number>;
  findMany(args: {
    where: { purgeAfter: { lt: Date } };
    select: { id: true };
  }): Promise<{ id: string }[]>;
  deleteMany(args: { where: { purgeAfter: { lt: Date } } }): Promise<{ count: number }>;
}

/**
 * Every model carrying a per-row `purgeAfter`.
 *
 * One list, derived by hand from the schema, so that adding a dated model to
 * the schema and forgetting to purge it is a test failure rather than a quiet
 * indefinite retention. `retention-test.ts` compares this list against the
 * schema text and fails if they diverge.
 */
export function datedModels(db: PrismaClient): { label: string; model: DatedModel }[] {
  return [
    { label: "lead", model: db.lead as unknown as DatedModel },
    { label: "conversation", model: db.conversation as unknown as DatedModel },
    { label: "booking", model: db.booking as unknown as DatedModel },
    { label: "inboundMail", model: db.inboundMail as unknown as DatedModel },
    { label: "applicant", model: db.applicant as unknown as DatedModel },
  ];
}

/** The placeholder written over a redacted text field. */
export const REDACTED = "[purged]";
