import Link from "next/link";
import type { ReactNode } from "react";

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * What a §48 widget looks like, in every one of its three states (PRD §48,
 * §77, §85; ticket 116).
 *
 * A file of its own, with no `"use client"` and no server-only import, because
 * both halves of the widget seam render from it: the server composition
 * (`./widget.tsx`) and the client error boundary that replaces a failed
 * widget's contents (`./widget-boundary.tsx`).
 *
 * **The card is rendered once, outside everything that can change.** The
 * heading and the sentence under it are the slot's, not the figure's, so a
 * widget that is loading, one that has resolved and one that threw occupy the
 * same card with the same heading in the same grid cell — the page does not
 * reflow as each settles, and there is no second copy of a title for the three
 * states to disagree about.
 *
 * It holds no data access of any kind. A widget's *figure* is the endpoint's,
 * and this is only where it is put.
 */

export type WidgetFrameProps = {
  /** The figure's name, as a person reads it. */
  readonly title: string;
  /** What the figure counts, in one line. */
  readonly description: string;
  readonly children: ReactNode;
};

/** The card every state of a widget sits in. */
export function WidgetFrame({ title, description, children }: WidgetFrameProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

/**
 * The figure itself, and the address it opens.
 *
 * A link and not a click handler: the list it opens *is* its address (§50.1,
 * CODING_STANDARDS 6.5), so the figure can be middle-clicked, copied and
 * shared, and the whole of "clicking it lands on those records" is one `href`
 * a pure module computed (`./metric-links.ts`).
 *
 * The number is formatted for the reader's locale by `Intl` rather than written
 * out bare: §48's own example reads `125,430`, and the grouping is a
 * presentation decision that belongs here and not in the payload.
 */
export function WidgetFigure({
  value,
  href,
  label,
}: {
  readonly value: number;
  readonly href: string;
  /** What the number means, for a reader who arrives at the link. */
  readonly label: string;
}) {
  return (
    <Link
      href={href}
      className="group flex flex-col gap-1 rounded-sm focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
    >
      <span className="text-4xl font-semibold tabular-nums tracking-tight group-hover:underline">
        {new Intl.NumberFormat().format(value)}
      </span>
      <span className="text-sm text-muted-foreground">{label}</span>
    </Link>
  );
}

/**
 * A widget whose aggregate is a *breakdown*: several figures that partition one
 * number, each linked at the records it counts (PRD §48; ticket 117).
 *
 * A list and not a second grid, because the rows belong together: §48's age
 * groups are one row set cut three ways and they sum to the total residents
 * card beside them, so they read down one card rather than as three cards that
 * happen to be adjacent.
 *
 * The rows are the caller's, in the caller's order. This knows nothing about
 * what is being broken down — §48's other distributions land in the same
 * component — which is the same rule `WidgetFrame` follows: the shape is here
 * and the figure is the endpoint's.
 */
export function WidgetBreakdown({ children }: { readonly children: ReactNode }) {
  return <ul className="flex flex-col gap-3">{children}</ul>;
}

/**
 * One row of a breakdown: what it counts, how many, and the list it opens.
 *
 * A link over the whole row, for `WidgetFigure`'s reason: the records are an
 * address (§50.1, CODING_STANDARDS 6.5), so a row can be middle-clicked, copied
 * and shared. The label and the number are inside one link on purpose — the
 * accessible name is then "Senior citizens 1,234", which is what a person
 * clicking it is looking for, rather than a bare number whose meaning is in a
 * sibling element.
 *
 * Smaller than `WidgetFigure` and deliberately so: a card holding three of
 * these is a breakdown of a figure, and typographic weight equal to the headline
 * number would make the dashboard read as eleven headline figures.
 */
export function WidgetBreakdownFigure({
  value,
  href,
  label,
}: {
  readonly value: number;
  readonly href: string;
  /** What this share of the total is, as a population — "Senior citizens". */
  readonly label: string;
}) {
  return (
    <li>
      <Link
        href={href}
        className="group flex items-baseline justify-between gap-4 rounded-sm focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <span className="text-sm text-muted-foreground group-hover:underline">
          {label}
        </span>
        <span className="text-2xl font-semibold tabular-nums tracking-tight">
          {new Intl.NumberFormat().format(value)}
        </span>
      </Link>
    </li>
  );
}

/**
 * What the card holds while the figure is still being counted — the suspense
 * fallback, shaped like the number it will be replaced by so the card does not
 * change height when it arrives.
 */
export function WidgetSkeleton() {
  return (
    <div className="flex flex-col gap-2">
      <Skeleton className="h-10 w-28" />
      <Skeleton className="h-4 w-40" />
    </div>
  );
}

/**
 * The same fallback for a card that will hold a breakdown — one skeleton row per
 * figure, so the card is the height it will be once the counts arrive.
 *
 * The count of rows is the caller's, because only the caller knows how many
 * figures its aggregate has. §48's age groups are three.
 */
export function WidgetBreakdownSkeleton({ rows }: { readonly rows: number }) {
  return (
    <div className="flex flex-col gap-3">
      {Array.from({ length: rows }, (_unused, row) => (
        <div key={row} className="flex items-baseline justify-between gap-4">
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-7 w-16" />
        </div>
      ))}
    </div>
  );
}
