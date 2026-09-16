import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { ReportKey } from "@/modules/reports/contract";
import type { ReportQuery } from "@/modules/reports/query-contract";
import {
  MAX_REPORT_WINDOW_DAYS,
  RECENT_ACTIVITY_DAYS,
  type ReportWindow,
} from "@/modules/reports/window";

import { reportParams } from "./query";

/**
 * The period control on §53's two activity reports (PRD §48, §50.1, §53;
 * CODING_STANDARDS 6.5; ticket 130).
 *
 * **A plain `<form method="get">` and not a client component**, which is the
 * deliberate difference from §52's filter bar (`src/app/residents/resident-filters.tsx`).
 * That bar pushes a new address on every change because each change is a valid
 * narrowing of a list. A date is typed a character at a time, and half of one
 * is not a window — a control that navigated per keystroke against a parser
 * that *refuses* an unreadable range would show a reader a refusal for every
 * intermediate state of a date they are part way through entering. Asking for
 * a period is one deliberate act, so it is one submission.
 *
 * It also means the whole control needs no JavaScript: the browser writes the
 * query string, the server answers the address, and the report is
 * bookmarkable, shareable and reloadable exactly as §50.1 asks. There is no
 * state here at all.
 *
 * **The ordering rides along as hidden fields**, because a GET form replaces
 * the entire query string: without them, changing the period would silently
 * reset a reader's chosen sort. The values come from the parsed query, so they
 * are the contract's own and never raw input echoed back.
 *
 * **"The last `RECENT_ACTIVITY_DAYS` days" is a link that clears both ends**
 * rather than a button that writes today's dates in. An address carrying no
 * window means §48's live window, which moves with the calendar; an address
 * carrying today's two dates would freeze it, so a colleague opening the
 * shared link next month would read a stale period under a report that claims
 * to be recent (`../query.ts` argues it where the address is built).
 */
export function ReportWindowControls({
  report,
  window,
  query,
  chosen,
}: {
  readonly report: ReportKey;
  /** The window the figures were actually taken over. */
  readonly window: ReportWindow;
  /** The parsed ordering, so a period change does not reset the sort. */
  readonly query: ReportQuery;
  /** Whether the address named a window, or the report fell back to §48's. */
  readonly chosen: boolean;
}) {
  return (
    <form
      method="get"
      action={`/reports/${report}`}
      className="flex flex-wrap items-end gap-4 rounded-xl border p-4"
    >
      <input type="hidden" name="sort" value={query.sort} />
      <input type="hidden" name="direction" value={query.direction} />

      <div className="flex flex-col gap-2">
        <Label htmlFor="report-window-from">First day</Label>
        <Input
          id="report-window-from"
          name="from"
          type="date"
          defaultValue={window.from}
          // Both ends or neither: the parser refuses a half-open window, and
          // the browser should say so before the round trip rather than after
          // it. The refusal is still the server's — this only spares a trip.
          required
        />
      </div>

      <div className="flex flex-col gap-2">
        <Label htmlFor="report-window-to">Last day</Label>
        <Input
          id="report-window-to"
          name="to"
          type="date"
          defaultValue={window.to}
          required
        />
      </div>

      <Button type="submit">Run report</Button>

      {chosen ? (
        /*
          A link and not a reset button, because "the last thirty days" is an
          address: this report with no window on it. It keeps the ordering for
          the reason the hidden fields above exist.
        */
        <a
          href={`/reports/${report}${reportParams(query)}`}
          className="text-sm text-muted-foreground underline-offset-4 hover:underline"
        >
          Back to the last {RECENT_ACTIVITY_DAYS} days
        </a>
      ) : null}

      <p className="w-full text-sm text-muted-foreground">
        Both days are included. A period cannot be longer than{" "}
        {MAX_REPORT_WINDOW_DAYS} days — run the report twice and add the figures
        for a longer span.
      </p>
    </form>
  );
}

/**
 * What the report says when the address carried a window it will not answer.
 *
 * **Stated, and the report is not rendered**, which is the page's half of the
 * decision `@/modules/reports/window` argues: a malformed or impossible period
 * must not quietly become a different period. The endpoint answers the same
 * refusal as §85's 422; this is what a reader sees instead of an error
 * boundary, and it says the rule rather than quoting the days that failed it
 * (§73).
 *
 * The control is rendered above it with the reader's own submission still in
 * the boxes, so correcting the period is one edit rather than a retype.
 */
export function ReportWindowRefusal({
  invalid,
}: {
  readonly invalid: readonly ("from" | "to")[];
}) {
  return (
    <p role="alert" className="text-sm text-destructive">
      That period cannot be reported on, so nothing has been run. A report needs
      a first and a last day, the first cannot be after the last, and the two
      cannot be more than {MAX_REPORT_WINDOW_DAYS} days apart. Check the{" "}
      {invalid.includes("from") && invalid.includes("to")
        ? "two days"
        : invalid.includes("from")
          ? "first day"
          : "last day"}{" "}
      and run it again.
    </p>
  );
}
