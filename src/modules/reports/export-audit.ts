import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";

/**
 * **Every export is accounted for: who took it, what they narrowed it to, what
 * bounded it and how much left** (PRD §46, §54, §64; #132).
 *
 * ## Why this is a module and not four lines in the route
 *
 * §54's export of the register is the first data release MICS performs and it
 * is not the last: #133 exports the audit trail itself, through this same
 * function and with an entry of its own. So the *shape* of a release record —
 * which facts it carries, how the filters are spelled, where the scope comes
 * from — is settled once, here, rather than copied into a second route and
 * then diverging. A future export writes one `AUDIT_ACTIONS` member, one
 * presentation and one call.
 *
 * It takes a `ScopedRequestContext` and derives the scope from it rather than
 * accepting one, which is the part most worth keeping out of a caller's hands:
 * the entry's account of what bounded the rows is read from the same resolved
 * scope the repository built its predicate from, so the two cannot disagree
 * (§22.1, §61, CODING_STANDARDS 1.2).
 *
 * ## It is written before the bytes, and that is the whole design
 *
 * The call belongs in the route handler *before* the response is constructed,
 * and awaited there. §46's requirement is that an export which fell over
 * halfway still has an entry — it is a release of everything already sent, and
 * an entry written on success only is missing exactly when it is wanted.
 *
 * That places it after authorization and before the first byte, which gives
 * the two refusal properties for free rather than by a separate check:
 *
 * - **A refused export writes nothing.** The authorizer throws above this
 *   call, so §21.3's refusal, the missing scope and §33's capability never
 *   reach it — and neither does a MICS-deactivated actor, who is refused
 *   further up still, at the session seam (`resolveSession` in
 *   `@/modules/auth/session`, CODING_STANDARDS 1.8). There is no second
 *   `users.status` read here and there must not be one.
 * - **A failed export writes no second entry.** There is one call on the path
 *   and nothing on the stream's side writes at all, so a page that fails
 *   mid-file leaves the one entry that was already written.
 *
 * ## The count it is given
 *
 * The size of the filtered set at the moment the export opened — see
 * `countResidentExport`, which argues why an exact tally is not available to
 * any server at any instant and why over-reporting is the safe direction. The
 * count is the caller's to produce, because only the caller knows the query
 * its own rows come from.
 *
 * ## No transaction, and that is not the usual answer
 *
 * CODING_STANDARDS 4.2 and §84 put an audit row inside the transaction of the
 * mutation it describes, so the two commit or roll back together. **There is
 * no mutation here.** An export is a read, reads open no transaction
 * (CODING_STANDARDS 4.3) and `neon-http` cannot open one in production at all
 * (`src/db/client.ts`). Wrapping this write in one of its own would buy
 * nothing: there is no second row for it to be atomic with, and rolling the
 * entry back is precisely what §46 refuses — the bytes would already be gone.
 *
 * `db` is still a parameter rather than the module client, for the reason
 * `writeAuditLog` takes one: a test drives it over its own handle, and #133
 * may have a handle of its own.
 */

/** §46's entity type, in the domain's vocabulary (CODING_STANDARDS 9.3). */
export const REPORT_EXPORT_ENTITY_TYPE = "report_export";

/**
 * §37's naming for §54's export of the register.
 *
 * The subject is `resident` and the entity type is `report_export` — the
 * `user.invited` shape, argued where the tuple declares it. #133's export of
 * the trail is `audit_trail.exported` against the same type.
 */
export const RESIDENT_EXPORT_ACTION = "resident.exported";

