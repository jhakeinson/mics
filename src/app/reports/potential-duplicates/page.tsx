import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import type { ReportDuplicatesPayload } from "@/app/api/reports/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { REPORTS } from "@/modules/reports/contract";
import {
  REPORT_DUPLICATE_STATUSES,
  REPORT_DUPLICATE_STATUS_LABELS,
} from "@/modules/reports/duplicate-status";
import {
  potentialDuplicatesQuery,
  type PotentialDuplicatesQuery,
} from "@/modules/reports/potential-duplicates";

import { reportPageAccess } from "../access";
import { DuplicatePairTable } from "./duplicate-pair-table";
import { potentialDuplicatesParams } from "./query";

const REPORT = REPORTS["potential-duplicates"];

export const metadata: Metadata = {
  title: REPORT.title,
  description: REPORT.description,
};

/**
 * §53's potential-duplicates report (PRD §22.1, §33, §41, §42, §44, §47, §48,
 * §53, §61, §63, §73, §82; tickets 95, 96, 121, 127 and 130).
 *
 * `residents-by-barangay/page.tsx`'s five steps, over a report that is
 * **advanced** — the page 404s for a municipality `advanced_reports` has not
 * reached, exactly as the index omits it — and with three things worth stating
 * about this one in particular.
 *
 * **It reads the candidates table and runs no detection.** Detection is a
 * write path that files rows inside the create/update transaction, so a report
 * that ran it would write to the register as a side effect of being read. This
 * page reads the report endpoint, which reads the review queue's own query.
 *
 * **The status is the report's parameter**, offered here as links because a
 * status *is* an address (§50.1, CODING_STANDARDS 6.5): the stages shown can
 * be shared, bookmarked and reloaded, and the report that comes back is the
 * one the sender saw. The default — pairs awaiting review, plus the confirmed
 * ones nobody has merged — is the outstanding work, which is what the ticket's
 * "so data-quality work can be assigned" means.
 *
 * **The work is done elsewhere and this page says where.** One link to §44's
 * queue above the table, and no control here that writes: a pair has no
 * address of its own, which is the same fact `potentialDuplicatesHref` records
 * on the dashboard.
 *
 * The parse is total and per-field forgiving — `reportQuery`'s contract rather
 * than the window's — because a dropped status narrows a list whose stages are
 * printed beside it, where a dropped date would have changed a period in
 * silence (`@/modules/reports/window`).
 */
export default async function PotentialDuplicatesReportPage({
  searchParams,
}: PageProps<"/reports/potential-duplicates">) {
  const [access, params] = await Promise.all([
    reportPageAccess(REPORT.key),
    searchParams,
  ]);

  if (access === null || !access.available) {
    notFound();
  }

  if (!access.mayRead) {
    return (
      <FailureState
        title="This report is not available"
        message="Your account cannot read this municipality's reports. Ask a municipal administrator if you need to."
      />
    );
  }

  const status = params.status;
  const query = potentialDuplicatesQuery.parse({
    ...params,
    // `status` repeats in the address, and Next hands a repeated parameter back
    // as an array. Normalised to one shape here, exactly as the route handler's
    // `getAll` does, so the page and the endpoint parse the same request.
    status: status === undefined ? [] : Array.isArray(status) ? status : [status],
  });
  const report = await serverApiFetch<ReportDuplicatesPayload>(
    `/api/reports/potential-duplicates${potentialDuplicatesParams(query)}`,
    { cache: "no-store" },
  );

  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <Link
          href="/reports"
          className="text-sm text-muted-foreground underline-offset-4 hover:underline"
        >
          Back to reports
        </Link>
        <h1 className="text-3xl font-semibold tracking-tight">{REPORT.title}</h1>
        <p className="text-muted-foreground">{REPORT.description}</p>
        <p className="text-sm text-muted-foreground">
          This report lists pairs that have already been detected. Review them
          on the{" "}
          <Link href="/duplicates" className="underline underline-offset-4">
            duplicate review queue
          </Link>
          , which is where a judgement is recorded.
        </p>
      </header>

      <StatusChoices chosen={query.status} />

      {report.ok ? (
        <>
          {report.data.candidates.length === 0 ? (
            /*
              Two different things, said differently, because they are two
              different things — and conflating them is what let a stranded
              page claim a cleared backlog.

              `total === 0` is the empty report: nobody has duplicate work at
              the stages asked for, which here is a genuinely good result and
              the opposite of what the activity reports' empty state means.

              `total > 0` with no rows on this page is a *window* past the end
              — an old link, or colleagues having worked the backlog down since
              it was shared. Saying "nothing is waiting" there would be the
              report stating something false about a municipality with work
              outstanding, so it says what actually happened and the navigation
              below carries the way back.

              A failure is the branch at the bottom and carries §85's error
              object, so neither of these can be mistaken for one.
            */
            <p className="text-muted-foreground">
              {report.data.total === 0
                ? "No candidate pairs are at these stages within your scope. Nothing is waiting to be assigned."
                : `Nothing on this page. There are ${report.data.total} pairs at these stages — use Previous to go back.`}
            </p>
          ) : (
            <DuplicatePairTable
              candidates={report.data.candidates}
              statuses={report.data.statuses}
              total={report.data.total}
            />
          )}
          <Pagination
            query={query}
            statuses={report.data.statuses}
            limit={report.data.limit}
            offset={report.data.offset}
            shown={report.data.candidates.length}
            total={report.data.total}
          />
        </>
      ) : (
        <ApiErrorAlert error={report.error} />
      )}
    </main>
  );
}

