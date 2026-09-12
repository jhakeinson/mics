import { hasPermission } from "@/lib/authorization/permissions";
import type { AuditActorOption, AuditEntry } from "@/modules/audit";
// The narrow file rather than the barrel: the rendering is pure, and reaching
// it through `@/modules/audit` would pull the repository and the database
// client into a module whose whole job is to be a pure mapper.
import { renderAuditChanges, type RenderedAuditDiff } from "@/modules/audit/contract";

import { auditSubjectPayload, type AuditReader, type AuditSubjectPayload } from "./subject";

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
 *
 * **The subject is resolved and decided here too** (#106), and for the second
 * of those reasons rather than the first: whether an entry offers a link to
 * the record it concerns depends on the grants the reader holds, so a
 * component deciding it would be deciding it after the address had been sent.
 * `entityType` and `entityId` stay on the payload beside it — the type is what
 * a filter names (#107) and the id is what a caller correlates by — but
 * neither is what a reader is shown: `subject` is.
 */
export type AuditEntryPayload = Omit<
  AuditEntry,
  "createdAt" | "previousValues" | "newValues" | "changedFields"
> & {
  createdAt: string;
  /** What changed, labelled for this reader — `renderAuditChanges`'s answer. */
  changes: RenderedAuditDiff;
  /** What the entry is about, and where this reader may go and read it. */
  subject: AuditSubjectPayload;
};

/**
 * The entry as this caller is served it.
 *
 * The reader is a required argument rather than an option with a default: a
 * default would be an audience, and the one a forgetful call site would get is
 * the widest. It is `AuditReader` rather than a bare context because §46's
 * links turn on §33's capabilities as well as §21.3's grants, and both are
 * resolved once for the request (`./reader.ts`) rather than per entry.
 */
export function auditEntryPayload(
  entry: AuditEntry,
  reader: AuditReader,
  /**
   * The subject's name, as `resolveAuditSubjects` resolved it for the whole
   * page — null when this tenant and this reader's scope cannot name it.
   *
   * Passed in rather than looked up, because the lookup is one query per
   * entity type over the *page* and this function is per entry: resolving here
   * would be the query-per-row #103 refused for the actor.
   */
  subjectName: string | null,
): AuditEntryPayload {
  const { previousValues, newValues, changedFields, createdAt, ...rest } = entry;

  return {
    ...rest,
    createdAt: createdAt.toISOString(),
    subject: auditSubjectPayload(entry, reader, subjectName),
    changes: renderAuditChanges(
      {
        entityType: entry.entityType,
        action: entry.action,
        previousValues,
        newValues,
        changedFields,
      },
      { holds: (permission) => hasPermission(reader.context, permission) },
    ),
  };
}

/**
 * What `GET /api/audit-logs` answers with: one page of the trail, and how much
 * trail there is behind it (§46, §82; #106).
 *
 * The window is echoed back rather than left implicit, for `UserListPayload`'s
 * reason: the values the caller sent may have been clamped — §82's ceiling is
 * the query's property, not the request's — and the viewer renders its own
 * pagination from what it was actually served.
 */
export type AuditTrailPayload = {
  entries: AuditEntryPayload[];
  total: number;
  limit: number;
  offset: number;
  /**
   * §46's actor filter's value set — who appears in *this* reader's trail
   * (#107).
   *
   * Answered by the endpoint rather than read from a roster route, for the
   * reason `listAuditActors` gives: §21.3 grants `org:audit:read` to an actor
   * who may hold no `org:user:read`, so the staff list is not theirs to see and
   * the people who acted in their own scoped trail are. Sending it beside the
   * page is what keeps the two answers to "who is in this trail" from
   * disagreeing — the options come from the same predicate the entries did.
   */
  actors: AuditActorOptionPayload[];
  /**
   * §46's barangay filter's options — this municipality's units, and empty for
   * a reader whose scope is already one of them.
   *
   * Empty rather than absent, and empty for a barangay-scoped reader on the
   * *screen's* account rather than the repository's: `auditBarangayFilter`
   * `and`s the filter on for everybody, so naming another unit is answered with
   * no entries whoever asks. Withholding the options is the UX half of that —
   * a control whose every value but one answers with nothing is not a control
   * (CODING_STANDARDS 1.6).
   */
  barangays: AuditFilterBarangayPayload[];
};

/**
 * One option of §46's actor filter, on the wire (#107).
 *
 * `AuditActorOption`'s two kinds, unchanged: the screen turns each into the
 * tagged value the address carries (`auditActorFilterValue`) rather than
 * receiving a pre-built string, so the payload says what an option *is* and the
 * contract stays the one place that knows how it is spelled.
 */
export type AuditActorOptionPayload = AuditActorOption;

/** One option of §46's barangay filter: the id the address carries and the
 * name a person reads. */
export type AuditFilterBarangayPayload = {
  id: string;
  name: string;
};