/**
 * §37's naming for #133's export of §46's trail.
 *
 * The second writer against `REPORT_EXPORT_ENTITY_TYPE`, and the one this file
 * was shaped for: the subject is the trail rather than a resident, so it is
 * its own action with its own count field — `auditEntryCount` — and the rest
 * of the machinery is unchanged. Nothing about a release's *shape* differs
 * between the two, which is what `ReportExportEvent` says by naming the count
 * rather than declaring one.
 *
 * Declared here rather than in `@/modules/audit`, beside the action it is a
 * sibling of, because this file is where §46's account of a data release lives
 * and because the trail's own module must not gain a writer: the export is a
 * read, and `writeAuditLog` reached through `recordReportExport` is the only
 * write on the path (CODING_STANDARDS 4.6).
 */
export const AUDIT_TRAIL_EXPORT_ACTION = "audit_trail.exported";

/**
 * One data release, as the facts that account for it.
 *
 * Deliberately not "a CSV": nothing here knows the file's format, its columns
 * or its name. An entry records that rows left and under what constraints,
 * which is true of any shape the bytes take.
 */
export type ReportExportEvent = {
  /** §37's event for this export — one per exported subject. */
  readonly action: string;
  /**
   * How many rows the export resolved to, under the field name this export's
   * own presentation labels it with.
   *
   * The field is named by the caller because the word differs per export and
   * the map is written from the writers: §54's is `residentCount`, labelled
   * *Residents in this export*, and #133's count of audit entries is a
   * different fact that deserves a different word. `AuditEntityPresentation`
   * holds the union of what every writer against `report_export` records,
   * which is exactly what that field is for.
   */
  readonly count: { readonly field: string; readonly value: number };
  /**
   * The query's filters, as the contract parsed them.
   *
   * Prefixed with `filter.` by this function rather than by the caller, so
   * every export files them the same way and a second export cannot spell them
   * differently. An `undefined` entry — a filter nobody set — is dropped by
   * `buildAuditDiff` and is absent from `changed_fields` rather than recorded
   * as null, so the entry names the filters that were *used*.
   *
   * The window belongs nowhere near this: §54's file is the whole filtered
   * set, so `limit` and `offset` took no part in it.
   */
  readonly filters: Readonly<Record<string, unknown>>;
};

/**
 * Appends the one entry that accounts for a data release.
 *
 * Answers with nothing, and that is deliberate rather than incidental: the
 * entry's readers are §46's trail and the municipality's viewer, and a test
 * that wants to see what this wrote should read it back the way a reader does
 * (`listAuditLogs`) rather than be handed the row. It also keeps this file
 * free of `@/db/schema` — it builds no query and touches no table but through
 * `writeAuditLog`, which is what `tests/unit/tenant-repository-contract.test.ts`
 * holds every non-repository to.
 */
export async function recordReportExport(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  event: ReportExportEvent,
): Promise<void> {
  const recorded: Record<string, unknown> = {
    // The mode, not the id: the resolved barangay is the row's own
    // `barangay_id` below, which is §46's scope column and what the viewer's
    // barangay filter reads. Writing it twice would be the second copy.
    scope: context.scope.kind,
    [event.count.field]: event.count.value,
    ...Object.fromEntries(
      Object.entries(event.filters).map(([field, value]) => [`filter.${field}`, value]),
    ),
  };

  await writeAuditLog(context, db, {
    entityType: REPORT_EXPORT_ENTITY_TYPE,
    /*
      Null, and it is one of §46's legitimate nulls — the one `writeAuditLog`
      has always named: a release has no single row behind it. Naming the first
      resident in the file, or the municipality, would claim the event was
      about that record.
    */
    entityId: null,
    action: event.action,
    // The actor's resolved scope, which for a release is also the event's: the
    // file is of that barangay's residents, and §46 wants the barangay an
    // event happened in.
    barangayId: context.scope.kind === "BARANGAY" ? context.scope.barangayId : null,
    /*
      A creation diff, because a release has no before. `buildAuditDiff` drops
      every `undefined` filter, so `changed_fields` names what was actually
      used, and the presentation's `creation: true` is what stops the entry
      rendering a column of "None" against a previous state that never existed.
    */
    diff: buildAuditDiff(null, recorded),
  });
}
