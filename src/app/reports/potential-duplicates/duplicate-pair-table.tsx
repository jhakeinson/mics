import type { ReportDuplicatePairPayload } from "@/app/api/reports/payload";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
// The pure stage file and never `@/modules/reports` or its duplicates reader,
// either of which re-exports the queue's repository and the `pg` driver with it
// (CODING_STANDARDS 6.6).
import {
  REPORT_DUPLICATE_STATUS_LABELS,
  type ReportDuplicateStatus,
} from "@/modules/reports/duplicate-status";

/**
 * §53's potential-duplicates report, as a table (PRD §41, §42, §44, §48, §53,
 * §73; tickets 95, 121 and 130).
 *
 * **The caption states which stages the rows are at, and that is an acceptance
 * criterion rather than a courtesy.** §48's dashboard card counts `PENDING`
 * pairs alone and this report defaults to `PENDING` plus unmerged
 * `CONFIRMED_DUPLICATE`, so the two figures legitimately differ — a reader who
 * saw "7" on the card and eleven rows here, with nothing saying why, would
 * reasonably conclude one of them is broken. The statuses come back on the
 * payload, from the reader that ran the query, rather than being assumed here
 * from the address: the parse normalises the set, so what the report says it
 * showed is what it showed.
 *
 * **It renders what it was given.** The rows are the endpoint's answer under
 * the caller's resolved scope, in the review queue's own highest-score-first
 * order — a report read to assign work opens on the pair a reviewer would
 * start with. Nothing is sorted, sliced or filtered here.
 *
 * **The fields are §44's queue's, already minimized to §73's**, reached
 * through `duplicateCandidatePayload` rather than restated: the report is a
 * different reader of one disclosure, not a second disclosure. In particular
 * the score travels with the threshold it was measured against, because the
 * weights are tunable (ticket 98) and a score alone is not a reading.
 *
 * **Nothing here writes, and nothing here links at a control that writes.**
 * §44's queue is where a judgement is recorded and §53's merge screen is where
 * a consolidation is performed; this report says where the work is and offers
 * no way to do it, which is what "so data-quality work can be assigned" asks
 * for. The page puts one link to the queue above the table rather than a
 * per-row link, because a pair has no address of its own — the same fact
 * `potentialDuplicatesHref` records on the dashboard.
 */
export function DuplicatePairTable({
  candidates,
  statuses,
  total,
}: {
  readonly candidates: readonly ReportDuplicatePairPayload[];
  readonly statuses: readonly string[];
  readonly total: number;
}) {
  return (
    <Table>
      <TableCaption>
        Showing pairs at these stages: {statuses.map(statusLabel).join(", ")}.{" "}
        {total} in all within your scope. The dashboard&apos;s &ldquo;potential
        duplicates&rdquo; figure counts pairs awaiting review only, so the two
        can differ without either being wrong. A pair whose record has since
        been archived, merged or withdrawn is not here.
      </TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead>Pair</TableHead>
          <TableHead>Barangay</TableHead>
          <TableHead>Stage</TableHead>
          <TableHead className="text-right">Score / threshold</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {candidates.map((candidate) => (
          <TableRow key={candidate.id}>
            <TableCell>
              {residentName(candidate.residentA)} &amp;{" "}
              {residentName(candidate.residentB)}
            </TableCell>
            <TableCell className="text-muted-foreground">
              {/*
                Both barangays when they differ, because a pair spanning two
                units is the one only a municipal reader can settle — a
                barangay reader never sees it at all, since the scope predicate
                requires *both* records to be theirs.
              */}
              {candidate.residentA.barangayName ===
              candidate.residentB.barangayName
                ? candidate.residentA.barangayName
                : `${candidate.residentA.barangayName} / ${candidate.residentB.barangayName}`}
            </TableCell>
            <TableCell>
              <Badge variant="secondary">{statusLabel(candidate.status)}</Badge>
            </TableCell>
            <TableCell className="text-right tabular-nums">
              {candidate.score} / {candidate.threshold}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function residentName(resident: {
  readonly firstName: string;
  readonly lastName: string;
}): string {
  return `${resident.firstName} ${resident.lastName}`;
}

/**
 * §44's vocabulary in the reader's words, from the one labelling this module
 * declares rather than a second mapping here.
 *
 * The cast is the payload's honesty rather than a hole: `status` crosses the
 * wire as a string, so this is the boundary at which it is read back into the
 * enum, and an unrecognised value falls through to itself rather than
 * rendering `undefined` — a row from a later deployment shows its raw stage
 * instead of nothing (CODING_STANDARDS 2.1).
 */
function statusLabel(status: string): string {
  return (
    REPORT_DUPLICATE_STATUS_LABELS[status as ReportDuplicateStatus] ?? status
  );
}
