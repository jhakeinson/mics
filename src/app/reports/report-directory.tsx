import Link from "next/link";

import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type { AvailableReport } from "@/modules/reports/contract";

/**
 * The index's list of reports (PRD §33, §53, §63; ticket 127).
 *
 * **It renders what it is given and decides nothing.** Which reports are in
 * the list is `availableReports`' answer over the tiers declared in
 * `@/modules/reports/contract` — so a report this municipality does not have
 * is *absent* here rather than greyed out, and there is no second copy of the
 * core/advanced split in a component. A report added later appears by being
 * classified, not by being added to a list in this file.
 *
 * The narrow contract file and never `@/modules/reports`, which re-exports the
 * repository and the database with it (CODING_STANDARDS 6.6) — this is a
 * server component today and the import should stay correct if a later ticket
 * makes it a client one.
 *
 * **Links and not buttons** (§50.1, CODING_STANDARDS 6.5): a report *is* an
 * address, so an entry can be middle-clicked, copied and shared, and the
 * report it opens is the one the sender saw.
 */
export function ReportDirectory({
  reports,
}: {
  readonly reports: readonly AvailableReport[];
}) {
  if (reports.length === 0) {
    /*
      Not reachable while §53's core reports need no capability — every tenant
      has at least one — but stated rather than left to render an empty grid: a
      list showing nothing is indistinguishable from one that failed, which is
      the same distinction every report's own empty state makes.
    */
    return (
      <p className="text-muted-foreground">
        No reports are available for this municipality.
      </p>
    );
  }

  return (
    <section className="flex flex-col gap-4">
      <h2 className="text-xl font-semibold tracking-tight">Standard reports</h2>
      <ul className="grid gap-4 sm:grid-cols-2">
        {reports.map((report) => (
          <li key={report.key}>
            {/*
              The whole card is the link, and the path is the contract's own
              rather than one assembled here: `path` is typed from the report's
              key, so a report filed under the wrong folder does not compile.
            */}
            <Link href={report.path} className="block h-full rounded-xl">
              <Card className="h-full transition-colors hover:border-primary">
                <CardHeader>
                  <CardTitle>{report.title}</CardTitle>
                  <CardDescription>{report.description}</CardDescription>
                </CardHeader>
              </Card>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
