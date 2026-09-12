import type { AuditActorOptionPayload } from "@/app/api/audit-logs/payload";
// The narrow contract files and never `@/modules/audit`, which re-exports the
// repository and the database client with it (CODING_STANDARDS 6.6): this is
// imported by a `"use client"` component.
import { auditActorRoleLabel } from "@/modules/audit/contract";
import {
  auditActorFilterValue,
  parseAuditActorFilter,
} from "@/modules/audit/list-contract";

/**
 * What §46's actor filter offers, and what each option is called (ticket 107).
 *
 * Its own file rather than a corner of `./trail-filters.tsx` because it is pure
 * and has a rule in it worth testing directly (CODING_STANDARDS 8.1): the
 * option list is not simply the roster, and the difference is a correctness
 * property rather than a detail of the control that renders it.
 */

/** One option of the filter: the value the address carries and the words a
 * person reads. One type rather than a values list beside a labels record, so a
 * value with no label is not representable. */
export type AuditActorFilterOption = {
  readonly value: string;
  readonly label: string;
};

/**
 * The option list, **including whatever the address asked for**.
 *
 * The roster is the actors of *this* reader's own scoped trail, which is what
 * keeps it from disclosing a staff list (`listAuditActors`). That has a
 * consequence for a shared link: a colleague may send an address naming
 * somebody who has acted in the municipality but not in the barangay this
 * reader can see — and then the option is not in the list, which leaves the
 * `<Select>` holding a value it has no item for and rendering an **empty**
 * trigger. The page would be showing an empty result while no longer saying
 * what was asked, which is the one thing that empty state exists to do.
 *
 * So an asked-for value the roster does not carry is appended, labelled by what
 * can honestly be said about it — the filter's own two kinds, and the fact that
 * it matches nothing here. It discloses nothing: the value came out of the
 * reader's own address, and this says only that their trail has no entries
 * under it.
 *
 * An unreadable value cannot reach here — `auditTrailQuery` refuses the shape
 * and the field falls back to absent — so the `null` arm is the shape the
 * compiler requires rather than a case a reader meets. It prints the value
 * rather than inventing a label for it.
 */
export function auditActorOptions(
  actors: readonly AuditActorOptionPayload[],
  asked: string | undefined,
): AuditActorFilterOption[] {
  const options = actors.map((actor) => ({
    value: auditActorFilterValue(actor),
    label: auditActorOptionLabel(actor),
  }));

  if (asked === undefined || options.some((option) => option.value === asked)) {
    return options;
  }

  return [...options, { value: asked, label: unmatchedActorLabel(asked) }];
}

/**
 * One actor option, in the words the entries below it use for the same person
 * (tickets 103 and 107).
 *
 * A `USER` is the Clerk id — which is the whole of what §16.2's mirror knows,
 * and what every entry shows — with the capacity they hold after it, so a
 * reader scanning the list can tell two identifiers apart by something other
 * than their suffix. The role is a *label* and not part of the match: the
 * filter finds everything that person did, in whatever capacity.
 *
 * A `ROLE` is the unattributed remainder, and says so in the same words
 * `AuditEntryItem` uses for the entries it will return — "(not identified)" —
 * because a reader who picks it has to recognise what comes back.
 */
export function auditActorOptionLabel(actor: AuditActorOptionPayload): string {
  if (actor.kind === "ROLE") {
    return `${auditActorRoleLabel(actor.role)} (not identified)`;
  }

  return actor.role === null
    ? actor.clerkUserId
    : `${actor.clerkUserId} · ${auditActorRoleLabel(actor.role)}`;
}

function unmatchedActorLabel(asked: string): string {
  const parsed = parseAuditActorFilter(asked);

  if (parsed === null) return asked;

  return parsed.kind === "USER"
    ? `${parsed.clerkUserId} (no entries here)`
    : `${auditActorRoleLabel(parsed.role)} (not identified, no entries here)`;
}
