import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import type { AuditTrailPayload } from "@/app/api/audit-logs/payload";
import { AuditEntryList } from "@/components/audit/audit-entry-list";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { currentScopeKey, serverApiFetch } from "@/lib/api/server-fetch";
import { auditFiltersApplied, auditTrailQuery } from "@/modules/audit/list-contract";

import { auditViewerAccess } from "./access";
import { AuditTrailExportLink } from "./export-link";
import { auditTrailParams, clearedFiltersAddress } from "./query";
import { AuditTrailFilters } from "./trail-filters";
import { AuditTrailPagination } from "./trail-pagination";

export const metadata: Metadata = {
  title: "Audit trail",
  description: "Everything recorded in this municipality, newest first.",
};

const TRAIL_LABEL = "Audit entries";

/** The address this viewer's controls and links are built on — `href` rather
 * than a literal at each call site, because ticket 108's platform trail is a
 * different one and every one of them takes it as a parameter. */
const TRAIL_HREF = "/audit";

/**
 * §46's viewer (PRD §46, §22.1, §33, §63, §82; ticket 106) — an investigation
 * that does not start from a record.
 *
 * Everything else that reads the trail starts from something: a resident's own
 * history (105) starts from the resident. This starts from nothing, which is
 * the point — an administrator asking *what has been happening here* has no id
 * to look up, and until this page the only way to find §40's thresholds move
 * that turned a hundred residents into senior citizens was to already suspect
 * it.
 *
 * A server component that queries nothing of its own: it reads
 * `/api/audit-logs` as the signed-in user, so the §21.3 permission and the
 * §22.1 scope governing that route govern this page too, and there is no
 * privileged internal path beside it (ADR-0001's amendment). In particular
 * **the row set is the route's answer**: a barangay administrator's viewer
 * holds their barangay's entries because the repository's predicate said so,
 * not because anything here filtered what arrived — and another municipality's
 * entries are simply not in it, which is the same answer as an id that names
 * no row (§15, §61, §79, CODING_STANDARDS 1.2, 7.2).
 *
 * The window **and §46's filters** are parsed from the URL and passed on to
 * the API unchanged, which is what keeps them in one place: the address is the
 * state (§50.1, CODING_STANDARDS 6.5) and the query does the paging and the
 * narrowing (4.7). The parse cannot fail — every field of the contract carries
 * its own fallback — so a hand-edited or stale link yields the first page
 * rather than an error boundary (2.1), and the route parses the same schema
 * again for itself. A reload or a shared link therefore reproduces the same
 * entries in the same order alongside the same window, because the address is
 * the whole of the request (ticket 107).
 *
 * There is no navigation shell yet (#45), so this page is reached by its
 * address like every other one here.
 */
