/**
 * The audit module's public surface. It is append-only on purpose: there is no
 * exported way to update or delete a row (CODING_STANDARDS 4.6, §46), and the
 * reader below does not change that.
 */
export type { AuditRequestContext } from "./context";
export { platformAuditContext } from "./platform-context";
export { buildAuditDiff, type AuditDiff, type AuditRecord } from "./diff";
/**
 * The presentation layer, re-exported for server callers only. A `"use client"`
 * component must import `@/modules/audit/contract` directly — this barrel
 * re-exports the repository and the database with it (CODING_STANDARDS 6.6,
 * `tests/unit/client-server-boundary.test.ts`).
 */
export {
  renderAuditChanges,
  auditActionLabel,
  auditActionSummary,
  auditActorRoleLabel,
  auditEntityLabel,
  auditEntryTimeText,
  AUDIT_ACTIONS,
  AUDIT_ACTION_PRESENTATIONS,
  AUDIT_ENTITIES,
  AUDIT_ENTITY_TYPES,
  /**
   * #138's verification failure vocabulary, which the domains module derives
   * `VerificationFailureReason` from rather than restating — see its docblock
   * for why the dependency runs in this direction.
   */
  DOMAIN_VERIFICATION_FAILURE_VALUES,
  /** #139's activation failure vocabulary, derived from in the same direction. */
  DOMAIN_ACTIVATION_FAILURE_VALUES,
  /**
   * The role §46 records for a transition no session decided (#140). Exported
   * from the contract for the reason the two vocabularies above are: the module
   * that writes the column and the map that labels it are one constant rather
   * than two strings that drift.
   */
  SCHEDULED_JOB_ACTOR_ROLE,
  type AuditAction,
  type AuditActionPresentation,
  type AuditAudience,
  type AuditChangeSource,
  type AuditEntityPresentation,
  type AuditEntityType,
  type AuditFieldKind,
  type AuditFieldPresentation,
  type RenderedAuditDiff,
  type RenderedAuditField,
  type RenderedValue,
} from "./contract";
export { writeAuditLog, type AuditEvent } from "./writer";
export {
  auditTrailConditions,
  /**
   * §54's export of the trail (#133) — the count, the walk and the walk with
   * its first page already read.
   *
   * Three reads and no fourth: every one of them builds its predicate with the
   * same private `auditTrailWhere` the viewer's page does, which is what makes
   * the file's rows the screen's rows and the recorded count the size of that
   * same set. None of them is a write — the module is still append-only, and
   * §46's account of the release is `recordReportExport`'s, in
   * `@/modules/reports` (CODING_STANDARDS 4.6).
   */
  countAuditTrail,
  openAuditTrailExport,
  streamAuditTrailPages,
  AUDIT_EXPORT_PAGE_SIZE,
  findAuditLog,
  listAuditActors,
  listAuditLogs,
  listEntityAuditLogs,
  /**
   * The platform trail's read (#108). Beside the tenant's three rather than in
   * a surface of its own: they share `AuditEntry`, and a second barrel would be
   * a second place to forget that the trail has no update and no delete.
   */
  listPlatformAuditActors,
  listPlatformAuditLogs,
  type AuditActor,
  type AuditActorOption,
  type AuditEntityHistory,
  type AuditEntry,
  type AuditLogPage,
  type AuditPageWindow,
  type AuditSubject,
} from "./repository";
export { resolveAuditSubjects } from "./subjects";
export { resolvePlatformAuditSubjects } from "./platform-subjects";
/**
 * The window's schema, re-exported for server callers only, for the reason
 * above: a `"use client"` pager must import `@/modules/audit/list-contract`
 * directly.
 */
export {
  auditTrailQuery,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  type AuditTrailQuery,
} from "./list-contract";
