import type { BrandChrome } from "@/modules/branding/chrome";

/**
 * The notices an administrator controls, at the bottom of every page (PRD §17,
 * story 5).
 *
 * Nothing when there is nothing to say. A municipality that has set no footer
 * text has not asked for a strip of empty chrome under every page, and the
 * platform hostname has no administrator to have asked for one.
 */
export function BrandFooter({ chrome }: { chrome: BrandChrome }) {
  if (chrome.footerText === null) {
    return null;
  }

  return (
    <footer className="border-t border-border">
      <div className="mx-auto w-full max-w-5xl px-6 py-4">
        <p className="text-sm text-muted-foreground">{chrome.footerText}</p>
      </div>
    </footer>
  );
}
