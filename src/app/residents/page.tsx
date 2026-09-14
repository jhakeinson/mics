import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import type { ResidentListPayload } from "@/app/api/residents/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { Button } from "@/components/ui/button";
import { currentScopeKey, serverApiFetch } from "@/lib/api/server-fetch";
import {
  residentFiltersApplied,
  residentListQuery,
  withoutResidentFilters,
} from "@/modules/residents/list-contract";

import { residentRegistryAccess } from "./access";
import { ResidentExportLink } from "./export-link";
import { residentListParams, residentListAddress } from "./query";
import { ResidentFilters } from "./resident-filters";
import { ResidentPagination } from "./resident-pagination";
import { ResidentSearchBox } from "./resident-search";
import { ResidentTable } from "./resident-table";

export const metadata: Metadata = {
  title: "Residents",
  description: "This municipality's resident registry.",
};

/**
 * The registry (PRD §50, §50.1, §51, §52, §82, §33; #77, #78, #79) — one page
 * of residents, narrowed by §52's filters and by whatever was typed into the
 * search box, ordered by relevance or by a column somebody clicked when
 * nothing was typed, with all of it in the address.
 *
 * A server component that queries nothing of its own: it reads
 * `/api/residents` as the signed-in user, so the §21.3 permission, the §22.1
 * scope and the §33 gate governing that route govern this page too, and there
 * is no privileged internal path beside it (ADR-0001's amendment). In
 * particular **the row set is the route's answer**: a barangay employee's page
 * holds their barangay's residents because the repository's predicate said so,
 * not because anything here filtered what arrived (§50.1, §52,
 * CODING_STANDARDS 1.2).
 *
 * The filters, the term, the sort and the window are parsed from the URL and
 * passed on to the API unchanged, which is what keeps them in one place: the
 * address is the state (§50.1, CODING_STANDARDS 6.5), the query does the work
 * (4.7), and a reload or a shared link comes back as the same rows in the same
 * order. **Nothing is narrowed here.** The filters and the term travel to the
 * route, which turns them into a `where`; this page receives the rows that
 * matched and never a candidate set to pick through (§51, §52,
 * CODING_STANDARDS 4.7).
 *
 * The one piece of state that is *not* in the address is which columns the
 * reader has hidden, which is §50.1's own division: column visibility is
 * client state and may stay in the browser, the row set may not. So a shared
 * link carries the sender's filters, sort and page, and the recipient's own
 * column choice applies — see `./use-visible-columns.ts`, which this page
 * neither imports nor knows about.
 *
 * The parse cannot fail — every field of the contract carries its own
 * fallback — so a hand-edited parameter yields the first page rather than an
 * error boundary (CODING_STANDARDS 2.1), and the route parses the same schema
 * again for itself.
 *
 * A municipality without `resident_registry` has no page here at all, exactly
 * as it has no registration page and no resident page: the 404 is what a URL
 * naming a page that does not exist answers, so a capability the tenant does
 * not have reads as one that does not exist (§33, ADR-0013). The gate is asked
 * before the permissions here and after them in the route handler, and both
 * orders are deliberate — see `./access.ts`.
 */
