import { db } from "@/db/client";
import { apiDownload } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import {
  contentDispositionAttachment,
  exportFilename,
  residentExportColumns,
  CSV_CONTENT_TYPE,
} from "@/modules/reports";
import { exportResidents, resolveClassificationBasis } from "@/modules/residents";
import { residentListQuery } from "@/modules/residents/list-contract";
import { currentTenant } from "@/modules/tenants/current-tenant";

import { requireResidentExporter } from "../authorize";
import { residentExportCsv } from "./payload";

/**
 * §54's export: the registry as the reader has it filtered, as a CSV file
 * (PRD §50, §50.1, §51, §52, §53, §54, §21.3, §33, §73, §82; #128).
 *
 * ## It is the list, written to a file
 *
 * The same `residentListQuery` `GET /api/residents` parses, unchanged — not a
 * schema of its own that happens to carry the same fields. That is what makes
 * "the rows in the file are the rows on the screen, in the same order" a
 * property of the code rather than a coincidence two handlers maintain: §52's
 * filters, §51's term and §50's order reach `exportResidents` exactly as they
 * reach `listResidents`, and both build their predicate with the same private
 * `residentSelection`. A filter added to §52 lands in the file the day it lands
 * on the screen.
 *
 * The contract has no `municipalityId` and must never gain one; zod strips what
 * it does not name, so a caller appending one appends something that takes no
 * part in the answer (§14, §80). `barangayId` is §52's *filter* and never a
 * scope — the repository applies the actor's own first and drops the filter
 * entirely for a barangay-scoped actor, so a barangay user's file is their
 * barangay's residents whatever the address says (§22.1, §52, §61).
 *
 * **The window is the one field this handler does not honour, and it cannot
 * widen anything.** §54's file is the whole filtered set, not the twenty rows
 * on screen; `exportResidents` argues why dropping `limit` and `offset` is safe
 * in the only direction that matters, and what bounds the answer instead.
 *
 * **§47's archived and §44's merged records are out of the file because they
 * are out of the list** — through `residentLifecycle` in the registry's own
 * repository, never a fresh `status = 'ACTIVE'` written here. A hand-written
 * clause would also lose the partial index #81 added and #91 realigned, with
 * nothing in the pull-request gate failing (#80).
 *
 * ## The columns are the caller's permissions and nothing else
 *
 * `residentExportColumns` derives the header from §21.3, and the one restricted
 * column today — §51's mobile number — is **absent** rather than blank for a
 * reader without `RESIDENT_CONTACT_PERMISSION`. The repository declines to
 * select the value for the same caller, so it does not leave the database
 * either.
 *
 * Nothing about which columns a reader has *hidden on screen* reaches here, and
 * there is no parameter it could arrive in. §50.1 makes column visibility client
 * state in `localStorage`; `src/app/residents/use-visible-columns.ts` imports
 * nothing that builds an address and is imported by nothing that does. So two
 * readers holding the same permissions get identical files from identical
 * filters, whatever either of them has tidied away.
 *
 * ## Authorization
 *
 * `requireResidentExporter` is §21.3's `org:report:export` **and** the read's
 * own three checks, in §33's order, with the capability last — and it argues
 * there why the capability is `resident_registry` rather than
 * `advanced_reports`, and why there is no second `users.status` read here for
 * §54's "checked against the database as well as the session" (it is
 * `resolveSession`'s already, for every route on `apiRoute`).
 *
 * Refused **before the query string is parsed**, so an actor who may not export
 * is refused whatever they filtered by, and the refusal cannot be used to probe
 * which residents exist (CODING_STANDARDS 7.2). A refusal is §85's JSON even
 * though a success is a file: `apiRoute` catches the throw and `reportFailure`
 * answers it, so a caller always gets one of two well-formed things.
 *
 * ## The file itself
 *
 * `apiDownload` rather than `apiSuccess`: §85's `{ data }` envelope would be the
 * first line of the spreadsheet. The name comes from the hostname's own tenant
 * and the registry's day — `currentTenant()` is memoized for the request and is
 * the same resolution the whole pipeline ran on, so the municipality in the file
 * name is the municipality the rows are from and cannot be anything a caller
 * named (§13, §14, CODING_STANDARDS 1.1). The day is the classification basis's
 * `asOf`, which is the day every age in the file was computed on — so a file
 * exported across midnight is named for the ages it actually holds (ADR-0020).
 *
 * The pooled `db`: a read opens no transaction (CODING_STANDARDS 4.3). One
 * basis for the whole file, resolved before the rows because §52's age-group
 * filter is translated into a range of dates of birth from it — the same
 * ordering, and the same reason, as `GET /api/residents` (ADR-0020, #79).
 */
export const GET = apiRoute(async (context, request) => {
  const scoped = await requireResidentExporter(context);

  const query = residentListQuery.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  const [basis, tenant] = await Promise.all([
    resolveClassificationBasis(scoped, db),
    currentTenant(),
  ]);

  // Resolved once and handed to the header and to every row, so a withheld
  // column cannot be absent from one and present in the other.
  const columns = residentExportColumns(scoped);
  const rows = await exportResidents(scoped, db, query, basis);

  return apiDownload(residentExportCsv(rows, { columns, basis }), {
    contentType: CSV_CONTENT_TYPE,
    contentDisposition: contentDispositionAttachment(
      exportFilename({
        // `requireTenant` inside the authorizer has already established that
        // this request has a municipality, so the resolution is a `TENANT`
        // here — the fallback is unreachable rather than a case being handled,
        // and it is a name rather than a throw because a file name is the last
        // place to fail a request that has already succeeded.
        municipality: tenant.kind === "TENANT" ? tenant.tenant.name : "",
        subject: "residents",
        on: basis.asOf,
      }),
    ),
  });
});
