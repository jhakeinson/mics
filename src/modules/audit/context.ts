/**
 * What the audit writer needs to know about the request behind a mutation.
 *
 * ADR 0002 makes tenant and actor travel explicitly, as the first parameter of
 * every module function, so that omitting them fails to compile rather than
 * silently writing an untenanted row. `writeAuditLog` takes this type in that
 * position for the same reason.
 *
 * It is deliberately the narrowest shape the writer uses, not the whole
 * request context. The full `RequestContext` — hostname-resolved tenant, Clerk
 * actor, scope — is a later ticket's, and it satisfies this type structurally
 * as long as it carries these fields, so nothing here has to change when it
 * lands.
 */
export type AuditRequestContext = {
  /**
   * The hostname-resolved tenant (CODING_STANDARDS 1.1), nullable for the same
   * reason `audit_logs.municipality_id` is — see the column's comment in
   * `src/db/schema/audit-logs.ts`.
   */
  readonly municipalityId: string | null;

  /**
   * The mirrored application user (§16.2), null when the system acted with no
   * user behind it, and the role that user held *at the time* (§46). The role
   * is a snapshot, not a lookup: a later promotion must not rewrite what an
   * old row says the actor was.
   */
  readonly actorId: string | null;
  readonly actorRole: string | null;

  /**
   * The id `correlationId()` in `src/lib/logging/server.ts` read off the
   * request — the one the proxy minted, never one the client sent
   * (CODING_STANDARDS 2.2). This phase mints no second id: an audit row and
   * the request's log lines have to be readable together (§86).
   */
  readonly correlationId: string;

  /**
   * "Where appropriate", in §46's words — a background job or a webhook has no
   * client behind it, so both are optional rather than nullable-and-required.
   */
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
};
