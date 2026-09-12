import Link from "next/link";

import type { AuditEntryPayload } from "@/app/api/audit-logs/payload";
import type { ResidentHistoryPayload } from "@/app/api/residents/[id]/history/payload";
// §56's roster already labels a role and already falls back to the stored key;
// the trail needs the same reading of the same strings, so it is imported
// rather than written twice (CODING_STANDARDS 1.3).
import { roleLabel } from "@/app/settings/users/labels";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
// The narrow contract file and never `@/modules/audit`, which re-exports the
// repository and the database with it (CODING_STANDARDS 6.6).
import {
  auditActionLabel,
  auditActionSummary,
  type RenderedAuditDiff,
  type RenderedAuditField,
  type RenderedValue,
} from "@/modules/audit/contract";

/**
 * §46's change history, on the record it is about (PRD §46, §73, §79; ticket 105).
 *
 * A server component with no lookup of its own, like `./resident-detail.tsx`
 * beside it: it renders the payload the page was served, so what is on the
 * screen is exactly what the route was willing to answer with. That is what
 * makes §73's restriction structural here rather than cosmetic — a field this
 * reader may not see is not in `changes.fields` at all, decided at
 * serialisation by `renderAuditChanges` (ticket 104), so there is nothing on this
 * page to hide and no class anybody could remove (§63,
 * CODING_STANDARDS 1.6).
 *
 * **Nothing here decides whether it is rendered.** `../access.ts` pairs
 * `org:audit:read` with `org:resident:read` and the page omits the whole
 * section for a reader who lacks either — a barangay employee meets no
 * heading, not an empty one — and `/api/residents/[id]/history` refuses them
 * independently of both.
 *
 * **Paging is by link, and the window is in the address**
 * (CODING_STANDARDS 4.7, 6.5). The window is applied in the database, so a
 * record with a decade of corrections costs this page a screenful rather than
 * a decade; and because the offset is a query parameter, a page of the history
 * can be linked and reloaded. There is no "load more" and no accumulated
 * client list — the entries a reader never scrolled to were never sent.
 *
 * **This is the resident page's own section, deliberately built small.**
 * The municipality-wide viewer (ticket 106) owns the shared way of rendering
 * an entry; until that lands there is nothing to share with, and inventing an
 * abstraction across two screens that do not both exist yet would be inventing
 * it from one example. The rendering below is the minimum this screen needs,
 * and it is expected to be reconciled against that one rather than kept.
 *
 * No colour literals and no palette classes — everything resolves through the
 * design tokens, so a municipality's branding reaches this section like any
 * other (CODING_STANDARDS 6.2, §17.2).
 */

/**
 * Who acted, over the three cases the repository distinguishes and no fourth
 * (ticket 103).
 *
 * A `switch` over the union rather than a nullable name: a case forgotten here
 * is a compile error, and there is no shape in which an unresolved actor
 * renders as an empty name.
 *
 * The Clerk id in monospace, as §56's roster and §47's archived notice print
 * it: the users mirror holds no name or email (§16.2), so the identifier is
 * what an administrator can find the person by.
 */
function ActorLine({ entry }: { entry: AuditEntryPayload }) {
  const role =
    entry.actorRole === null ? null : (
      /*
        The role the actor held **at the time**, which is the row's own
        snapshot and is never looked up against the mirror — the whole reason
        `audit_logs.actor_role` is text rather than a reference (§46; see the
        schema). `roleLabel` falls back to printing the stored key, which is
        the right reading here: a role retired from §21.2 since the entry was
        written still has entries, and the key is more use to an auditor than
        a blank.

        `null` is a row that recorded no capacity at all, and is simply not
        said rather than said as "unknown".
      */
      <> · {roleLabel(entry.actorRole)} at the time</>
    );

  switch (entry.actor.kind) {
    case "USER":
      return (
        <span className="text-sm text-muted-foreground">
          <code className="font-mono">{entry.actor.clerkUserId}</code>
          {entry.actor.status === "INACTIVE" ? (
            <> (no longer active)</>
          ) : null}
          {role}
        </span>
      );

    case "ROLE_ONLY":
      return (
        <span className="text-sm text-muted-foreground">
          {/*
            Somebody acted and this municipality cannot say who — an entry from
            before the actor was recorded, or an id that resolves to nobody
            here. The role, where the row has one, is the whole of what can
            honestly be said.
          */}
          Somebody this municipality can no longer identify{role}
        </span>
      );

    case "SYSTEM":
      return (
        <span className="text-sm text-muted-foreground">
          The system, with no user behind it
        </span>
      );
  }
}

