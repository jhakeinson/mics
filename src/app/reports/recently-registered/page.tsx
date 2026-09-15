import type { Metadata } from "next";

import { REPORTS } from "@/modules/reports/contract";

import { RegistryActivityReportPage } from "../activity-report";

const REPORT = REPORTS["recently-registered"];

export const metadata: Metadata = {
  title: REPORT.title,
  description: REPORT.description,
};

/**
 * §53's recently-registered report (§48, §53; ticket 130).
 *
 * The page itself is `../activity-report.tsx`, shared with
 * `../recently-modified/page.tsx`: the two reports are one shape asked of two
 * timestamp columns, and the whole of what differs between them — the heading,
 * the sentence and which §52 filter a row links through — is decided from the
 * report key. Two copies of an eighty-line page would have been two places for
 * the refusal path and the empty state to drift.
 *
 * A file per report all the same, and not one route with a parameter: the key
 * is what `reportPageAccess` gates on and what `REPORTS` types `path` from, so
 * a report that existed only as a parameter value could be requested for a key
 * nobody classified.
 */
export default async function RecentlyRegisteredReportPage({
  searchParams,
}: PageProps<"/reports/recently-registered">) {
  return (
    <RegistryActivityReportPage report={REPORT.key} searchParams={searchParams} />
  );
}
