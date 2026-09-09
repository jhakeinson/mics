import type { AuditEntry } from "@/modules/audit";

/**
 * One audit event on the wire.
 *
 * `createdAt` is serialized here rather than left to `Response.json` to turn a
 * `Date` into a string behind the type's back: the payload type is what a
 * caller parses, so it says string.
 */
export type AuditEntryPayload = Omit<AuditEntry, "createdAt"> & { createdAt: string };

export function auditEntryPayload(entry: AuditEntry): AuditEntryPayload {
  return { ...entry, createdAt: entry.createdAt.toISOString() };
}
