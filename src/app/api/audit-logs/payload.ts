import type { AuditEntry } from "@/modules/audit";

/**
 * One audit event on the wire.
 *
 * `createdAt` is serialized here rather than left to `Response.json` to turn a
 * `Date` into a string behind the type's back: the payload type is what a
 * caller parses, so it says string.
 *
 * The actor is *not* resolved here, and #103 considered doing it here.
 * Resolution has to carry the tenant predicate — `audit_logs.actor_id` has no
 * foreign key, so an id naming another municipality's member must yield no one
 * — and a tenant predicate may only be written in a repository
 * (§61, CODING_STANDARDS 1.2; `tests/unit/tenant-repository-contract.test.ts`
 * fails if this file imports drizzle or the schema at all). So the repository
 * resolves it in the same statement that produced the rows, and this stays a
 * per-entry pure mapper with nothing to look up.
 */
export type AuditEntryPayload = Omit<AuditEntry, "createdAt"> & { createdAt: string };

export function auditEntryPayload(entry: AuditEntry): AuditEntryPayload {
  return { ...entry, createdAt: entry.createdAt.toISOString() };
}
