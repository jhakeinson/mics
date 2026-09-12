"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import type { AuditEntryPayload } from "@/app/api/audit-logs/payload";
// The narrow contract file and never `@/modules/audit`, which re-exports the
// repository and the database with it (CODING_STANDARDS 6.6).
import { auditActionLabel, auditActionSummary, auditEntityLabel } from "@/modules/audit/contract";

/**
 * The gated surface's one panel, and the client half of §32.
 *
 * Everything it knows arrived as a prop, already evaluated on the server: the
 * events, and `limit` — the number §28's configuration named for this
 * municipality. No flag key, no flag definition, no evaluation: there is
 * nothing here to consult and nothing to ask, which is the point. Whether this
 * component renders at all was decided by `page.tsx` before the response was
 * written, and the endpoint behind the events refuses independently of both
 * (§63, CODING_STANDARDS 1.6).
 *
 * That is what makes §81 uninteresting rather than dangerous. A key set true
 * in local storage has nothing to reach: no code path here reads browser state
 * to decide what exists, and the markup for a capability a municipality does
 * not have was never sent.
 *
 * A client component at all because the collapse is presentation and belongs
 * in the browser — §32's own example of what client-side evaluation is *for*.
 */
export type RecentActivityProps = {
  /** The events, as the audit endpoint published them. */
  entries: readonly AuditEntryPayload[];
  /**
   * How many the capability is configured to show here, so the summary can say
   * what it is a summary of. Already evaluated: the server read §28's
   * configuration and parsed it (`@/modules/reports`).
   */
  limit: number;
};

/**
 * Enough of an event to read at a glance; the trail itself is the detail.
 *
 * The action and the entity type are labelled rather than printed (ticket
 * 104): `municipality.updated` and `user_invitation` are the columns'
 * vocabulary, and this panel is the one live surface a reader meets them on.
 * The phrase goes on the title, where an unfamiliar label can be read in full
 * without the line growing — `auditActionSummary` answers null for an action
 * this build has no words for, and `title` takes `undefined` for "none".
 */
function EntryLine({ entry }: { entry: AuditEntryPayload }) {
  return (
    <li className="flex flex-col gap-1 py-3 text-sm">
      <span className="font-medium" title={auditActionSummary(entry.action) ?? undefined}>
        {auditActionLabel(entry.action)}
      </span>
      <span className="text-muted-foreground">
        {auditEntityLabel(entry.entityType)} · {new Date(entry.createdAt).toLocaleString()}
      </span>
    </li>
  );
}

const COLLAPSED_COUNT = 2;

export function RecentActivity({ entries, limit }: RecentActivityProps) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? entries : entries.slice(0, COLLAPSED_COUNT);
  const collapsible = entries.length > COLLAPSED_COUNT;

  return (
    <Card data-testid="recent-activity">
      <CardHeader>
        <CardTitle>Recent activity</CardTitle>
        <CardDescription>
          The last {limit} changes recorded for this municipality.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {entries.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Nothing has been recorded yet. Changes appear here as your staff make them.
          </p>
        ) : (
          <>
            <ul className="divide-y">
              {shown.map((entry) => (
                <EntryLine key={entry.id} entry={entry} />
              ))}
            </ul>
            {collapsible ? (
              <>
                <Separator />
                <Button
                  variant="ghost"
                  className="self-start"
                  onClick={() => setExpanded((open) => !open)}
                >
                  {expanded ? "Show fewer" : `Show all ${entries.length}`}
                </Button>
              </>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