/**
 * One stored value as the reader is shown it, over `RenderedValue`'s six
 * shapes.
 *
 * `NONE` is given a word rather than left as an empty cell, which is ticket 104's
 * "renders as cleared, not as blank": a blank on the after side of a
 * correction is indistinguishable from a page that failed to render the value.
 * `WITHHELD` says that there is a value and that this reader is not shown it —
 * which only arises for a field §73 restricts and whose *presence* is not
 * itself the secret (`renderAuditChanges` drops the field entirely where it
 * is).
 */
function Value({ value, empty }: { value: RenderedValue; empty: string }) {
  switch (value.kind) {
    case "NONE":
      return <span className="text-muted-foreground">{empty}</span>;

    case "WITHHELD":
      return <span className="text-muted-foreground">Not shown to you</span>;

    case "TEXT":
      return <>{value.text}</>;

    case "IDENTIFIER":
      return <code className="font-mono text-xs">{value.text}</code>;

    case "LIST":
      return (
        <ul className="list-inside list-disc">
          {value.items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      );

    case "DETAILS":
      return (
        <ul className="flex flex-col gap-0.5">
          {value.entries.map((detail) => (
            <li key={detail.label}>
              <span className="text-muted-foreground">{detail.label}: </span>
              {detail.text}
            </li>
          ))}
        </ul>
      );
  }
}

/**
 * One field that moved, as before and after.
 *
 * The arrow is only drawn when there is a before side to point away from:
 * `previous` is null exactly on a creation (`hasPrevious`), where every field
 * is being set for the first time and "None → Juan" would be reporting a
 * change that did not happen.
 */
function FieldChange({ field }: { field: RenderedAuditField }) {
  return (
    <div
      className="flex flex-col gap-1 border-b border-border py-2 last:border-b-0 sm:flex-row sm:gap-4"
      data-testid="history-field"
      data-field={field.field}
    >
      <dt className="w-48 shrink-0 text-sm text-muted-foreground">{field.label}</dt>
      <dd className="flex flex-wrap items-baseline gap-2 text-sm text-foreground">
        {field.previous === null ? null : (
          <>
            <span className="line-through decoration-muted-foreground">
              <Value value={field.previous} empty="Nothing" />
            </span>
            <span aria-hidden className="text-muted-foreground">
              →
            </span>
            <span className="sr-only">changed to</span>
          </>
        )}
        <span className="font-medium">
          <Value value={field.next} empty="Cleared" />
        </span>
      </dd>
    </div>
  );
}

/**
 * What an entry says it changed, or an honest sentence when it says nothing.
 *
 * An empty `fields` is three different facts and one rendering, because the
 * reader can act on none of them differently: the event moved no field (§46
 * records that an actor invoked a mutation either way), or every field it
 * moved is one this reader may not see (§73), or this build has no words for
 * the keys it recorded. Naming which would, in the second case, be telling a
 * reader exactly what they are not entitled to know.
 */
function Changes({ changes }: { changes: RenderedAuditDiff }) {
  if (changes.fields.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No field values were recorded for this change.
      </p>
    );
  }

  return (
    <dl className="mt-1">
      {changes.fields.map((field) => (
        <FieldChange key={field.field} field={field} />
      ))}
    </dl>
  );
}

/**
 * One mutation: what was done, by whom in what capacity, when, and what moved.
 *
 * The instant is rendered by the browser's own locale through
 * `toLocaleString`, as `/reports` renders an audit entry's, with the ISO value
 * on `dateTime` so the exact instant survives for anybody reading the markup.
 */
function HistoryEntry({ entry }: { entry: AuditEntryPayload }) {
  return (
    <li className="flex flex-col gap-2 py-4" data-testid="history-entry">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <Badge variant="secondary" title={auditActionSummary(entry.action) ?? undefined}>
          {auditActionLabel(entry.action)}
        </Badge>
        <time className="text-sm text-muted-foreground" dateTime={entry.createdAt}>
          {new Date(entry.createdAt).toLocaleString()}
        </time>
      </div>
      <ActorLine entry={entry} />
      <Changes changes={entry.changes} />
    </li>
  );
}

/**
 * The window over the history, moved by link (§82, CODING_STANDARDS 4.7, 6.5).
 *
 * `next/link` and `Button asChild`, as §44's queue pagination is: these are
 * navigations within the app and want the client router. The window is the
 * *answer's* and not the address's — §82's ceiling is re-applied in the
 * repository, so the two can differ and it is the served page that has to be
 * described.
 */
