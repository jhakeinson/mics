import { db } from "@/db/client";
import { apiDownload } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { openAuditTrailExport } from "@/modules/audit";
import { auditTrailQuery } from "@/modules/audit/list-contract";
import {
  contentDispositionAttachment,
  exportFilename,
  CSV_CONTENT_TYPE,
} from "@/modules/reports";
import { residentCalendarToday } from "@/modules/residents/calendar";
import { currentTenant } from "@/modules/tenants/current-tenant";

import { requireAuditExporter } from "../authorize";
import { auditReader } from "../reader";
import { auditedTrailExport, auditExportCsvStream } from "./payload";

/**
 * §54's export of §46's trail: the municipality's audit view as the reader has
 * it filtered, as a CSV file (PRD §21.3, §22.1, §46, §54, §62, §64, §73, §82,
 * §85; #133).
 *
 * ## It is the viewer, written to a file
 *
 * The same `auditTrailQuery` `GET /api/audit-logs` parses, unchanged — not a
 * schema of its own that happens to carry the same fields. That is what makes
 * "the rows in the file are the rows on the screen, in the same order" a
 * property of the code rather than a coincidence two handlers maintain: §46's
 * six filters reach `openAuditTrailExport` exactly as they reach
 * `listAuditLogs`, and both build their predicate with the same private
 * `auditTrailWhere` and read in the same `created_at, id` descending order.
 * A filter added to §46 lands in the file the day it lands on the screen.
 *
 * The contract is **total and per-field forgiving**, so a hand-edited or stale
 * address exports the whole trail rather than answering 422 — the same
 * trade §46's viewer makes, and the same one #79 made for the registry
 * (CODING_STANDARDS 2.1). It has no `municipalityId` and must never gain one;
 * zod strips what it does not name, so a caller appending one appends
 * something that takes no part in the answer (§14, §80). `barangayId` is §46's
 * *filter* and never a scope — the repository applies the actor's own first,
 * so a barangay administrator's file is their barangay's entries whatever the
 * address says (§22.1, §61).
 *
 * **The window is the one field this handler does not honour, and it cannot
 * widen anything.** §54's file is the whole filtered set, not the page on
 * screen; `streamAuditTrailPages` argues why dropping `limit` and `offset` is
 * safe in the only direction that matters. The count the entry records is the
 * size of that same set, which is also the `total` the viewer prints under its
 * pager for the same filters.
 *
 * ## The redaction is the viewer's, and there is no path around it
 *
 * Every cell is projected from an `AuditEntryPayload` — the object
 * `../payload.ts` builds for the screen — so §73's restriction is applied by
 * `renderAuditChanges` before anything reaches the encoder, and the raw
 * `previous_values` / `new_values` columns are not on the type the rows are
 * built from at all. `./payload.ts` is where that seam is argued and
 * `tests/unit/audit-export-redaction.test.ts` is what fails if a later change
 * reaches past it. The reader is resolved **once** for the request
 * (`../reader.ts`), for the reason the viewer resolves it once: §33's
 * capabilities are an `await`, and the answer is the same for every entry.
 *
 * ## Only the municipality's trail
 *
 * §21.4's platform trail is out of scope and is unreachable from here:
 * `requireAuditExporter` begins with `requireTenant`, which refuses a request
 * that names no municipality, and there is no route under
 * `src/app/api/platform/audit` that answers a file. A tenant reader asking for
 * one is asking for their own trail, which is what this serves.
 *
 * ## Authorization
 *
 * `requireAuditExporter` is §21.3's `org:report:export` **and**
 * `requireAuditReader`'s three, composed rather than restated, and it argues
 * there why there is no capability check and why there is no second
 * `users.status` read for §54's "checked against the database as well as the
 * session" (it is `resolveSession`'s already, for every route on `apiRoute`).
 *
 * Refused **before the query string is parsed**, so an actor who may not
 * export is refused whatever they filtered by, and the refusal cannot be used
 * to probe what has happened here (CODING_STANDARDS 7.2). A refusal is §85's
 * JSON even though a success is a file: `apiRoute` catches the throw and
 * `reportFailure` answers it, so a caller always gets one of two well-formed
 * things.
 *
 * ## The file is written as it is read (§82)
 *
 * The response body is a `ReadableStream`: `openAuditTrailExport` reads the
 * first page here — so a failure on it is still a refusal rather than a file
 * holding only a header — and the rest are read as the reader takes them.
 * `csvDocumentStream` enqueues the mark, the header and then a record per
 * entry. Nothing holds the set, so there is no ceiling on it.
 *
 * ## Addressing
 *
 * `/api/audit-logs/export` is a static segment beside `[id]`, and Next matches
 * static before dynamic — so this handler answers it and the single-entry
 * route never sees `export` as an id.
 *
 * `apiDownload` rather than `apiSuccess`: §85's `{ data }` envelope would be
 * the first line of the spreadsheet. The name comes from the hostname's own
 * tenant — `currentTenant()` is memoized for the request and is the same
 * resolution the whole pipeline ran on, so the municipality in the file name
 * is the municipality the entries are from and cannot be anything a caller
 * named (§13, §14, CODING_STANDARDS 1.1). The day is the municipality's own
 * calendar day rather than the server's, through the one reading of it this
 * application has (`residentCalendarToday`) — the same zone §46's date filter
 * turns a day into an instant against, so a file named for the 12th is a file
 * of the 12th as the trail means it.
 *
 * The pooled `db`: a read opens no transaction (CODING_STANDARDS 4.3). The
 * export is a read, and the one write on the path is §46's own account of it.
 */
