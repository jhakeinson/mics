"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";

import type {
  AuditActorOptionPayload,
  AuditFilterBarangayPayload,
} from "@/app/api/audit-logs/payload";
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
// The narrow contract files and never `@/modules/audit`, which re-exports the
// repository and the database client with it (CODING_STANDARDS 6.6,
// `tests/unit/client-server-boundary.test.ts`).
import {
  auditActionLabel,
  auditEntityLabel,
  AUDIT_ACTIONS,
  AUDIT_ACTION_PRESENTATIONS,
  AUDIT_ENTITY_TYPES,
  type AuditAction,
} from "@/modules/audit/contract";
import { auditFiltersApplied, type AuditTrailQuery } from "@/modules/audit/list-contract";

import { auditActorOptions } from "./actor-options";
import { auditTrailAddress, clearedFiltersAddress } from "./query";

/**
 * §46's filters: actor, action, entity type, barangay and a range of recorded
 * days (PRD §46, §50.1, §61, §82; ticket 107).
 *
 * **Every one of them narrows the query.** The selection is pushed into the
 * URL and the server answers the new address (CODING_STANDARDS 6.5, 4.7).
 * Nothing here holds an entry, and there is no client-side filter over a page
 * already fetched: the trail is the one table in the application that only
 * grows, so a filter applied to what arrived would be a filter over twenty
 * rows of a municipality's history pretending to be an answer about all of it —
 * and the entries it discarded would be entries the browser had already been
 * handed.
 *
 * A client component because a `<select>` is an interaction, not because the
 * state is the client's. `router.push` and not `replace`, so the browser's
 * back button undoes a narrowing — which is what an investigator who has
 * filtered too far reaches for. `auditTrailAddress` resets the window on every
 * change, because page three of one narrowing is not page three of another.
 *
 * **The barangay filter is absent for a reader whose scope is one barangay**,
 * and the *screen* is where that decision belongs rather than the repository:
 * `auditBarangayFilter` `and`s the filter on for everybody, so every value but
 * their own would answer with nothing, and a control whose options all answer
 * with nothing is not a control (CODING_STANDARDS 1.6). The options come from
 * the same tenant-scoped read as the entries, so there is no way to ask about
 * another municipality's units.
 *
 * **The actor options are the trail's own** and not the staff roster:
 * `listAuditActors` argues why — §21.3 grants `org:audit:read` to a reader who
 * may hold no `org:user:read` — and it is why the list here can be rendered
 * flat, with the people first and the unattributed capacities after them.
 * `./actor-options.ts` is what turns the roster into options, and what makes
 * sure the one the address asked for is among them.
 *
 * The value sets for action and entity type come from `@/modules/audit/contract`
 * rather than being spelled again, and are labelled with the same functions the
 * entries below them are, so a reader who filters to *Archived* recognises the
 * rows they get back (CODING_STANDARDS 6.6, 9.3).
 */

/**
 * The value that means "no filter". Radix's `Select` reserves the empty string
 * for the unselected state, so the unfiltered case needs a value of its own —
 * and it cannot collide with a real one, because every actor value this screen
 * produces is tagged `user:` or `role:` (`auditActorFilterValue`).
 */
const ANY = "any";

export function AuditTrailFilters({
  query,
  actors,
  barangays,
  municipalityWide,
  href,
}: {
  query: AuditTrailQuery;
  /** Who appears in this reader's trail — the endpoint's answer, empty when
   * the read failed or the trail names nobody. */
  actors: readonly AuditActorOptionPayload[];
  /** The units §46's barangay selector may be set to; empty for a
   * barangay-scoped reader (see `AuditTrailPayload.barangays`). */
  barangays: readonly AuditFilterBarangayPayload[];
  municipalityWide: boolean;
  /**
   * The path these controls narrow. A parameter for `AuditTrailPagination`'s
   * reason: ticket 108's platform trail is a different address, and a screen
   * whose controls linked to `/audit` from there would send the reader to
   * somebody else's trail.
   */
  href: string;
}) {
  const router = useRouter();

  const narrow = (overrides: Partial<AuditTrailQuery>) =>
    router.push(`${href}${auditTrailAddress(query, overrides)}`);

  return (
    <section
      aria-label="Filter the audit trail"
      className="flex flex-col gap-4 rounded-lg border p-4"
    >
      <div className="flex flex-wrap items-end gap-4">
        <FilterSelect
          id="filter-actor"
          label="Actor"
          anyLabel="Anyone"
          width="w-72"
          options={auditActorOptions(actors, query.actor)}
          value={query.actor}
          onChange={(actor) => narrow({ actor })}
        />

        <FilterSelect
          id="filter-action"
          label="Action"
          anyLabel="Any action"
          width="w-56"
          options={AUDIT_ACTIONS.map((action) => ({
            value: action,
            // Qualified by the entity, because §37's labels are only unique
            // inside one: `Registered`, `Created` and `Updated` are each an
            // action of several subjects, and a flat list of bare verbs would
            // offer a reader three identical-looking options.
            label: auditActionOptionLabel(action),
          }))}
          value={query.action}
          onChange={(action) => narrow({ action })}
        />

        <FilterSelect
          id="filter-entity-type"
          label="Record type"
          anyLabel="Any record type"
          width="w-48"
          options={AUDIT_ENTITY_TYPES.map((entityType) => ({
            value: entityType,
            label: auditEntityLabel(entityType),
          }))}
          value={query.entityType}
          onChange={(entityType) => narrow({ entityType })}
        />

        {/*
          Offered only to a municipality-wide reader, and it is the *scope* that
          decides rather than the roster being empty: the two agree, and
          checking the scope says which of the two facts is the reason (§61).
        */}
        {municipalityWide ? (
          <FilterSelect
            id="filter-barangay"
            label="Barangay"
            anyLabel="Any barangay"
            width="w-56"
            options={barangays.map((barangay) => ({
              value: barangay.id,
              label: barangay.name,
            }))}
            value={query.barangayId}
            onChange={(barangayId) => narrow({ barangayId })}
          />
        ) : null}
      </div>

      <div className="flex flex-wrap items-end gap-4">
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-sm font-medium">
            {/*
              The legend says which zone the days are read in, because that is
              the whole of "in a way a reader can predict": the times printed on
              the entries below are Manila's, the bounds are the same calendar's
              midnights, and a reader checking one against the other has to be
              able to see that they agree (`auditRecordedRange`).
            */}
            Recorded between (Philippine days, both included)
          </legend>
          <div className="flex items-end gap-2">
            <div className="flex flex-col gap-2">
              <Label htmlFor="filter-recorded-from" className="sr-only">
                Recorded from
              </Label>
              <Input
                id="filter-recorded-from"
                type="date"
                className="w-40"
                value={query.recordedFrom ?? ""}
                onChange={(event) =>
                  narrow({ recordedFrom: event.target.value || undefined })
                }
              />
            </div>
            <span className="pb-2 text-sm text-muted-foreground">and</span>
            <div className="flex flex-col gap-2">
              <Label htmlFor="filter-recorded-to" className="sr-only">
                Recorded to
              </Label>
              <Input
                id="filter-recorded-to"
                type="date"
                className="w-40"
                value={query.recordedTo ?? ""}
                onChange={(event) => narrow({ recordedTo: event.target.value || undefined })}
              />
            </div>
          </div>
        </fieldset>

        {/*
          A link rather than a button, because clearing the filters is an
          address: this one without them. Absent when there is nothing to clear,
          so the screen does not offer an action with no effect.
        */}
        {auditFiltersApplied(query) ? (
          <Button asChild variant="ghost">
            <Link href={clearedFiltersAddress(href, query)}>Clear filters</Link>
          </Button>
        ) : null}
      </div>
    </section>
  );
}

