import type { ReactNode } from "react";

import type { BrandChrome } from "@/modules/branding/chrome";

/**
 * The band at the top of every page: whose system this is (PRD §18, stories 1,
 * 2, 5).
 *
 * A server component with no state and no lookup of its own — it takes the
 * decided identity as a prop, so the same markup serves a tenant, the platform
 * hostname and the sign-in page, and the one place that resolves a tenant is
 * still the layout (§64.1, §65).
 *
 * Nothing here is a heading. The header is site chrome repeated on every page,
 * and an `<h1>` in it would compete with the page's own for the one thing that
 * names the page to a screen reader.
 */
export function BrandHeader({
  chrome,
  action,
}: {
  chrome: BrandChrome;
  action?: ReactNode;
}) {
  return (
    <header className="border-b border-border bg-background">
      <div className="mx-auto flex w-full max-w-5xl items-center justify-between gap-4 px-6 py-4">
        <div className="flex min-w-0 items-center gap-4">
          {chrome.logoUrl === null ? null : (
            /*
             * Plain `<img>`, not `next/image`: the source is a tenant's uploaded
             * seal (#41), so its dimensions are unknown here and its host is
             * whatever blob storage the deployment uses — both of which
             * `next/image` needs declared up front.
             *
             * `alt=""`, because the name it would announce is the text beside
             * it: the seal is decorative in the presence of the name, and a
             * screen reader reading the municipality twice is worse than not
             * reading the image at all.
             */
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={chrome.logoUrl}
              alt=""
              className="h-10 w-auto max-w-40 shrink-0 object-contain"
            />
          )}
          <div className="min-w-0">
            <p className="truncate text-base font-semibold text-foreground">
              {chrome.applicationName}
            </p>
            {chrome.headerText === null ? null : (
              <p className="truncate text-sm text-muted-foreground">{chrome.headerText}</p>
            )}
          </div>
        </div>
        {action ?? null}
      </div>
    </header>
  );
}
