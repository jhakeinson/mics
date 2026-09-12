/**
 * The audit module's public surface. It is append-only on purpose: there is no
 * exported way to update or delete a row (CODING_STANDARDS 4.6, §46), and the
 * reader below does not change that.
 */
export type { AuditRequestContext } from "./context";
export { platformAuditContext } from "./platform-context";
export { buildAuditDiff, type AuditDiff, type AuditRecord } from "./diff";
export { writeAuditLog, type AuditEvent } from "./writer";
export {
  findAuditLog,
  listAuditLogs,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  type AuditActor,
  type AuditEntry,
  type AuditLogPage,
} from "./repository";