/**
 * One actor option, in the words the entries below use for the same person
 * (tickets 103 and 107).
 *
 * A `USER` is the Clerk id — which is the whole of what §16.2's mirror knows,
 * and what every entry shows — with the capacity the trail last recorded them
 * in after it, so a reader scanning the list can tell two identifiers apart by
 * something other than their suffix. The role is a *label* and not part of the
 * match: the filter finds everything that person did, in whatever capacity.
 *
 * A `ROLE` is the unattributed remainder, and says so in the same words
 * `AuditEntryItem` uses for the entries it will return — "(not identified)" —
 * because a reader who picks it has to recognise what comes back.
 */
/**
 * One action option, qualified by the record type it is filed against.
 *
 * `AUDIT_ACTION_PRESENTATIONS` carries each action's entity type, which is why
 * `auditEntityLabel` can be reached from the action without parsing the
 * `<subject>.<verb>` string — the one case where the two disagree is
 * `user.invited`, filed against `user_invitation` because the invitation is
 * what exists at that moment.
 */
function auditActionOptionLabel(action: AuditAction): string {
  return `${auditEntityLabel(AUDIT_ACTION_PRESENTATIONS[action].entityType)}: ${auditActionLabel(action)}`;
}

/* -------------------------------------------------------------------------
 * The controls
 * ---------------------------------------------------------------------- */

/**
 * One of §46's value-set filters: a select whose unselected state is *no
 * filter*.
 *
 * `src/app/residents/resident-filters.tsx` has the same control for §52 and
 * the two are deliberately not shared — that one sits beside a search box and
 * a sort, and unifying two screens that agree only on a `<select>` would buy
 * one deduplication and pay for it in a component with a flag for each.
 *
 * **The narrowing is a lookup rather than an assertion**, which is the reason
 * to have written it generically: Radix hands back a `string`, and
 * `values.find` turns that into a member of the option list or `undefined` —
 * so a value this build does not offer becomes *no filter*, which is the same
 * forgiveness `auditTrailQuery` shows a hand-edited address
 * (CODING_STANDARDS 2.1, 2.4). A cast would have asserted the browser's string
 * was an `AuditAction` and put whatever it actually was into a query string.
 *
 * `Value extends string` rather than a union of the four, so the actor and
 * barangay filters — whose options are row-derived rather than declared value
 * sets — are the same component and not exceptions to it.
 */
/** One option of one of §46's value-set filters. `./actor-options.ts` declares
 * the same shape for the actor's, which is the one whose option list is not a
 * declared tuple. */
type FilterOption<Value extends string = string> = {
  readonly value: Value;
  readonly label: string;
};

function FilterSelect<Value extends string>({
  id,
  label,
  anyLabel,
  width,
  options,
  value,
  onChange,
}: {
  id: string;
  label: string;
  /** What the unfiltered state is called. */
  anyLabel: string;
  /** The trigger's width, as a Tailwind class — the shape
   * `src/app/residents/resident-filters.tsx` takes for the same control. */
  width: string;
  options: readonly FilterOption<Value>[];
  value: Value | undefined;
  onChange: (value: Value | undefined) => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>{label}</Label>
      <Select
        value={value ?? ANY}
        onValueChange={(selected) =>
          onChange(options.find((option) => option.value === selected)?.value)
        }
      >
        <SelectTrigger id={id} className={width}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ANY}>{anyLabel}</SelectItem>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
