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

import {
  AGE_GROUP_LABELS,
  RESIDENT_STATUS_LABELS,
  residentFullName,
  SEX_LABELS,
} from "./labels";
import { nextDirection, residentListAddress } from "./query";

/**
 * §50's table: one page of residents, with the age and the classification
 * derived for the day it was read (PRD §50, §50.1, §40, §51; #77, #78).
 *
 * A server component, and the whole of §50.1's diagram ends here: the rows
 * arrive already ordered and windowed by the query, and the column headers are
 * *links* rather than click handlers, because the sort is part of the address
 * (CODING_STANDARDS 4.7, 6.5) — links that go quiet while §51's search is
 * deciding the order instead (`SortableHead`). There is no client-side grid,
 * no accumulated row list and nothing to hide — a row this page did not
 * receive is a row the browser cannot recover, which is §50.1's own
 * requirement and the reason a barangay user's restriction is enforced by the
 * predicate rather than here.
 *
 * `Age` and `Classification` are not columns of any table. They come off
 * `resident.classification`, which the route derived from this municipality's
 * thresholds against today's date, once for the whole page (ADR-0020, #75).
 * Nothing is computed in this file and there is deliberately nothing to
 * compute: a component that worked an age out from a date of birth would be
 * §40 implemented a second time, in the one place that cannot see the
 * thresholds it depends on.
 *
 * Column visibility is #79's, and is deliberately absent: it is client state
 * over the columns below, never a request for more of them.
 *
 * No colour literals and no palette classes — everything resolves through the
 * design tokens, so a municipality's branding reaches this table like any
 * other surface (CODING_STANDARDS 6.2, §17.2).
 */

/**
 * §50's columns that a click can order, with the words in the header.
 *
 * `Classification` is not among them and that is not an omission: §40's groups
 * are a bucketing of the age, so ordering by classification would be ordering
 * by age under a second name (see `RESIDENT_SORTS`). The `Age` header is the
 * one to click, and the ordering is the same one.
 *
 * Total over the contract's closed set, so a sort key added there is a compile
 * error here rather than a column nobody can reach.
 */
const SORTABLE: Readonly<Record<ResidentSort, string>> = {
  name: "Name",
  dateOfBirth: "Date of birth",
  age: "Age",
  sex: "Sex",
  barangay: "Barangay",
  status: "Status",
};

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

/** The arrow a sorted column carries, and nothing on the others. */
function SortIndicator({
  query,
  column,
}: {
  query: ResidentListQuery;
  column: ResidentSort;
}) {
  if (query.sort !== column) {
    return null;
  }

  return (
    <span aria-hidden className="ml-1 text-muted-foreground">
      {query.direction === "asc" ? "↑" : "↓"}
    </span>
  );
}

/**
 * One column heading: the link that asks for that order, or the plain words
 * while a search is deciding the order instead (§50, §51; #78).
 *
 * **Quiet rather than gone.** A search orders by relevance and the column sort
 * does not apply, so a link that still offered to sort would be offering
 * something the query will ignore, and an arrow on the current column would be
 * claiming an order the rows are not in. Removing the headings instead would
 * move every column under the reader's eye the moment they typed, on the one
 * screen where they are trying to read across a row — so the words stay, in
 * the same place, and stop being clickable.
 *
 * `title` says why on hover, because a control that has gone quiet with no
 * explanation reads as broken. Nothing here decides the order; the repository
 * does, from the same `q` (CODING_STANDARDS 1.6's UI-half reasoning applied to
 * an ordering rather than to a permission).
 */
function SortableHead({
  query,
  column,
}: {
  query: ResidentListQuery;
  column: ResidentSort;
}) {
  if (query.q !== undefined) {
    return (
      <TableHead
        className="text-muted-foreground"
        title="A search is ordered by how closely each resident matches. Clear the search to sort by a column."
      >
        {SORTABLE[column]}
      </TableHead>
    );
  }

  return (
    <TableHead>
      <Link
        href={residentListAddress(query, {
          sort: column,
          direction: nextDirection(query, column),
        })}
        aria-label={`Sort by ${SORTABLE[column].toLowerCase()}`}
        className="hover:underline"
      >
        {SORTABLE[column]}
        <SortIndicator query={query} column={column} />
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

  return (
    <Table>
      <TableCaption>
        {/*
          Said out loud, because the order of the rows is the one thing on this
          screen a reader cannot check for themselves: the closest name matches
          come first, and a resident matched by their address or their number
          sits below every resident matched by name (§51).
        */}
        {query.q === undefined
          ? null
          : "Ordered by how closely each resident matches the search. "}
        Age and classification derived on {asOf}, from this municipality&apos;s
        thresholds.
      </TableCaption>
      <TableHeader>
        <TableRow>
          <SortableHead query={query} column="name" />
          <SortableHead query={query} column="dateOfBirth" />
          <SortableHead query={query} column="age" />
          <SortableHead query={query} column="sex" />
          <SortableHead query={query} column="barangay" />
          {/*
            Not a link: see `SORTABLE`. Ordering by §40's group is ordering by
            the age beside it, and offering both would be one `ORDER BY` under
            two names.
          */}
          <TableHead>Classification</TableHead>
          <SortableHead query={query} column="status" />
        </TableRow>
      </TableHeader>
      <TableBody>
        {residents.map((resident) => (
          <TableRow key={resident.id}>
            <TableCell className="font-medium">
              {/*
                The name is the way into the record, and the record is where
                §39's other fields and §51's mobile number live — this page
                carries neither (§73). The route behind that page refuses the
                caller on its own checks, so a link is a link and not an
                entitlement (§63, CODING_STANDARDS 1.6).
              */}
              <Link
                href={`/residents/${resident.id}`}
                className="hover:underline"
              >
                {residentFullName(resident)}
              </Link>
              <span className="block font-mono text-xs text-muted-foreground">
                {resident.residentCode}
              </span>
            </TableCell>
            <TableCell>{resident.dateOfBirth}</TableCell>
            {/*
              Right-aligned, as §50's own table prints it: a column of numbers
              is read down its units digit.
            */}
            <TableCell className="text-right tabular-nums">
              {resident.classification.age}
            </TableCell>
            <TableCell>{SEX_LABELS[resident.sex]}</TableCell>
            <TableCell>{resident.barangayName}</TableCell>
            <TableCell>
              {AGE_GROUP_LABELS[resident.classification.ageGroup]}
            </TableCell>
            <TableCell>
              <Badge variant={STATUS_VARIANT[resident.status]}>
                {RESIDENT_STATUS_LABELS[resident.status]}
              </Badge>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
