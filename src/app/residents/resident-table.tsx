"use client";

import type { ReactNode } from "react";
import Link from "next/link";

import type { ResidentListItemPayload } from "@/app/api/residents/payload";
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
import {
  type ResidentListQuery,
  type ResidentSort,
} from "@/modules/residents/list-contract";

import { ColumnVisibilityMenu } from "./column-visibility";
import {
  RESIDENT_COLUMNS,
  RESIDENT_COLUMN_LABELS,
  sortableResidentColumn,
  type ResidentColumn,
} from "./columns";
import {
  AGE_GROUP_LABELS,
  RESIDENT_STATUS_LABELS,
  residentFullName,
  SEX_LABELS,
} from "./labels";
import { nextDirection, residentListAddress } from "./query";
import { useVisibleColumns } from "./use-visible-columns";

/**
 * §50's table: one page of residents, with the age and the classification
 * derived for the day it was read, and the columns this reader wants (PRD §50,
 * §50.1, §40, §51, §52; #77, #78, #79).
 *
 * The whole of §50.1's diagram still ends here: the rows arrive already
 * filtered, ordered and windowed by the query, and the column headers are
 * *links* rather than click handlers, because the sort is part of the address
 * (CODING_STANDARDS 4.7, 6.5) — links that go quiet while §51's search is
 * deciding the order instead (`ColumnHead`). **There is no client-side grid
 * and no accumulated row list.** A row this page did not receive is a row the
 * browser cannot recover, which is §50.1's own requirement and the reason a
 * barangay user's restriction is enforced by the predicate rather than here.
 *
 * `Age` and `Classification` are not columns of any table. They come off
 * `resident.classification`, which the route derived from this municipality's
 * thresholds against today's date, once for the whole page (ADR-0020, #75).
 * Nothing is computed in this file and there is deliberately nothing to
 * compute: a component that worked an age out from a date of birth would be
 * §40 implemented a second time, in the one place that cannot see the
 * thresholds it depends on.
 *
 * ## Why this became a client component in #79
 *
 * It was a server component until §50's column visibility needed somewhere to
 * live, and the change is narrower than it looks. **Only the columns are
 * client state.** The rows are props — the server's answer, rendered — and
 * `useVisibleColumns` cannot reach the address or a fetch, so hiding a column
 * removes cells and nothing else: never a row, and never a row after the
 * browser already received it (§50.1's own words). Everything that decides
 * *which* residents appear is still upstream of this file, in a query it has
 * no way to influence.
 *
 * **TanStack Table is deliberately still absent**, as it was in #77. §50.1
 * names it, and what it names it for is manual-mode pagination, sorting and
 * filtering — all three of which are in the address and answered in SQL here,
 * which is the requirement rather than the library. What is left for it to do
 * is a `Set` of seven column names, and a dependency whose default behaviour
 * is the in-memory row set §50.1 forbids is not worth adding to hold one.
 *
 * No colour literals and no palette classes — everything resolves through the
 * design tokens, so a municipality's branding reaches this table like any
 * other surface (CODING_STANDARDS 6.2, §17.2).
 */

/**
 * §47's lifecycle as a badge. `default` for the residents in circulation and
 * `secondary` for the rest, as §56's status column reads: an archived record
 * is a settled state rather than something needing attention. The colours
 * resolve through the design tokens, so the municipality's palette re-themes
 * them (CODING_STANDARDS 6.2).
 */
const STATUS_VARIANT: Readonly<
  Record<ResidentListItemPayload["status"], "default" | "secondary">
> = {
  ACTIVE: "default",
  ARCHIVED: "secondary",
  MERGED: "secondary",
};

/**
 * What each of §50's columns renders for one resident.
 *
 * A total record rather than seven cells written into the markup, which is
 * what #79's column visibility needed: the header row and the body row are
 * both a walk over the same column list, so a hidden column is absent from
 * both by construction — a heading without its cells, or the reverse, would
 * shear every row to the right of it.
 *
 * Total over `RESIDENT_COLUMNS`, so a column added there is a compile error
 * here rather than an empty cell under a heading.
 */
const CELLS: Readonly<
  Record<ResidentColumn, (resident: ResidentListItemPayload) => ReactNode>