/**
 * The stages, as links that replace the whole `status` set.
 *
 * Links and not checkboxes, for §50.1's reason: each is an address, so a
 * reader can share "the resolved history" and the recipient opens the report
 * the sender was looking at. Toggling rather than replacing — clicking a stage
 * already shown removes it — and the last one cannot be removed, because the
 * contract falls back to the default for an empty set and a control that
 * silently did something other than what it said would be worse than one that
 * is absent.
 *
 * **The page window is deliberately dropped**, which is why these addresses are
 * built here rather than through `potentialDuplicatesParams`: page three of one
 * set of stages is not page three of another, so changing the stages returns
 * the reader to the first page. `residentListAddress` resets §50's window on a
 * filter change for exactly this reason.
 */
function StatusChoices({ chosen }: { readonly chosen: readonly string[] }) {
  return (
    <nav aria-label="Stages" className="flex flex-wrap gap-3">
      {REPORT_DUPLICATE_STATUSES.map((status) => {
        const showing = chosen.includes(status);
        const next = showing
          ? chosen.filter((value) => value !== status)
          : [...chosen, status];
        const search = new URLSearchParams();

        for (const value of next.length === 0 ? [status] : next) {
          search.append("status", value);
        }

        return (
          <Link
            key={status}
            href={`/reports/potential-duplicates?${search.toString()}`}
            aria-current={showing ? "true" : undefined}
            className={
              showing
                ? "rounded-full border border-primary px-3 py-1 text-sm"
                : "rounded-full border px-3 py-1 text-sm text-muted-foreground"
            }
          >
            {REPORT_DUPLICATE_STATUS_LABELS[status]}
          </Link>
        );
      })}
    </nav>
  );
}

/**
 * The window over the report, moved by link (§82, CODING_STANDARDS 4.7, 6.5).
 *
 * **Its own and not `DuplicateQueuePagination`**, which is the near miss:
 * that component takes a `label` and an `href` precisely so §44's queue and
 * §53's outstanding merges can share it, and it would have been a third
 * caller. What stops it is the address — it builds one with
 * `duplicateQueueParams`, which carries `limit` and `offset` and knows nothing
 * about stages, so page two of this report would quietly come back at the
 * default set. `../query.ts` is why the two builders are separate, and this
 * nav follows from that rather than from a preference.
 *
 * The window described is the **answer's** and not the address's: §82's
 * ceiling is re-applied in the repository, so a reader who asked for a
 * thousand pairs was served twenty and it is the served page that has to be
 * described.
 */
function Pagination({
  query,
  statuses,
  limit,
  offset,
  shown,
  total,
}: {
  readonly query: PotentialDuplicatesQuery;
  readonly statuses: readonly string[];
  readonly limit: number;
  readonly offset: number;
  readonly shown: number;
  readonly total: number;
}) {
  const first = offset + 1;
  const last = offset + shown;

  // Nothing to navigate: one page holds the whole thing, or there is nothing
  // to hold. A window *past* the end is deliberately not in this branch — that
  // is the case with no rows and a Previous link, which is the only way back.
  if (offset === 0 && last >= total) {
    return null;
  }

  const address = (next: number) =>
    `/reports/potential-duplicates${potentialDuplicatesParams({
      ...query,
      status: [...statuses] as PotentialDuplicatesQuery["status"],
      limit,
      offset: next,
    })}`;

  return (
    <nav
      aria-label="Report pages"
      className="flex flex-wrap items-center justify-between gap-4"
    >
      <p className="text-sm text-muted-foreground" role="status">
        {/*
          The range is only spoken when this page has rows on it: a range
          computed from an empty page reads backwards, which would be the
          navigation saying something untrue about a page nobody was served.
          `DuplicateQueuePagination` makes the same distinction for the same
          reason.
        */}
        {shown === 0
          ? `Nothing on this page, of ${total} at these stages`
          : `Showing ${first}\u2013${last} of ${total}`}
      </p>
      <div className="flex gap-4 text-sm">
        {offset > 0 ? (
          // Clamped at zero rather than allowed to go negative: the contract
          // would fall back to the first page anyway, but a link whose address
          // does not mean what it says is a link that lies about where it goes.
          <Link
            href={address(Math.max(offset - limit, 0))}
            className="underline underline-offset-4"
          >
            Previous
          </Link>
        ) : null}
        {last < total ? (
          <Link href={address(last)} className="underline underline-offset-4">
            Next
          </Link>
        ) : null}
      </div>
    </nav>
  );
}