export const GET = apiRoute(async (context, request) => {
  const scoped = requireAuditExporter(context);

  const query = auditTrailQuery.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  const [tenant, reader] = await Promise.all([currentTenant(), auditReader(scoped)]);

  /*
    Awaited, and it is the *first page* that is awaited rather than the file —
    `openAuditTrailExport` argues why at length. Without it a database failure
    on the first statement would reach the caller as a 200 and a file holding
    only a header row, indistinguishable from a filter that matched nothing;
    on a trail, that reads as "nothing was recorded", which is the worst thing
    this file could say wrongly.
  */
  const pages = await openAuditTrailExport(scoped, db, query);

  /*
    §46's account of the release, counted and written **before a byte is
    committed to** (ticket 132's machinery). Awaited here, above the response,
    because that is the whole of "the entry is written before the response body
    is returned": once `apiDownload` holds the stream the response is on its
    way, and an entry written after it records an export the reader already
    has.

    **It is written after the walk opens, and that ordering is this route's
    own** — ticket 132's export of the register writes first, and the
    difference is not an oversight. §54's file of the register can never
    contain the entry that accounts for it, because that entry is not a
    resident. §46's file *would*: the trail is the one thing in MICS whose
    export changes what there is to export. Written first, a reader's file
    would hold a row describing the act of producing that very file, and the
    recorded count — taken before the write — would disagree with the file by
    exactly one. Opening the walk first settles both: the keyset's first page
    is read before the entry exists, and every later page is strictly *older*
    than that page, so an entry appended at the newest end is ahead of the
    cursor and is never reached.

    The consequence is worth naming, because it is the other half of ticket
    132's trade rather than the same one: an export whose first page fails now
    writes **nothing**, where §54's export of the register writes an entry for
    a release that sent no bytes. Nothing is the honest record here — the walk
    never opened, so there was no release — and §46's criterion is that a
    failed export writes no *second* entry.

    It is also what makes the two refusal properties hold without a check of
    their own. `requireAuditExporter` threw above — and a MICS-deactivated
    actor was refused above *that*, at the session seam — so a refused export
    reaches neither statement and writes nothing. And a throw from either of
    them is still §85's JSON, because `csvDocumentStream` has not been
    constructed.
  */
  await auditedTrailExport(scoped, db, query);

  return apiDownload(auditExportCsvStream(scoped, db, pages, reader), {
    contentType: CSV_CONTENT_TYPE,
    contentDisposition: contentDispositionAttachment(
      exportFilename({
        // `requireTenant` inside the authorizer has already established that
        // this request has a municipality, so the resolution is a `TENANT`
        // here — the fallback is unreachable rather than a case being handled,
        // and it is a name rather than a throw because a file name is the last
        // place to fail a request that has already succeeded.
        municipality: tenant.kind === "TENANT" ? tenant.tenant.name : "",
        subject: "audit-trail",
        on: residentCalendarToday(),
      }),
    ),
  });
});
