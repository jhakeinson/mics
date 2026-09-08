import { existsSync, readdirSync, statSync } from "node:fs";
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
// `src/app/error.tsx` covers everything under the single root layout today.
// This fails the day a segment is added outside that tree — a second root
// layout under `src/app/(group)/`, or a page added after the root boundary is
// moved down — which is the arrangement that silently reinstates the
// framework's error page.
describe("every route is under an error boundary", () => {
  it("found the routes to check", () => {
    expect(routes.length).toBeGreaterThan(0);
  });

  it.each(routes)("%s", (directory) => {
    expect(nearestBoundary(directory), `no error.tsx above ${relative(appDirectory, directory)}`)
      .toBeDefined();
  });
});
