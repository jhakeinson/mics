import Form from "next/form";
import Link from "next/link";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  RESIDENT_FILTER_FIELDS,
  type ResidentListQuery,
} from "@/modules/residents/list-contract";
import { MAX_RESIDENT_SEARCH_LENGTH } from "@/modules/residents/search";

import { residentListAddress } from "./query";

/**
 * §51's one box: whatever the resident in front of the clerk said (PRD §51,
 * §50.1; #78).
 *
 * One input and not a field per search key, which is §51's own shape. A
 * resident says "Peña", or reads a code off a card, or gives a birthday, or a
 * street, or a number, and the person at the counter should be able to type it
 * without first deciding which of §51's seven fields they are holding —
 * `src/modules/residents/search.ts` decides that on the server, where the
 * decision can also be refused (the mobile number is only searchable for
 * some readers, §21.3).
 *
 * **`next/form` and not a client component.** The term belongs in the address
 * like the sort and the window do (§50.1, CODING_STANDARDS 6.5), and a `GET`
 * form is the browser's own way of putting a typed value there: submitting
 * navigates to `/residents?q=…`, the server answers the new address, and the
 * back button undoes the search because it is a navigation and not state. What
 * `next/form` adds over a plain `<form>` is the client-side transition and the
 * prefetch, so this stays a server component and ships no JavaScript of its
 * own — and still works in a browser running none, which a barangay hall on a
 * borrowed machine is a real case of.
 *
 * The sort, the window and **§52's filters** travel as hidden inputs because a
 * `GET` form submission *replaces* the query string: without them, searching
 * would silently reset the order the reader had chosen and drop every filter
 * they had set, and clearing the search afterwards would restore a sort they
 * never asked for. That is #79's "a filter narrows a search rather than
 * replacing it" read from the other direction — a search must narrow a filter
 * too, and a `GET` form is the one control on this screen that could
 * accidentally have widened one.
 *
 * `offset` is deliberately not among them — page three of the registry is not
 * page three of a search, and may not exist at all.
 */
export function ResidentSearchBox({
  query,
  mobileNumberSearchable,
}: {
  query: ResidentListQuery;
  /**
   * Whether to offer a mobile number as something to type (§51's "where
   * permitted").
   *
   * It changes the placeholder and nothing else. A caller without the grant
   * who types a number anyway is answered with no rows by the query itself,
   * which is the enforcement (CODING_STANDARDS 1.6) — this only avoids
   * inviting them to try.
   */
  mobileNumberSearchable: boolean;
}) {
  return (
    <Form action="/residents" className="flex flex-wrap items-end gap-3">
      <input type="hidden" name="sort" value={query.sort} />
      <input type="hidden" name="direction" value={query.direction} />
      <input type="hidden" name="limit" value={String(query.limit)} />
      {/*
        Walked from the contract's own list rather than written out, for
        `residentListParams`'s reason: a filter added there and forgotten here
        would be a filter that silently vanished the moment somebody searched.
      */}
      {RESIDENT_FILTER_FIELDS.map((field) => {
        const value = query[field];

        return value === undefined ? null : (
          <input key={field} type="hidden" name={field} value={value} />
        );
      })}

      <div className="flex flex-1 flex-col gap-2 sm:max-w-lg">
        <Label htmlFor="resident-search">Search the registry</Label>
        <Input
          id="resident-search"
          name="q"
          type="search"
          /*
            Uncontrolled, and seeded from the address: the box shows the term
            the rows on screen were matched by, so a reader who followed a
            shared link can see what was searched and edit it rather than
            guess. `maxLength` is the contract's own ceiling, so the browser
            refuses what the parse would have discarded.
          */
          defaultValue={query.q ?? ""}
          maxLength={MAX_RESIDENT_SEARCH_LENGTH}
          placeholder={
            mobileNumberSearchable
              ? "Resident code, name, date of birth, address or mobile number"
              : "Resident code, name, date of birth or address"
          }
          autoComplete="off"
        />
      </div>

      <Button type="submit">Search</Button>

      {/*
        A link rather than a second submit button, because clearing is an
        address and not a submission: it is the current address without the
        term, which keeps the reader's sort and gives them back the whole
        registry in it. Absent when there is nothing to clear.
      */}
      {query.q === undefined ? null : (
        <Button asChild variant="ghost">
          <Link href={residentListAddress(query, { q: undefined })}>Clear</Link>
        </Button>
      )}
    </Form>
  );
}