function HistoryPagination({
  history,
  href,
  query,
}: {
  history: ResidentHistoryPayload;
  /** The record's own path, which the window is appended to. A parameter
   * rather than a relative `?historyOffset=…`, which would resolve against
   * whatever page happened to render this and be right by accident. */
  href: string;
  /** The address's other parameters, carried through — see `historyParams`. */
  query: HistoryAddress;
}) {
  const first = history.offset + 1;
  const last = history.offset + history.entries.length;
  const hasPrevious = history.offset > 0;
  const hasNext = last < history.total;

  if (!hasPrevious && !hasNext) {
    return null;
  }

  return (
    <nav
      aria-label="Change history pages"
      className="flex flex-wrap items-center justify-between gap-4 pt-2"
    >
      <p className="text-sm text-muted-foreground" role="status">
        {history.entries.length === 0
          ? `Nothing on this page, of ${history.total} recorded`
          : `Showing ${first}–${last} of ${history.total} change${history.total === 1 ? "" : "s"}`}
      </p>
      <div className="flex gap-2">
        {hasPrevious ? (
          <Button asChild variant="outline" size="sm">
            {/* Clamped at zero: the route would fall back to the first page
                anyway, but a link whose address does not mean what it says is a
                link that lies about where it goes. */}
            <Link
              href={`${href}${historyParams(query, Math.max(history.offset - history.limit, 0))}`}
            >
              Newer changes
            </Link>
          </Button>
        ) : null}
        {hasNext ? (
          <Button asChild variant="outline" size="sm">
            <Link href={`${href}${historyParams(query, last)}`}>Older changes</Link>
          </Button>
        ) : null}
      </div>
    </nav>
  );
}

/**
 * The query parameter the window travels in, and the one place it is spelled.
 *
 * Named for the section rather than `offset`, because the resident's page is
 * not a list and a bare `offset` there would read as if it paged the record.
 */
export const HISTORY_OFFSET_PARAM = "historyOffset";

/** The record's address, as Next hands its `searchParams` over. */
export type HistoryAddress = Record<string, string | string[] | undefined>;

/**
 * One of the section's links: the address it was reached at, with the window
 * moved.
 *
 * **The rest of the address is carried through rather than dropped**, which is
 * what makes this a link within the page instead of a link to a fresh one. The
 * record's page happens to carry no other parameter today; the first one added
 * to it would otherwise be silently discarded by paging the history, and that
 * is a bug nobody would look for here.
 *
 * The offset is omitted at zero, as §56's roster omits it: the first page's
 * address is the bare record, so a link back to the top of the history and the
 * link in a navigation are the same URL.
 */
function historyParams(query: HistoryAddress, offset: number): string {
  const params = new URLSearchParams();

  for (const [name, value] of Object.entries(query)) {
    if (name === HISTORY_OFFSET_PARAM || value === undefined) continue;

    // A repeated parameter is repeated, not collapsed: this is carrying
    // somebody else's address, and it is not this file's business which of
    // them the other reader meant.
    for (const one of Array.isArray(value) ? value : [value]) {
      params.append(name, one);
    }
  }

  if (offset > 0) {
    params.set(HISTORY_OFFSET_PARAM, String(offset));
  }

  const search = params.toString();

  return search === "" ? "" : `?${search}`;
}

export function ResidentHistory({
  history,
  href,
  query,
}: {
  history: ResidentHistoryPayload;
  /** The record's own path — `/residents/<id>`, with no query string. */
  href: string;
  /**
   * The parameters that were on the address, so the section's own links keep
   * them. Defaulted to nothing for the caller that has none, which is not a
   * shortcut the page takes: `page.tsx` passes what it parsed.
   */
  query?: HistoryAddress;
}) {
  return (
    <Card data-testid="resident-history">
      <CardHeader>
        <CardTitle className="text-base">Change history</CardTitle>
        <CardDescription>
          Every change recorded for this record, newest first.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {history.total === 0 ? (
          <p className="text-sm text-muted-foreground">
            {/*
              A record always has its registration, so an empty history is a
              record whose entries are all outside this reader's scope — or, for
              a municipality that predates §46's writers, one registered before
              anything was recorded. Neither is worth spelling out to a clerk;
              what matters is that the blank is the system's answer rather than
              a failure to render.
            */}
            Nothing has been recorded for this record.
          </p>
        ) : (
          <>
            <ul className="divide-y">
              {history.entries.map((entry) => (
                <HistoryEntry key={entry.id} entry={entry} />
              ))}
            </ul>
            <HistoryPagination history={history} href={href} query={query ?? {}} />
          </>
        )}
      </CardContent>
    </Card>
  );
}
