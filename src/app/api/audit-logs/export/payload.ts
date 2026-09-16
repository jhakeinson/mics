import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { countAuditTrail, resolveAuditSubjects, type AuditEntry } from "@/modules/audit";
// The narrow file rather than the barrel above for the presentation, exactly
// as `../payload.ts` reaches for it: the rendering is pure, and these four are
// the same words the viewer's own components print.
import {
  auditActionLabel,
  auditActorRoleLabel,
  auditEntryTimeText,
  type RenderedAuditDiff,
  type RenderedValue,
} from "@/modules/audit/contract";
import { AUDIT_FILTER_FIELDS, type AuditTrailQuery } from "@/modules/audit/list-contract";
import {
  csvDocumentStream,
  recordReportExport,
  AUDIT_TRAIL_EXPORT_ACTION,
} from "@/modules/reports";

import { auditEntryPayload, type AuditEntryPayload } from "../payload";
import type { AuditReader } from "../subject";

/**
 * §54's file of §46's trail, composed out of the entries the viewer would have
 * shown (PRD §46, §54, §64, §73; #133).
 *
 * ## The whole point of this file is the seam it goes through
 *
 * Every row here is built from an **`AuditEntryPayload`** — the object
 * `../payload.ts` serialises for the viewer — and from nothing else. That is
 * the ticket's load-bearing requirement made structural rather than promised:
 *
 * `AuditEntryPayload` is `Omit<AuditEntry, "previousValues" | "newValues" |
 * "changedFields">`, so the three raw columns **do not exist on the type this
 * file's rows are projected from**. There is no shortcut available here. A
 * cell cannot be filled from `previous_value` or `new_value` because nothing
 * in scope holds them; what it can be filled from is `changes`, which is
 * `renderAuditChanges`'s answer for *this reader* — §73's restriction already
 * applied, §46's field names already turned into words, and `WITHHELD` already
 * standing where a value the reader may not see would have been.
 *
 * Reading the repository row directly would put in a file exactly what the
 * screen was careful not to show: §53's merge stores the survivor's whole §39
 * record, mobile number included (#96), and `AUDIT_ENTITIES` withholds it from
 * every audit reader. `tests/unit/audit-export-redaction.test.ts` is written
 * to fail if a later change reaches past this seam.
 *
 * ## The rendering is here, and the vocabulary is the trail's own
 *
 * `auditActionLabel`, `auditActorRoleLabel`, the subject's `kind` resolved at
 * serialisation and `RenderedValue`'s six cases are the same ones
 * `@/components/audit/audit-entry-list.tsx` paints. The words are imported
 * rather than restated, for `@/app/residents/labels`'s reason: a file that
 * spelled an action differently from the screen it was exported from would be
 * the screen and the file describing one event in two vocabularies
 * (CODING_STANDARDS 9.3).
 *
 * What the file drops is the markup and nothing else — a link becomes the name
 * it linked, a badge becomes a word, a definition list becomes a cell.
 *
 * ## Why the composition lives in the route's folder
 *
 * Nothing under `src/modules` imports from `src/app`, and `AuditEntryPayload`
 * is the route's type. Putting this in `@/modules/reports` would mean either
 * moving the payload into a module or rebuilding it there — and the second is
 * the second serialisation §73's restriction must not have.
 */

/**
 * The file's columns, which are the viewer's, in the order the entry reads on
 * screen.
 *
 * **Fixed, and not derived from the reader's permissions** — unlike §54's file
 * of the register, whose contact column is absent for a reader without the
 * grant (`residentExportColumns`). §46's restriction is not a column: it is
 * per *field of a diff*, decided inside `renderAuditChanges`, so two readers
 * holding different grants get the same seven headings and different contents
 * of the *Changes* cell. A column derived from a grant here would be a second
 * mechanism reading §73, and the one in `renderAuditChanges` is the one that
 * governs the screen.
 *
 * The subject is two columns rather than the one phrase the screen prints,
 * because a spreadsheet is filtered by column: *Resident* and *Ana Alonzo* are
 * two facts, and a reader sorting a thousand entries by what they concern
 * wants the kind on its own.
 *
 * Deliberately absent: the entry's `barangayId` and its `correlationId`, which
 * the viewer does not show either, and the subject's link, which is an address
 * for a browser rather than a fact about the event.
 */
