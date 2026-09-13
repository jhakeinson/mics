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
  /**
   * The grid span this card takes, when it takes one other than the default.
   *
   * The span is the *page's* decision and arrives as a prop: a distribution is
   * a row per entry rather than a number and needs the width, but a widget that
   * chose its own span would be one that knew what it was rendered beside
   * (`./widget.tsx`, ticket 118).
   */
  readonly className?: string;
  readonly children: ReactNode;
};

/** The card every state of a widget sits in. */
export function WidgetFrame({
  title,
  description,
  className,
  children,
}: WidgetFrameProps) {
  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}

/**
 * What every figure on §48 is: a number, what it means, and the address that
 * lists the records it counted.
 *
 * One type for both shapes below rather than three loose props declared twice.
 * The difference between a headline figure and a row of a breakdown is
 * typographic, and a props list that said so twice would be where the two start
 * to disagree about what a figure is (ticket 117).
 */
export type WidgetFigureProps = {
  readonly value: number;
  /**
   * §50's list, showing exactly the records this number counted — when the
   * reader may open them.
   *
   * **Optional, because not every figure counts rows its reader may open.**
   * §48's coverage figure counts *barangays*, and the roster that would list
   * them is behind `org:barangay:read`, which §21.3 gives to neither municipal
   * nor barangay employees — both of whom hold the `org:report:read` this
   * dashboard requires (`src/lib/authorization/role-matrix.ts`). A figure
   * linked at a page its own reader is refused is worse than one linked
   * nowhere, so the number renders as text and the card stays honest
   * (ticket 118).
   */
  readonly href?: string;
  /** What the number means, for a reader deciding whether to follow it. */
  readonly label: string;
};

/**
 * The link every figure is wrapped in.
 *
 * A link and not a click handler: the list it opens *is* its address (§50.1,
 * CODING_STANDARDS 6.5), so a figure can be middle-clicked, copied and shared,
 * and the whole of "clicking it lands on those records" is one `href` a pure
 * module computed (`./metric-links.ts`).
 *
 * The focus ring is written once here for the reason the card is written once
 * in `WidgetFrame`: two copies of it are two keyboard affordances that drift,
 * and only one of them gets fixed.
 */
function FigureLink({
  href,
  layout,
  children,
}: {
  readonly href: string;
  /** How this figure arranges its number and its label. */
  readonly layout: string;
  readonly children: ReactNode;
}) {
  return (
    <Link
      href={href}
      className={`group rounded-sm focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none ${layout}`}
    >
      {children}
    </Link>
  );
}

/**
 * A figure as a reader's locale writes it.
 *
 * `Intl` rather than the number bare: §48's own example reads `125,430`, and
 * the grouping is a presentation decision that belongs here and not in the
 * payload.
 */
function formatted(value: number): string {
  return new Intl.NumberFormat().format(value);
}

/**
 * A widget whose whole aggregate is one number: the figure, and what it opens.
 *
 * Without an `href` the same number renders as text in the same place, so a
 * figure that leads nowhere is not a link that leads nowhere (ticket 118).
 */
export function WidgetFigure({ value, href, label }: WidgetFigureProps) {
  const figure = (
    <>
      <span className="text-4xl font-semibold tabular-nums tracking-tight group-hover:underline">
        {formatted(value)}
      </span>
      <span className="text-sm text-muted-foreground">{label}</span>
    </>
  );

  if (href === undefined) {
    return <div className="flex flex-col gap-1">{figure}</div>;
  }

  return (
    <FigureLink href={href} layout="flex flex-col gap-1">
      {figure}
    </FigureLink>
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
}: WidgetFigureProps & { readonly href: string }) {
  return (
    <li>
      <FigureLink href={href} layout="flex items-baseline justify-between gap-4">
        <span className="text-sm text-muted-foreground group-hover:underline">
          {label}
        </span>
        <span className="text-2xl font-semibold tabular-nums tracking-tight">
          {formatted(value)}
        </span>
      </FigureLink>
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
