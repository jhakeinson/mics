import type { RequestContext } from "@/lib/auth/request-context";

/**
 * What the audit writer needs to know about the request behind a mutation —
 * derived from the real `RequestContext` (ADR-0002) rather than restated, so
 * the two cannot drift apart.
 *
 * It stays the narrowest view the writer uses rather than the whole context,
 * for one reason: not every audit row has a request behind it. A Clerk webhook
 * (§16.3) and a background job have no session, no hostname and therefore no
 * `RequestContext`, and §46 still wants the row. They build this shape
 * directly; a route hands its `RequestContext` straight in.
 *
 * `municipalityId` is nullable here for the same reason
 * `audit_logs.municipality_id` is — see the column's comment in
 * `src/db/schema/audit-logs.ts`. `actorId` and `actorRole` are the mirrored
 * application user (§16.2) and the role held *at the time* (§46): a snapshot,
 * never a lookup, so a later promotion cannot rewrite what an old row says.
 * `correlationId` is the id the proxy minted, never one the client sent
 * (CODING_STANDARDS 2.2), and this phase mints no second one (§86).
 */
export type AuditRequestContext = Pick<
  RequestContext,
  "municipalityId" | "actorId" | "actorRole" | "correlationId"
> &
  /**
   * "Where appropriate", in §46's words — a background job or a webhook has no
   * client behind it, so both are optional here even though a request-borne
   * context always carries them.
   */
  Partial<Pick<RequestContext, "ipAddress" | "userAgent">>;