export default async function ResidentsPage({
  searchParams,
}: PageProps<"/residents">) {
  const [access, params] = await Promise.all([
    residentRegistryAccess(),
    searchParams,
  ]);

  if (access === null) {
    notFound();
  }

  if (!access.mayRead) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot read this municipality's residents. Ask a municipal administrator if you need to."
      />
    );
  }

  const query = residentListQuery.parse(params);

  // `no-store`, like the resident's own page and `/settings/users`: ADR-0004's
  // key covers the tenant, the actor's role, their permissions and their scope
  // — not the capability's state and not the day — so an entry written while
  // `resident_registry` was on would outlive the write that turned it off, and
  // one written yesterday would serve yesterday's derived ages (§40). No
  // section tag either, because an uncached read is not something a later
  // write has to invalidate.
  const [list, exportScopeKey] = await Promise.all([
    serverApiFetch<ResidentListPayload>(
      `/api/residents${residentListParams(query)}`,
      { cache: "no-store" },
    ),
    /*
      ADR-0004's key for §54's export link, minted here rather than inside the
      control so the control stays synchronous and this page keeps its awaiting
      in one place (ticket 128).

      Only for a reader who is offered the link at all — not because minting one
      is expensive (the resolution behind it is memoized for the request) but
      because a key on a page with no control is a value nothing reads.
    */
    access.mayExport ? currentScopeKey() : null,
  ]);

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex flex-col gap-2">
          <h1 className="text-3xl font-semibold tracking-tight">Residents</h1>
          <p className="text-muted-foreground">
            {/*
              What the reader is looking at is not spelled out here, and that
              is deliberate: a barangay employee sees their own barangay's
              residents and a municipal one sees the municipality's, because
              the query said so (§22.1, §52) — and the barangay column says
              which unit every row was filed in, from the rows themselves
              rather than from a sentence that would have to guess.
            */}
            The residents you can reach in this municipality. Ages and
            classifications are worked out as the page is read, from the
            municipality&apos;s own thresholds — nothing here is stored.
          </p>
        </div>
        {/*
          Beside the heading rather than in the table, because registration is
          the screen's action and not a row's. Who sees it is
          `residentRegistryAccess`'s answer — the permission *and* a scope
          naming one barangay to file in — so a municipal administrator is not
          offered a form whose every submission the route refuses (§22.1,
          CODING_STANDARDS 1.3). The route refuses independently either way
          (§63, 1.6).
        */}
        <div className="flex flex-wrap items-center gap-3">
          {/*
            §54's export, beside registration because both are the screen's
            actions rather than a row's — and after it, because registering is
            what a clerk comes here to do and exporting is what a consolidator
            does with what is already here. The two are never offered to the
            same person today: §21.3 gives `org:resident:create` to the barangay
            roles and `org:report:export` to the municipal ones, so one or other
            of these is absent for every role but the municipal administrator.

            It carries the address the reader is looking at, so the file is the
            filtered list rather than the whole registry — `./export-link.tsx`
            is where that is argued, and `requireResidentExporter` is what
            refuses a direct call whatever this renders (§63,
            CODING_STANDARDS 1.6).
          */}
          {access.mayExport ? (
            <ResidentExportLink query={query} scopeKey={exportScopeKey} />
          ) : null}
          {access.mayRegister ? (
            <Button asChild>
              <Link href="/residents/new">Register a resident</Link>
            </Button>
          ) : null}
        </div>
      </header>

      {/*
        Above the table and outside the `list.ok` branch, so a failed read
        still leaves the reader the control that changes the address — a
        search that errored has to be editable, not stranded behind an alert.
      */}
      <ResidentSearchBox
        query={query}
        mobileNumberSearchable={access.maySearchMobileNumber}
      />

      {/*
        Likewise outside the `list.ok` branch: a read that failed still has to
        leave the reader the controls that change the address, because a filter
        narrowed too far is one of the things that can make a page fail to be
        worth looking at.

        The barangay options are the route's answer and are empty when the read
        failed — a municipality-wide reader then gets the selector with only
        "Any barangay" in it, which is the honest state: the page could not
        learn the roster. The control is offered on the strength of their
        *scope*, which the page knows on its own (§22.1, §61).
      */}
      <ResidentFilters
        query={query}
        barangays={list.ok ? list.data.barangays : []}
        municipalityWide={access.municipalityWide}
      />

      {list.ok ? (
        <>
          {/*
            The window the *answer* used, which is not always the one the
            address asked for: §82's ceiling is re-applied in the query, so a
            request for a thousand rows is served an ordinary page. The links
            below and the count beside them are built from this, so the screen
            describes the page somebody was actually served rather than the one
            they typed.
          */}
          {list.data.residents.length === 0 ? (
            <p className="text-muted-foreground">
              {list.data.total === 0 ? (
                /*
                  Three different nothings, and telling them apart is the whole
                  value of the message: an empty registry is something to do
                  something about, a search that matched nobody is a term to
                  correct, and §52's filters narrowed to nothing is a filter to
                  widen — which is the one a reader following a colleague's
                  link is most likely to be looking at, and the one they have
                  no other way to diagnose. The term is quoted back for the
                  same reason.

                  The filters are checked first: with both a term and a filter
                  set, the filter is the thing the reader can undo without
                  losing the person they were looking for.
                */
                residentFiltersApplied(query) ? (
                  <>
                    No residents match these filters.{" "}
                    <Link
                      href={residentListAddress(withoutResidentFilters(query), {})}
                      className="underline"
                    >
                      Clear the filters
                    </Link>
                    .
                  </>
                ) : query.q === undefined ? (
                  "No residents have been registered yet."
                ) : (
                  <>
                    No residents match &ldquo;{query.q}&rdquo;.{" "}
                    <Link
                      href={residentListAddress(query, { q: undefined })}
                      className="underline"
                    >
                      Clear the search
                    </Link>
                    .
                  </>
                )
              ) : (
                // A window past the end of the registry, which an old link or
                // a hand-edited offset produces. The way out is an address,
                // like everything else on this page.
                <>
                  There are no residents on this page.{" "}
                  <Link
                    href={residentListParams({ ...query, offset: 0 })}
                    className="underline"
                  >
                    Go to the first page
                  </Link>
                  .
                </>
              )}
            </p>
          ) : (
            <ResidentTable residents={list.data.residents} query={query} />
          )}
          <ResidentPagination
            query={{ ...query, limit: list.data.limit, offset: list.data.offset }}
            total={list.data.total}
            shown={list.data.residents.length}
          />
        </>
      ) : (
        <ApiErrorAlert error={list.error} />
      )}
    </main>
  );
}
