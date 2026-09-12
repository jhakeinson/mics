import type { RequestContext } from "@/lib/auth/request-context";
import { hasPermission } from "@/lib/authorization/permissions";
import type { AuditEntry } from "@/modules/audit";
// The narrow file rather than the barrel: the rendering is pure, and reaching
// it through `@/modules/audit` would pull the repository and the database
// client into a module whose whole job is to be a pure mapper.
import { renderAuditChanges, type RenderedAuditDiff } from "@/modules/audit/contract";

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
 *
 * **The diff is rendered here, and the three raw columns do not travel**
 * (#104). Two things make this the right seam and not the component:
 *
 * 1. §46's diff of a resident *is* resident data (§73), and what a given
 *    reader may be served depends on the grants they hold — which is a fact
 *    about the request, not about the row, so the repository cannot decide it
 *    and a `"use client"` component deciding it would be deciding it after the
 *    value had already been sent. `AuditEntryPayload` therefore has no
 *    `previousValues`, `newValues` or `changedFields` at all: there is no
 *    shape in which a restricted field can reach a browser to be hidden
 *    (CODING_STANDARDS 1.6).
 * 2. Both routes go through this one function, so the list and the single
 *    entry cannot answer the same row differently.
 */
export type AuditEntryPayload = Omit<
  AuditEntry,
  "createdAt" | "previousValues" | "newValues" | "changedFields"
> & {
  createdAt: string;
  /** What changed, labelled for this reader — `renderAuditChanges`'s answer. */
  changes: RenderedAuditDiff;
};

/**
 * The entry as this caller is served it.
 *
 * The context is the reader's, and it is a required argument rather than an
 * option with a default: a default would be an audience, and the one a
 * forgetful call site would get is the widest.
 */
export function auditEntryPayload(
  entry: AuditEntry,
  context: RequestContext,
): AuditEntryPayload {
  const { previousValues, newValues, changedFields, createdAt, ...rest } = entry;

  return {
    ...rest,
    createdAt: createdAt.toISOString(),
    changes: renderAuditChanges(
      {
        entityType: entry.entityType,
        action: entry.action,
        previousValues,
        newValues,
        changedFields,
      },
      { holds: (permission) => hasPermission(context, permission) },
    ),
  };
}
