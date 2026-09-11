"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";

import type { ResidentFilterBarangayPayload } from "@/app/api/residents/payload";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { AGE_GROUPS } from "@/modules/residents/classification";
import { CIVIL_STATUSES, RESIDENT_SEXES } from "@/modules/residents/contract";
import {
  RESIDENT_LIST_STATUSES,
  residentFiltersApplied,
  withoutResidentFilters,
  type ResidentListQuery,
} from "@/modules/residents/list-contract";

import {
  AGE_GROUP_LABELS,
  CIVIL_STATUS_LABELS,
  RESIDENT_STATUS_LABELS,
  SEX_LABELS,
} from "./labels";
import { residentListAddress } from "./query";

/**
 * §52's filters: barangay, age group, sex, civil status, the two date ranges,
 * and active or archived (PRD §52, §50.1, §61; #79).
 *
 * **Every one of them narrows the query.** The selection is pushed into the URL
 * and the server answers the new address (CODING_STANDARDS 6.5, 4.7). Nothing
 * here holds a row, and there is no client-side filter over a list already
 * fetched: at §82's scale that would be one page of rows standing in for the
 * municipality, and the rows it discarded would be rows the caller had already
 * been handed — which is the thing §50.1 rules out in so many words.
 *
 * A client component because a `<select>` is an interaction, not because the
 * state is the client's. `router.push` and not `replace`, so the browser's
 * back button undoes a filter — which is what a person who has narrowed a list
 * too far reaches for. `residentListAddress` resets the window on every change,
 * because page three of one filter is not page three of another.
 *
 * **The barangay filter is absent for an actor whose scope is one barangay**,
 * and that is §52's own rule read from the screen: every row they can reach is
 * in their barangay already, so the control would have one legal value and no
 * effect (§61). It is not the enforcement — the repository drops a barangay
 * filter for such an actor and could only ever have narrowed within their
 * scope anyway (CODING_STANDARDS 1.6, and `residentBarangayFilter` for the
 * argument). The options are the ones the registry answered with; a
 * municipality-wide reader gets their own municipality's barangays and there
 * is no way to ask for another's, because the roster came from the same
 * tenant-scoped read as the rows.
 *
 * **§51's term is untouched by all of this.** A filter narrows a search rather
 * than replacing it, so the term travels through every address built here —
 * `residentListAddress` spreads the query it was given — and a reader who has
 * typed a name can then ask for the seniors among the matches.
 *
 * Column visibility is deliberately not here and not reachable from here. It
 * is `./use-visible-columns.ts`'s, in the browser, and the two mechanisms
 * share no import in either direction: a shared address carries these filters
 * and the recipient's own column choice applies (#79).
 *
 * The value sets come from the pure contract files rather than being spelled
 * again, so a filter cannot offer a value the column does not hold, and the
 * labels are `./labels.ts`'s — the same words the table's cells use, because a
 * reader who filters to *Senior citizen* has to recognise the rows they get
 * back (CODING_STANDARDS 6.6, 9.3).
 */

/**
 * The value that means "no filter". Radix's `Select` reserves the empty string
 * for the unselected state, so the unfiltered case needs a value of its own.
 */
const ANY = "any";

