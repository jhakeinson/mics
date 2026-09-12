import Link from "next/link";

import type { AuditEntryPayload } from "@/app/api/audit-logs/payload";
import { Badge } from "@/components/ui/badge";
// The narrow contract file and never `@/modules/audit`, which re-exports the
// repository and the database with it (CODING_STANDARDS 6.6). This file carries
// no `"use client"` today, and ticket 105 and ticket 107 render it beside controls that do.
import {
  auditActionLabel,
  auditActionSummary,
  auditActorRoleLabel,
  type RenderedAuditDiff,
  type RenderedValue,
} from "@/modules/audit/contract";

/**
 * One §46 entry as a person reads it, and the whole of how the trail is
 * rendered anywhere in the application (ticket 106).
 *
 * **Shared on purpose.** §46's history is asked for from three places — the
 * municipality's viewer (ticket 106), a resident's own section (ticket 105) and the
 * platform's trail (ticket 108) — and three renderings of one row would be three
 * chances to say something different about the same event. So this is the one,
 * and it takes nothing but entries.
 *
 * It is a **server component**: there is nothing here to interact with, so
 * there is no reason to send it. That also settles the timestamp, which is
 * formatted once on the server against `Asia/Manila` rather than against
 * whatever zone the reader's browser claims — §56's staff table does the same,
 * and a trail whose times shift with the reader is not evidence.
 *
 * **It assumes no municipality** (ticket 108). Nothing here reads a tenant, names
 * one, or asks whether the entry has one: an entry carries its own actor, its
 * own subject and its own changes, and a platform-scoped trail whose entries
 * belong to no municipality renders through this unchanged.
 *
 * **It decides nothing about authorization.** Whether a subject is linked was
 * settled on the server, per reader, at serialisation
 * (`src/app/api/audit-logs/subject.ts`) — `subject.href` is either an address
 * this reader may follow or null, and there is no check to forget here and no
 * address to manufacture (CODING_STANDARDS 1.6).
 *
 * The empty case is deliberately not here. What "nothing yet" means differs by
 * surface — a municipality with no history, a resident who has never been
 * edited, a window past the end of a trail — and one sentence for all three
 * would be wrong twice. Each caller says its own.
 */

export function AuditEntryList({
  entries,
  /** What the list is called, for a reader navigating by landmark. */
  label,
}: {
  entries: readonly AuditEntryPayload[];
  label: string;
}) {
  return (
    <ul aria-label={label} className="divide-y" data-testid="audit-entries">
      {entries.map((entry) => (
        <AuditEntryItem key={entry.id} entry={entry} />
      ))}
    </ul>
  );
}

/**
 * One entry: what happened, to what, by whom, and when — then what changed.
 *
 * Exported beside the list because ticket 105's section renders a resident's history
 * inside a card of its own and has no use for the `<ul>` around it.
 */
export function AuditEntryItem({ entry }: { entry: AuditEntryPayload }) {
  return (
    <li className="flex flex-col gap-2 py-4 text-sm" data-testid="audit-entry">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        {/*
          The action is the headline and is labelled rather than printed:
          `municipality_domain.assigned` is the column's vocabulary (ticket 104). The
          sentence goes on the title, where an unfamiliar label can be read in
          full without the line growing — `auditActionSummary` answers null for
          an action this build has no words for, and `title` takes `undefined`.
        */}
        <span className="font-medium" title={auditActionSummary(entry.action) ?? undefined}>
          {auditActionLabel(entry.action)}
        </span>
        <time className="text-muted-foreground tabular-nums" dateTime={entry.createdAt}>
          {ENTRY_TIME.format(new Date(entry.createdAt))}
        </time>
      </div>

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
        <AuditSubject subject={entry.subject} />
        <span aria-hidden>·</span>
        <AuditActorName entry={entry} />
      </div>

      <AuditChanges changes={entry.changes} />
    </li>
  );
}

/**
 * The time, in the municipality's own zone.
 *
 * Built once at module scope: `Intl.DateTimeFormat` is expensive to construct
 * and this is on the path of every row of every page
 * (`@/modules/residents/calendar` makes the same note).
 */
const ENTRY_TIME = new Intl.DateTimeFormat("en-PH", {
  timeZone: "Asia/Manila",
  dateStyle: "medium",
  timeStyle: "short",
});

/**
 * What the entry is about — and one click to it, where the server established
 * this reader can follow one.
 *
 * The kind is always shown and the name only when there is one. Several of
 * §46's subjects are singular and have no name to resolve — the municipality's
 * branding, its thresholds, its duplicate scoring — and for those the kind *is*
 * the subject. For the rest a missing name means the row is gone or out of
 * reach, and the kind alone is the honest thing to show: it says what the entry
 * concerned without claiming to still be able to find it.
 */