export const AUDIT_EXPORT_HEADER = [
  "Recorded at",
  "Action",
  "Subject",
  "Subject name",
  "Actor",
  "Actor role",
  "Changes",
] as const satisfies readonly string[];

/**
 * One entry of the trail as one row of the file.
 *
 * Takes the payload and not the entry, which is the seam this file exists to
 * be — see the header. Pure, so `tests/unit/audit-export-redaction.test.ts`
 * drives it over hand-built payloads with no database and no request.
 */
export function auditExportCells(entry: AuditEntryPayload): readonly string[] {
  return [
    // The instant, in the municipality's zone and through the one formatter
    // the screen uses (`auditEntryTimeText`).
    auditEntryTimeText(entry.createdAt),
    // Labelled and never printed: `municipality_domain.assigned` is the
    // column's vocabulary (#104).
    auditActionLabel(entry.action),
    entry.subject.kind,
    // `""` and not the word "none": an entry whose subject cannot be named is
    // an ordinary state — several of §46's subjects are singular and have no
    // name — and an empty cell is what a spreadsheet reads as "no value here".
    entry.subject.name ?? "",
    auditExportActor(entry),
    entry.actorRole === null ? "" : auditActorRoleLabel(entry.actorRole),
    auditChangesText(entry.changes),
  ];
}

/**
 * Who acted, in the three cases `AuditActor` closes over — the same three
 * `AuditActorName` renders, and a fourth would be a compile error.
 *
 * The Clerk id is the whole of what §16.2's mirror knows: it holds a
 * membership and never a name or an email (#103). The role is not folded in
 * here because it is its own column: the row records it whether or not
 * anybody resolved, which is what makes `ROLE_ONLY` useful at all.
 *
 * The account's *current* deactivation — the screen's "Deactivated since"
 * badge — is deliberately not a column. It is a fact about the account today
 * rather than about the event, and a file of events that carried it would be a
 * file whose cells change meaning depending on when it was taken.
 */
function auditExportActor(entry: AuditEntryPayload): string {
  switch (entry.actor.kind) {
    case "USER":
      return entry.actor.clerkUserId;

    case "ROLE_ONLY":
      // Somebody acted and this tenant cannot say who. Saying the system did
      // would be a false statement in an audit trail rather than a missing one.
      return "Not identified";

    case "SYSTEM":
      return "The system";
  }
}

/**
 * What moved, as one cell.
 *
 * One cell rather than a pair of columns, because a diff has as many fields as
 * it has and a file cannot have a column per §39 field of a resident beside a
 * column per §27 parameter of a flag. One line per changed field, in the order
 * `changed_fields` states them, which is the order the screen lays them out
 * in — and the line carries both sides for an edit and one side for a
 * creation, exactly as `hasPrevious` decides for the screen.
 *
 * `\n` inside a cell is what RFC 4180's quoting is for, and the encoder
 * handles it (`@/modules/reports/csv`) — this is the case that file's header
 * names as the reason an encoder exists at all.
 *
 * An entry with no fields is an empty cell: §46 records that an actor invoked a
 * mutation even when it moved nothing, and such an entry is served by its
 * action and its subject alone.
 */
export function auditChangesText(changes: RenderedAuditDiff): string {
  return changes.fields
    .map((field) =>
      field.previous === null
        ? `${field.label}: ${renderedValueText(field.next)}`
        : `${field.label}: ${renderedValueText(field.previous)} → ${renderedValueText(field.next)}`,
    )
    .join("\n");
}

/**
 * One side of one changed field, as text.
 *
 * A switch over the closed union, which is #104's whole point carried into the
 * file: an absent value reads as *None* rather than as a blank cell, and a
 * withheld one **says so** rather than printing §73's marker or, worse, the
 * value behind it. A case forgotten here is a compile error.
 *
 * The words are `AuditValue`'s — *None*, *Not shown* — because the file and
 * the screen must not describe one entry two ways.
 */
function renderedValueText(value: RenderedValue): string {
  switch (value.kind) {
    case "NONE":
      return "None";

    case "WITHHELD":
      // The field's name travels and its value does not (§73). It is said
      // rather than left blank, because "there is something here you are not
      // being shown" is different from "there is nothing here" — and in a file
      // that difference is the whole of what the reader can act on.
      return "Not shown";

    case "TEXT":
    case "IDENTIFIER":
      return value.text;

    case "LIST":
      return value.items.join(", ");

    case "DETAILS":
      return value.entries.map((nested) => `${nested.label}: ${nested.text}`).join("; ");
  }
}

