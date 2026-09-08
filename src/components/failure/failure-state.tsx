import { type ReactNode } from "react";

import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

export type FailureStateProps = {
  /** What failed, in the user's terms. One sentence (PRD §85). */
  title: string;
  /** What to do about it, and who to contact if it keeps happening (§85). */
  message: string;
  /**
   * The correlation id of the request that failed, when there is one to quote.
   * Omitted rather than shown as a placeholder: a reference a support desk
   * cannot look up is worse than none.
   */
  reference?: string;
  /** The way out — a retry, a link home. */
  children?: ReactNode;
};

/**
 * The one layout every failure state uses, so a 404 and a crashed render read
 * as the same application.
 *
 * Colour, radius and spacing come from `Card` and whatever the caller puts in
 * `children`, which resolve through the design tokens (CODING_STANDARDS 6.2).
 * Overriding a token re-themes this, which is how a municipality's branding
 * reaches it once §64.1 lands — nothing here names a colour.
 */
export function FailureState({ title, message, reference, children }: FailureStateProps) {
  return (
    <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-6 py-24">
      <Card>
        <CardHeader>
          <CardTitle className="text-balance">{title}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <p className="text-sm text-pretty text-muted-foreground">{message}</p>
          {reference === undefined ? null : (
            <p className="text-xs text-muted-foreground">
              Reference{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-muted-foreground">
                {reference}
              </code>
            </p>
          )}
        </CardContent>
        {children === undefined ? null : (
          <CardFooter className="flex flex-wrap gap-2">{children}</CardFooter>
        )}
      </Card>
    </main>
  );
}