> = {
  name: (resident) => (
    <TableCell key="name" className="font-medium">
      {/*
        The name is the way into the record, and the record is where §39's
        other fields and §51's mobile number live — this page carries neither
        (§73). The route behind that page refuses the caller on its own checks,
        so a link is a link and not an entitlement (§63,
        CODING_STANDARDS 1.6).

        **Except for a record §47 has archived, which has no page yet.**
        `findResident` excludes the soft-deleted, so `/residents/<id>` answers
        an archived resident with §85's `NOT_FOUND` — Phase 7 owns archival,
        restoration and the surface that reads one. §52's status filter made
        those rows reachable in *this* table (#79), so the alternative to this
        branch is a table of names that every lead to a 404. The name is
        rendered as what it is instead, and the link comes back with the page
        it would go to.
      */}
      {resident.status === "ACTIVE" ? (
        <Link href={`/residents/${resident.id}`} className="hover:underline">
          {residentFullName(resident)}
        </Link>
      ) : (
        <span>{residentFullName(resident)}</span>
      )}
      <span className="block font-mono text-xs text-muted-foreground">
        {resident.residentCode}
      </span>
    </TableCell>
  ),
  dateOfBirth: (resident) => (
    <TableCell key="dateOfBirth">{resident.dateOfBirth}</TableCell>
  ),
  age: (resident) => (
    // Right-aligned, as §50's own table prints it: a column of numbers is read
    // down its units digit.
    <TableCell key="age" className="text-right tabular-nums">
      {resident.classification.age}
    </TableCell>
  ),
  sex: (resident) => <TableCell key="sex">{SEX_LABELS[resident.sex]}</TableCell>,
  barangay: (resident) => (
    <TableCell key="barangay">{resident.barangayName}</TableCell>
  ),
  classification: (resident) => (
    <TableCell key="classification">
      {AGE_GROUP_LABELS[resident.classification.ageGroup]}
    </TableCell>
  ),
  status: (resident) => (
    <TableCell key="status">
      <Badge variant={STATUS_VARIANT[resident.status]}>
        {RESIDENT_STATUS_LABELS[resident.status]}
      </Badge>
    </TableCell>
  ),
};

/** The arrow a sorted column carries, and nothing on the others. */
function SortIndicator({
  query,
  sort,
}: {
  query: ResidentListQuery;
  sort: ResidentSort;
}) {
  if (query.sort !== sort) {
    return null;
  }

  return (
    <span aria-hidden className="ml-1 text-muted-foreground">
      {query.direction === "asc" ? "↑" : "↓"}
    </span>
  );
}

/**
 * One column heading: the link that asks for that order, the plain words while
 * a search is deciding the order instead, or the plain words because the
 * column is not an order at all (§50, §51; #78).
 *
 * **Quiet rather than gone**, for the search case. A search orders by relevance
 * and the column sort does not apply, so a link that still offered to sort
 * would be offering something the query will ignore, and an arrow on the
 * current column would be claiming an order the rows are not in. Removing the
 * headings instead would move every column under the reader's eye the moment
 * they typed, on the one screen where they are trying to read across a row —
 * so the words stay, in the same place, and stop being clickable.
 *
 * `title` says why on hover, because a control that has gone quiet with no
 * explanation reads as broken. Nothing here decides the order; the repository
 * does, from the same `q` (CODING_STANDARDS 1.6's UI-half reasoning applied to
 * an ordering rather than to a permission).
 *
 * `Classification` reaches the third case and always has:
 * `sortableResidentColumn` answers `null` for it, because ordering by §40's
 * group is ordering by the age beside it under a second name (ADR-0020).
 */
function ColumnHead({
  query,
  column,
}: {
  query: ResidentListQuery;
  column: ResidentColumn;
}) {
  const label = RESIDENT_COLUMN_LABELS[column];
  const sort = sortableResidentColumn(column);

  if (sort === null) {
    return <TableHead>{label}</TableHead>;
  }

  if (query.q !== undefined) {
    return (
      <TableHead
        className="text-muted-foreground"
        title="A search is ordered by how closely each resident matches. Clear the search to sort by a column."
      >
        {label}
      </TableHead>
    );
  }

  return (
    <TableHead>
      <Link
        href={residentListAddress(query, {
          sort,
          direction: nextDirection(query, sort),
        })}
        aria-label={`Sort by ${label.toLowerCase()}`}
        className="hover:underline"
      >
        {label}
        <SortIndicator query={query} sort={sort} />
      </Link>
    </TableHead>
  );
}

export function ResidentTable({
  residents,
  query,
}: {
  residents: readonly ResidentListItemPayload[];
  query: ResidentListQuery;
}) {
  const columns = useVisibleColumns();

  if (residents.length === 0) {
    return null;
  }

  /*
    The day this page's ages were derived against, read off the page rather
    than passed in: every row was classified against one basis, so the first
    row's `asOf` is every row's (§40, ADR-0020). Said out loud in the caption
    for the resident page's reason — §40's claim is "correct on the day it is
    read", and a table of ages with no day attached is asking to be believed
    rather than checked, including by somebody holding last week's printout.
  */
  const { asOf } = residents[0]!.classification;
  const shown = RESIDENT_COLUMNS.filter((column) => columns.shows(column));

  return (
    <div className="flex flex-col gap-3">
      {/*
        Above the table and aligned to its end, because it is about the table
        rather than about a row — and beside nothing else, because it is the
        one control on this screen that changes no address (§50.1).
      */}
      <div className="flex justify-end">
        <ColumnVisibilityMenu columns={columns} />
      </div>

      <Table>
        <TableCaption>
          {/*
            Said out loud, because the order of the rows is the one thing on
            this screen a reader cannot check for themselves: the closest name
            matches come first, and a resident matched by their address or
            their number sits below every resident matched by name (§51).
          */}
          {query.q === undefined
            ? null
            : "Ordered by how closely each resident matches the search. "}
          Age and classification derived on {asOf}, from this municipality&apos;s
          thresholds.
        </TableCaption>
        <TableHeader>
          <TableRow>
            {shown.map((column) => (
              <ColumnHead key={column} query={query} column={column} />
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {residents.map((resident) => (
            <TableRow key={resident.id}>
              {shown.map((column) => CELLS[column](resident))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