export function ResidentFilters({
  query,
  barangays,
  municipalityWide,
}: {
  query: ResidentListQuery;
  /**
   * The barangays §52's selector may be set to — the registry's own answer,
   * empty for a barangay actor (see `ResidentListPayload.barangays`).
   */
  barangays: readonly ResidentFilterBarangayPayload[];
  municipalityWide: boolean;
}) {
  const router = useRouter();

  const narrow = (overrides: Partial<ResidentListQuery>) =>
    router.push(residentListAddress(query, overrides));

  return (
    <section
      aria-label="Filter the registry"
      className="flex flex-col gap-4 rounded-lg border p-4"
    >
      <div className="flex flex-wrap items-end gap-4">
        {/*
          Offered only to a municipality-wide reader, and it is the *scope* that
          decides rather than the roster being empty: the two agree, and
          checking the scope says which of the two facts is the reason (§61).
        */}
        {municipalityWide ? (
          <div className="flex flex-col gap-2">
            <Label htmlFor="filter-barangay">Barangay</Label>
            <Select
              value={query.barangayId ?? ANY}
              onValueChange={(value) =>
                narrow({ barangayId: value === ANY ? undefined : value })
              }
            >
              <SelectTrigger id="filter-barangay" className="w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ANY}>Any barangay</SelectItem>
                {barangays.map((barangay) => (
                  <SelectItem key={barangay.id} value={barangay.id}>
                    {barangay.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}

        <div className="flex flex-col gap-2">
          <Label htmlFor="filter-age-group">Age group</Label>
          <Select
            value={query.ageGroup ?? ANY}
            onValueChange={(value) =>
              narrow({
                ageGroup:
                  value === ANY
                    ? undefined
                    : (value as ResidentListQuery["ageGroup"]),
              })
            }
          >
            <SelectTrigger id="filter-age-group" className="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ANY}>Any age group</SelectItem>
              {AGE_GROUPS.map((ageGroup) => (
                <SelectItem key={ageGroup} value={ageGroup}>
                  {AGE_GROUP_LABELS[ageGroup]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex flex-col gap-2">
          <Label htmlFor="filter-sex">Sex</Label>
          <Select
            value={query.sex ?? ANY}
            onValueChange={(value) =>
              narrow({
                sex: value === ANY ? undefined : (value as ResidentListQuery["sex"]),
              })
            }
          >
            <SelectTrigger id="filter-sex" className="w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ANY}>Any sex</SelectItem>
              {RESIDENT_SEXES.map((sex) => (
                <SelectItem key={sex} value={sex}>
                  {SEX_LABELS[sex]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex flex-col gap-2">
          <Label htmlFor="filter-civil-status">Civil status</Label>
          <Select
            value={query.civilStatus ?? ANY}
            onValueChange={(value) =>
              narrow({
                civilStatus:
                  value === ANY
                    ? undefined
                    : (value as ResidentListQuery["civilStatus"]),
              })
            }
          >
            <SelectTrigger id="filter-civil-status" className="w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ANY}>Any civil status</SelectItem>
              {CIVIL_STATUSES.map((civilStatus) => (
                <SelectItem key={civilStatus} value={civilStatus}>
                  {CIVIL_STATUS_LABELS[civilStatus]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex flex-col gap-2">
          <Label htmlFor="filter-status">Record</Label>
          <Select
            value={query.status ?? ANY}
            onValueChange={(value) =>
              narrow({
                status:
                  value === ANY
                    ? undefined
                    : (value as ResidentListQuery["status"]),
              })
            }
          >
            <SelectTrigger id="filter-status" className="w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {/*
                "In circulation" rather than "Any": the unfiltered registry is
                the residents §47 has not archived, which is neither "all
                three states" nor the same thing as choosing Active. Saying
                "Any" would claim the archived are in the answer when they are
                not (see `residentLifecycle`).
              */}
              <SelectItem value={ANY}>In circulation</SelectItem>
              {RESIDENT_LIST_STATUSES.map((status) => (
                <SelectItem key={status} value={status}>
                  {RESIDENT_STATUS_LABELS[status]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-4">
        <DayRange
          legend="Registered between"
          idPrefix="registered"
          from={query.registeredFrom}
          to={query.registeredTo}
          onFrom={(registeredFrom) => narrow({ registeredFrom })}
          onTo={(registeredTo) => narrow({ registeredTo })}
        />
        <DayRange
          legend="Updated between"
          idPrefix="updated"
          from={query.updatedFrom}
          to={query.updatedTo}
          onFrom={(updatedFrom) => narrow({ updatedFrom })}
          onTo={(updatedTo) => narrow({ updatedTo })}
        />

        {/*
          A link rather than a button, because clearing the filters is an
          address: the current one without them, which keeps the reader's sort
          and their search term. Absent when there is nothing to clear, so the
          screen does not offer an action with no effect.
        */}
        {residentFiltersApplied(query) ? (
          <Button asChild variant="ghost">
            <Link href={residentListAddress(withoutResidentFilters(query), {})}>
              Clear filters
            </Link>
          </Button>
        ) : null}
      </div>
    </section>
  );
}

/**
 * One of §52's two date ranges: a pair of day inputs, both ends optional.
 *
 * Written once for the registration dates and the update dates, because they
 * are one control read against two columns. Either end alone is a legitimate
 * range — "since 1 January" and "up to 31 March" are both things a reader
 * means — so each input pushes its own address and neither waits for the
 * other.
 *
 * `type="date"` rather than a calendar component, deliberately: it is the
 * browser's own picker, it is keyboard-accessible and localized without any
 * JavaScript of ours, and it yields exactly the `YYYY-MM-DD` the contract
 * parses. The value is pushed `onChange`, which for a day input fires when a
 * complete date has been chosen or the field cleared rather than per
 * keystroke.
 *
 * A range written backwards is not corrected here. It reaches the query,
 * answers with no rows, and leaves both dates in the controls for the reader
 * to see — swapping them would answer a question they did not ask (see
 * `RESIDENT_LIST_FILTERS`).
 */
function DayRange({
  legend,
  idPrefix,
  from,
  to,
  onFrom,
  onTo,
}: {
  legend: string;
  idPrefix: string;
  from: string | undefined;
  to: string | undefined;
  onFrom: (day: string | undefined) => void;
  onTo: (day: string | undefined) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-2 text-sm font-medium">{legend}</legend>
      <div className="flex items-end gap-2">
        <div className="flex flex-col gap-2">
          <Label htmlFor={`filter-${idPrefix}-from`} className="sr-only">
            {legend}: from
          </Label>
          <Input
            id={`filter-${idPrefix}-from`}
            type="date"
            className="w-40"
            value={from ?? ""}
            onChange={(event) => onFrom(event.target.value || undefined)}
          />
        </div>
        <span className="pb-2 text-sm text-muted-foreground">and</span>
        <div className="flex flex-col gap-2">
          <Label htmlFor={`filter-${idPrefix}-to`} className="sr-only">
            {legend}: to
          </Label>
          <Input
            id={`filter-${idPrefix}-to`}
            type="date"
            className="w-40"
            value={to ?? ""}
            onChange={(event) => onTo(event.target.value || undefined)}
          />
        </div>
      </div>
    </fieldset>
  );
}
