import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const appDirectory = fileURLToPath(new URL("../../src/app", import.meta.url));

function pageDirectories(directory: string): string[] {
  const entries = readdirSync(directory);
  const nested = entries
    .filter((entry) => statSync(`${directory}/${entry}`).isDirectory())
    .flatMap((entry) => pageDirectories(`${directory}/${entry}`));

  return entries.includes("page.tsx") ? [directory, ...nested] : nested;
}

/**
 * The nearest `error.tsx` at or above a segment — the boundary Next hands a
 * throw from that segment to.
 */
function nearestBoundary(directory: string): string | undefined {
  for (let current = directory; current.startsWith(appDirectory); current = dirname(current)) {
    if (existsSync(`${current}/error.tsx`)) {
      return `${current}/error.tsx`;
    }
  }

  return undefined;
}

const routes = pageDirectories(appDirectory);

// AC: a route that throws must reach our failure state rather than Next's
// error page, and what decides that is whether an `error.tsx` sits above it.
// `src/app/error.tsx` covers every segment; this fails the day a route group
// with its own root layout is added without one.
describe("every route is under an error boundary", () => {
  it("found the routes to check", () => {
    expect(routes.length).toBeGreaterThan(0);
  });

  it.each(routes)("%s", (directory) => {
    expect(nearestBoundary(directory), `no error.tsx above ${relative(appDirectory, directory)}`)
      .toBeDefined();
  });

  // A replaced root layout takes the document with it, so `global-error.tsx`
  // has to render its own (Next 16 requires the tags).
  it("has a global boundary that renders its own document", () => {
    const source = readFileSync(`${appDirectory}/global-error.tsx`, "utf8");

    expect(source).toContain("<html");
    expect(source).toContain("<body");
  });
});
