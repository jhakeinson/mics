import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import RenderFailure from "@/app/error";
import GlobalFailure from "@/app/global-error";
import NotFound from "@/app/not-found";
import { ERROR_MESSAGES } from "@/lib/errors/codes";
import { UNKNOWN_CORRELATION_ID } from "@/lib/logging/correlation";
import { CorrelationIdProvider } from "@/lib/logging/correlation-context";

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

const appDirectory = fileURLToPath(new URL("../../src/app", import.meta.url));

/** Rendered text, with the entities React escapes on the way out undone. */
function visibleText(markup: string): string {
  return markup
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

function renderErrorBoundary(correlationId?: string): string {
  const boundary = <RenderFailure retry={() => {}} />;

  return renderToStaticMarkup(
    correlationId === undefined ? (
      boundary
    ) : (
      <CorrelationIdProvider id={correlationId}>{boundary}</CorrelationIdProvider>
    ),
  );
}

describe("the error boundary", () => {
  it("says what happened, what to try and who to contact (PRD §85)", () => {
    expect(visibleText(renderErrorBoundary())).toContain(ERROR_MESSAGES.INTERNAL_ERROR);
  });

  it("offers a retry", () => {
    expect(renderErrorBoundary()).toMatch(/<button[^>]*>Try again<\/button>/);
  });

  it("quotes the correlation id the failure was logged under", () => {
    expect(renderErrorBoundary(CORRELATION_ID)).toContain(CORRELATION_ID);
  });

  it("shows no reference at all rather than the sentinel id", () => {
    const markup = renderErrorBoundary();

    expect(markup).not.toContain(UNKNOWN_CORRELATION_ID);
    expect(markup).not.toContain("Reference");
  });

  // CODING_STANDARDS 7.1: the digest and the stack are the log's, not the
  // page's. The boundary takes no `error` prop, so there is nothing to leak —
  // this is the assertion that keeps it that way.
  it("accepts nothing it could leak", () => {
    const props = { error: Object.assign(new Error("relation does not exist"), {
      digest: "2748172096",
      stack: "at DiagnosticsPage (src/app/diagnostics/page.tsx:41:11)",
    }), retry: () => {} };

    const markup = renderToStaticMarkup(<RenderFailure {...props} />);

    expect(markup).not.toContain("2748172096");
    expect(markup).not.toContain("relation does not exist");
    expect(markup).not.toContain("src/app/diagnostics");
  });
});

describe("the not-found page", () => {
  it("reads as the same refusal the API gives, so neither confirms a record", () => {
    expect(visibleText(renderToStaticMarkup(<NotFound />))).toContain(ERROR_MESSAGES.NOT_FOUND);
  });

  it("offers a way back", () => {
    expect(renderToStaticMarkup(<NotFound />)).toContain('href="/"');
  });

  // CODING_STANDARDS 7.2: echoing the path is how a 404 page ends up
  // confirming what exists. Next gives it no props, so the only way it could
  // learn the URL is by importing something that reads the request — and it
  // imports none of them.
  it("imports nothing that could tell it what was asked for", () => {
    const source = readFileSync(`${appDirectory}/not-found.tsx`, "utf8");

    expect(source).not.toMatch(/from "next\/headers"|usePathname|useSearchParams/);
  });
});

describe("the global boundary", () => {
  // A replaced root layout takes the document with it, so this one renders its
  // own (Next 16 requires the tags) and still carries §85's sentence.
  it("renders its own document around the same failure state", () => {
    const markup = renderToStaticMarkup(<GlobalFailure retry={() => {}} />);

    expect(markup).toContain("<html");
    expect(markup).toContain("<body");
    expect(visibleText(markup)).toContain(ERROR_MESSAGES.INTERNAL_ERROR);
  });
});