/**
 * The whole file as a stream of bytes: the mark, the header, and one record
 * per entry as the cursor reaches it (§82; #131's machinery, #133's rows).
 *
 * **The projection is lazy and the subjects are batched**, which is why this
 * takes pages rather than entries. `resolveAuditSubjects` answers a page in
 * one statement per entity type present on it — at most eleven, usually two or
 * three — so a page of a thousand entries costs what the viewer's page of
 * twenty does, per entry (#103, #106). A row-at-a-time source would have made
 * it one statement per entry, which is the cost the viewer refused.
 *
 * Nothing here holds more than one page, and `csvDocumentStream` holds one
 * chunk; the reader receives the first entries while the walk is still
 * producing the rest.
 *
 * An `AsyncIterable<AuditEntry[]>` rather than the repository's generator
 * type, because that is all this needs and it is what lets a test drive it
 * from a hand-written generator.
 */
export function auditExportCsvStream(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  pages: AsyncIterable<AuditEntry[]>,
  reader: AuditReader,
): ReadableStream<Uint8Array> {
  async function* cells(): AsyncGenerator<readonly string[]> {
    for await (const page of pages) {
      const subjects = await resolveAuditSubjects(context, db, page);

      for (const entry of page) {
        yield auditExportCells(
          // The viewer's own serialisation, for this reader — §73's
          // restriction, §46's labels and #106's subject, all decided here and
          // nowhere else.
          auditEntryPayload(entry, reader, subjects.get(entry.id) ?? null),
        );
      }
    }
  }

  return csvDocumentStream(AUDIT_EXPORT_HEADER, cells());
}

/**
 * Counts §54's export of the trail and records it, before the file exists
 * (§46, §54, §64; #132's machinery, #133's release).
 *
 * ## The two statements, in this order, awaited
 *
 * The count first, because the entry carries it; the entry second, because
 * nothing may be sent until it is written. Both are above the stream in the
 * route handler, which is the whole of "the entry is written before the
 * response body is returned".
 *
 * `recordReportExport` is #132's and is reused rather than reimplemented: it
 * prefixes the filters with `filter.`, reads the actor and the resolved scope
 * off the context so the entry cannot disagree with the predicate the rows
 * were selected under, and writes `entity_id: null` because a release has no
 * single row behind it. What differs between the two exports is the action and
 * the word for the count, which is exactly what `ReportExportEvent` asks a
 * caller to name.
 *
 * ## What is recorded, and what is deliberately not
 *
 * §46's six filters, **as `auditTrailQuery` parsed them** —
 * `AUDIT_FILTER_FIELDS` walked rather than the fields listed again, so a
 * filter added to §46 is recorded on the day it lands, in the same way it
 * reaches the predicate and the file (#107). A filter nobody set is
 * `undefined`, and `recordReportExport` drops it: the entry names the filters
 * that were used, not the ones that exist.
 *
 * **The window is not recorded**, and its absence is a statement: §54's file
 * is the whole filtered set — `streamAuditTrailPages` reads neither `limit`
 * nor `offset` — so recording them would claim a bound the file did not have.
 *
 * **No filter of §46's is restricted**, unlike §54's file of the register,
 * whose `filter.q` carries §51's term and therefore possibly a mobile number.
 * The trail offers no free-text search at all; `AUDIT_ENTITIES` is where that
 * is argued, beside the fields themselves.
 *
 * ## The count
 *
 * `countAuditTrail` over the same `ScopedRequestContext` and the same query
 * the walk is opened with, through the same private predicate — which is what
 * makes the counted set and the streamed set one set rather than two that
 * agree today. It is the size of the filtered set at the moment the export
 * opened: exact for an export that completes, over-reporting for a cancelled
 * download, and over-reporting is the safe direction for a trail of releases
 * (#132's argument, unchanged).
 */
export async function auditedTrailExport(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: AuditTrailQuery,
): Promise<void> {
  const auditEntryCount = await countAuditTrail(context, db, query);

  await recordReportExport(context, db, {
    action: AUDIT_TRAIL_EXPORT_ACTION,
    count: { field: "auditEntryCount", value: auditEntryCount },
    filters: Object.fromEntries(AUDIT_FILTER_FIELDS.map((field) => [field, query[field]])),
  });
}
