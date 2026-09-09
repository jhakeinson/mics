/**
 * The audit module's public surface. It is append-only on purpose: there is no
 * exported way to update or delete a row (CODING_STANDARDS 4.6, §46).
 */
export type { AuditRequestContext } from "./context";
export { buildAuditDiff, type AuditDiff, type AuditRecord } from "./diff";
export { writeAuditLog, type AuditEvent } from "./writer";
