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