export default async function AuditTrailPage({ searchParams }: PageProps<"/audit">) {
  const [access, params] = await Promise.all([auditViewerAccess(), searchParams]);

  if (access === null) {
    // Uncaught in the render path, so `src/app/not-found.tsx` renders and the
    // response carries a 404. Which hostname decided it is in the log, not on
    // the page.
    notFound();
  }

  if (!access.readable) {
    /*
      A barangay employee lands here: §21.3 gives them no `org:audit:read`, and
      they are told so rather than shown a viewer whose every read the endpoint
      refuses. No trail, no pager and no markup for either is sent — hiding is
      the UX half, and `/api/audit-logs` refuses them independently either way
      (§63, CODING_STANDARDS 1.6).
    */
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot read this municipality's audit trail. Ask a municipal administrator if you need to."
      />
    );
  }

  const query = auditTrailQuery.parse(params);

  const [trail, exportScopeKey] = await Promise.all([
    // `no-store`, like the registry's: ADR-0004's key covers the tenant, the
    // actor's role, their permissions and their scope — not the state of the
    // trail — and the trail grows on every mutation in the municipality, so a
    // cached page is a page that is wrong as soon as anybody does anything.
    serverApiFetch<AuditTrailPayload>(`/api/audit-logs${auditTrailParams(query)}`, {
      cache: "no-store",
    }),
    /*
      ADR-0004's key for §54's control, minted only for the reader who is
      offered one — a key computed for somebody who will not see the button is
      a key nothing uses (§63, ticket 133). The route recomputes it from the
      hostname-resolved tenant and the session either way, so this grants
      nothing (CODING_STANDARDS 1.1).
    */
    access.exportable ? currentScopeKey() : null,
  ]);

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <h1 className="text-3xl font-semibold tracking-tight">Audit trail</h1>
          {/*
            Beside the heading and outside the `trail.ok` branch, deliberately:
            the file is the server's answer to the address and not to what this
            page managed to render, so a read that failed still leaves the
            reader able to take the entries out. What decides whether it is
            offered at all is §21.3 — a barangay administrator reads this trail
            and does not export it (`./access.ts`).
          */}
          {access.exportable ? (
            <AuditTrailExportLink query={query} scopeKey={exportScopeKey} />
          ) : null}
        </div>
        <p className="text-muted-foreground">
          {/*
            What this reader is looking at is not spelled out by scope, for the
            registry's and the queue's reason: a barangay administrator sees
            their own barangay's entries and a municipal reader sees the
            municipality's, because the query said so (§22.1) — and a sentence
            here would have to guess which.

            What *is* spelled out is that the trail is everything, because that
            is the thing a reader arriving from `/reports` cannot see: this is
            not a longer list of resident edits.
          */}
          Everything recorded in this municipality — records, staff, settings and
          the rest — newest first.
        </p>
      </header>

      {/*
        Outside the `trail.ok` branch, deliberately: a read that failed still
        has to leave the reader the controls that change the address, because a
        trail narrowed too far is one of the things that can make a page not
        worth looking at. The options are the route's answer and are empty when
        the read failed — an honest state, since the page could not learn who is
        in the trail — while the *barangay* control is offered on the strength
        of this reader's scope, which the page knows on its own (§22.1, §61).
      */}
      <AuditTrailFilters
        query={query}
        actors={trail.ok ? trail.data.actors : []}
        barangays={trail.ok ? trail.data.barangays : []}
        municipalityWide={access.municipalityWide}
        href={TRAIL_HREF}
      />

      {trail.ok ? (
        <>
          {trail.data.entries.length === 0 ? (
            <p className="text-muted-foreground">
              {trail.data.total === 0 ? (
                /*
                  Three different nothings, and telling them apart is the whole
                  value of the message (ticket 107). An empty trail is a real state
                  and not an error: a municipality on its first day has one, and
                  so does a barangay administrator whose barangay has recorded
                  nothing yet. A filter combination that matched nothing is a
                  different thing entirely — something to widen, and the one an
                  investigator following a colleague's link has no other way to
                  diagnose — and the filters stay on screen above, still showing
                  what was asked, with the address still carrying it.
                */
                auditFiltersApplied(query) ? (
                  <>
                    No entries match these filters.{" "}
                    <Link
                      href={clearedFiltersAddress(TRAIL_HREF, query)}
                      className="underline"
                    >
                      Clear the filters
                    </Link>{" "}
                    to see the whole trail.
                  </>
                ) : (
                  "Nothing has been recorded yet. Entries appear here as your staff register, correct and administer records."
                )
              ) : (
                // A window past the end, which an old link produces, and which
                // a filter can also produce from a link that used to have
                // entries on its page three. The way out is an address, like
                // everything else on this page — and it keeps the filters, so
                // the reader goes to the first page *of what they asked for*.
                <>
                  There is nothing on this page of the trail.{" "}
                  <Link
                    href={`${TRAIL_HREF}${auditTrailParams({ ...query, offset: 0 })}`}
                    className="underline"
                  >
                    Go to the first page
                  </Link>
                  .
                </>
              )}
            </p>
          ) : (
            <AuditEntryList entries={trail.data.entries} label={TRAIL_LABEL} />
          )}
          {/*
            Omitted outright when there is nothing recorded at all: the
            paragraph above has already said so, and a nav whose only content is
            a second sentence saying the same thing is the screen repeating
            itself. With any history it is always rendered, including on a
            window past the end — that page has a Newer link, which is the way
            back.
          */}
          {trail.data.total > 0 ? (
            <AuditTrailPagination
              query={{ ...query, limit: trail.data.limit, offset: trail.data.offset }}
              total={trail.data.total}
              shown={trail.data.entries.length}
              label="Audit trail pages"
              href={TRAIL_HREF}
            />
          ) : null}
        </>
      ) : (
        <ApiErrorAlert error={trail.error} />
      )}
    </main>
  );
}
