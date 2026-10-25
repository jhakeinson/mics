import { readFileSync, readdirSync, statSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Ticket #138's second criterion, asserted over the tree: "the DNS lookup is
 * one injected boundary … and **nothing else in the module performs one**"
 * (PRD §8.3, §12, §87).
 *
 * A type cannot say this. `verifyDomain` takes its lookup as an argument, so
 * nothing *it* does can reach a resolver by accident — but a second lookup
 * written somewhere else would compile perfectly, and the symptom would be a
 * verification path that a test cannot drive and therefore does not cover. The
 * TXT record is the whole proof that a hostname belongs to the municipality
 * claiming it (#12's further notes), so "how many places can answer that
 * question" is a number worth pinning at one (CODING_STANDARDS 8.5).
 *
 * Scanned the way `tests/unit/chart-boundary.test.ts` scans for a chart drawn
 * outside the primitive. Tests are deliberately not scanned: driving the
 * boundary with an answer no resolver would give is how the integration suite
 * proves the seam holds.
 */

const sourceDirectory = fileURLToPath(new URL("../../src", import.meta.url));

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = `${directory}/${entry}`;

    if (statSync(path).isDirectory()) {
      return sourceFiles(path);
    }

    return /\.tsx?$/.test(entry) ? [path] : [];
  });
}

const files = sourceFiles(sourceDirectory)
  .map((path) => [relative(sourceDirectory, path), readFileSync(path, "utf8")] as const)
  .sort(([a], [b]) => a.localeCompare(b));

function named(predicate: (source: string) => boolean): string[] {
  return files.filter(([, source]) => predicate(source)).map(([name]) => name);
}

function sourceOf(name: string): string {
  const found = files.find(([candidate]) => candidate === name);

  if (!found) {
    throw new Error(`${name} is not under src/`);
  }

  return found[1];
}

/** The boundary itself, and the three files allowed to name its implementation. */
const BOUNDARY = "modules/domains/dns.ts";
const MODULE_BARREL = "modules/domains/index.ts";
const VERIFY_ROUTE = "app/api/domains/[id]/verify/route.ts";
/**
 * #140's scheduled sweep, wired at its own route for the same reason the verify
 * route wires it: the layer that decides what talks to the outside world is the
 * route (ADR-0002), and the run takes the lookup as an argument so a test can
 * drive it and assert the backoff by the boundary *not* being called.
 */
const CRON_ROUTE = "app/api/cron/domains/recheck/route.ts";

describe("every DNS lookup in the application goes through the one boundary", () => {
  it("has source files to check, so a broken scan cannot pass silently", () => {
    expect(files.length).toBeGreaterThan(0);
    expect(files.map(([name]) => name)).toContain(BOUNDARY);
  });

  it("imports node's resolver in the boundary and nowhere else", () => {
    expect(named((source) => /from ["']node:dns(?:\/promises)?["']/.test(source))).toEqual([
      BOUNDARY,
    ]);
  });

  /**
   * The import is the obvious road and not the only one: `require("dns")`, a
   * dynamic `import("node:dns")` and a second resolver library would all miss
   * the assertion above. This looks for the *act* instead — anything named like
   * a DNS query — which is the form a second lookup would take however it got
   * its resolver.
   */
  it("performs a TXT query in the boundary and nowhere else", () => {
    expect(
      named((source) => /\bresolveTxt\b|\bnew Resolver\b|\bdns\.promises\b/.test(source)),
    ).toEqual([BOUNDARY]);
  });

  /**
   * The production implementation is *wired* only where a route decides what
   * talks to the outside world (ADR-0002). A module reaching for it directly
   * would be a module-level singleton by another name — and the reason that
   * matters is #138's sixth criterion: the minimum interval is proven by the
   * boundary not being called, which a test can only assert about a boundary it
   * supplied.
   */
  it("names the production lookup only at the routes that inject it", () => {
    // Sorted by path, which is what `files` is ordered by.
    expect(named((source) => /\bresolveTxtRecords\b/.test(source))).toEqual([
      CRON_ROUTE,
      VERIFY_ROUTE,
      BOUNDARY,
      MODULE_BARREL,
    ]);
  });

  /**
   * The other half, and the one that stays true as the phase grows: the module
   * that *decides* what an answer means must not be able to fetch one.
   * #139 adds a provider boundary beside this one and #140 a scheduled caller
   * of both; either could reach for a resolver instead of taking the argument,
   * and this is what says no.
   */
  it("leaves the verification decision unable to reach a resolver", () => {
    const verification = sourceOf("modules/domains/verification.ts");

    // A type-only import, which erases: the decision knows the *shape* of an
    // answer and has no way to obtain one.
    expect(verification).toMatch(/import type \{[\s\S]*?TxtAnswer[\s\S]*?\} from "\.\/dns"/);
    expect(verification).not.toMatch(/^import \{[^}]*\} from "\.\/dns"/m);
  });
});