function AuditSubject({ subject }: { subject: AuditEntryPayload["subject"] }) {
  const named =
    subject.name === null ? (
      <span>{subject.kind}</span>
    ) : (
      <span>
        {subject.kind} <span className="text-foreground">{subject.name}</span>
      </span>
    );

  return subject.href === null ? (
    named
  ) : (
    <Link href={subject.href} className="underline underline-offset-4">
      {named}
    </Link>
  );
}

/**
 * Who acted, and the capacity the row recorded them in.
 *
 * Three cases and no fourth, because `AuditActor` is a closed union and a
 * renderer that forgot one would be printing an empty name (ticket 103). The role
 * comes off the entry rather than out of the actor, because the row records it
 * whether or not anybody resolved — which is why `ROLE_ONLY` can be rendered
 * usefully at all, and why an entry with neither is `SYSTEM` and says so
 * instead of inventing an unknown user.
 */
function AuditActorName({ entry }: { entry: AuditEntryPayload }) {
  const role = entry.actorRole === null ? null : auditActorRoleLabel(entry.actorRole);

  switch (entry.actor.kind) {
    case "USER":
      return (
        <span className="flex flex-wrap items-center gap-2">
          {/*
            The Clerk id, which is the whole of what §16.2's mirror knows: it
            holds a membership, never a name or an email. §56's staff table
            shows the same identifier and says so.
          */}
          <span className="font-mono text-xs text-foreground">{entry.actor.clerkUserId}</span>
          {role === null ? null : <span>{role}</span>}
          {/*
            The account's state *today*, unlike the role, which is the row's own
            snapshot — "this account has since been deactivated" is exactly what
            a reader of an old entry wants to be told (§56.2).
          */}
          {entry.actor.status === "INACTIVE" ? (
            <Badge variant="secondary">Deactivated since</Badge>
          ) : null}
        </span>
      );

    case "ROLE_ONLY":
      // Somebody acted and this tenant cannot say who. Saying the system did
      // would be a false statement in an audit trail rather than a missing one.
      return <span>{role === null ? "Somebody" : role} (not identified)</span>;

    case "SYSTEM":
      return <span>The system</span>;
  }
}

/**
 * What moved, in the reader's words — ticket 104's rendering, laid out.
 *
 * A creation has no before side at all, which is what `hasPrevious` decides:
 * the row's diff records `null` as the previous value of every key, so a
 * creation and an edit that cleared everything are the same three columns and
 * only the action tells them apart. Rendering a column of "None" for the first
 * would be the screen inventing a history the record never had.
 *
 * An entry with no fields renders nothing rather than an empty heading: §46
 * records that an actor invoked a mutation even when it moved nothing, and a
 * reader of such an entry is served by the action and the subject alone.
 */
function AuditChanges({ changes }: { changes: RenderedAuditDiff }) {
  if (changes.fields.length === 0) return null;

  return (
    <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[minmax(0,12rem)_1fr]">
      {changes.fields.map((field) => (
        <div key={field.field} className="contents">
          <dt className="text-muted-foreground">{field.label}</dt>
          <dd className="flex flex-wrap items-baseline gap-2">
            {field.previous === null ? null : (
              <>
                <span className="text-muted-foreground line-through">
                  <AuditValue value={field.previous} />
                </span>
                <span aria-hidden>→</span>
              </>
            )}
            <AuditValue value={field.next} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * One side of one changed field.
 *
 * A switch over the closed union and not a string, which is ticket 104's whole
 * point: an absent value reads as *cleared* rather than as a blank cell, a
 * withheld one says so rather than printing §73's marker, and a list and a
 * nested object have their own layout. A case forgotten here is a compile
 * error.
 */
function AuditValue({ value }: { value: RenderedValue }) {
  switch (value.kind) {
    case "NONE":
      return <span className="text-muted-foreground italic">None</span>;

    case "WITHHELD":
      // The field's name travels and its value does not (§73). It is said
      // rather than left blank, because "there is something here you are not
      // being shown" is different from "there is nothing here".
      return <span className="text-muted-foreground italic">Not shown</span>;

    case "TEXT":
      return <span>{value.text}</span>;

    case "IDENTIFIER":
      // A code or a key rather than a sentence, set so it is not read as one
      // and not broken mid-token.
      return <span className="font-mono text-xs break-all">{value.text}</span>;

    case "LIST":
      return (
        <ul className="flex flex-wrap gap-1">
          {value.items.map((item, index) => (
            <li key={`${item}-${index}`}>
              <Badge variant="outline">{item}</Badge>
            </li>
          ))}
        </ul>
      );

    case "DETAILS":
      return (
        <ul className="flex flex-col gap-0.5">
          {value.entries.map((nested) => (
            <li key={nested.label}>
              <span className="text-muted-foreground">{nested.label}: </span>
              {nested.text}
            </li>
          ))}
        </ul>
      );
  }
}
