import { readFileSync, readdirSync, statSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Ticket #139's first criterion, asserted over the tree: "the provider API is
 * one injected boundary — mocked in tests, real in production" (PRD §8.3, §12,
 * §87).
 *
 * The sibling of `tests/unit/domain-dns-boundary.test.ts`, which that file's
 * own docblock anticipated, and for a reason that is if anything sharper here.
 * A DNS lookup answers a question; a provider call is the step that makes a
 * hostname **start serving a municipality's data**. A second caller written
 * somewhere else would compile perfectly, and the symptom would be an
 * activation path a test cannot drive — or, in a worktree that happened to hold
 * a token, a real Vercel project quietly acquiring a domain.
 *
 * Three separate things are pinned, because they fail in three different ways:
 *
 * 1. Only `vercel.ts` talks to Vercel.
 * 2. The module that *decides* what an answer means cannot obtain one.
 * 3. The real registrar is reached only through `selectDomainRegistrar`, which
 *    is where criterion 2's production refusal lives — so it cannot be
 *    sidestepped by naming the implementation.
 *
 * **#141 added a second operation and the same three things are pinned for it.**
 * `DomainReleaser` asks the host to *let a hostname go*, and it is reached from
 * `modules/domains/removal.ts` through `selectDomainReleaser`. A releaser is
 * the gentler of the two — it takes a hostname out of service rather than
 * putting one in front of a tenant's data — but the boundary matters for the
 * reason `modules/domains/index.ts` gives: a second caller able to build the
 * real one could detach a domain from a live Vercel project from a test.
 *
 * Tests are deliberately not scanned: driving the boundary with an answer no
 * host would give is how the integration suite proves the seam holds.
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

/** The implementation, the boundary it satisfies, and the decisions it feeds. */
const IMPLEMENTATION = "modules/domains/vercel.ts";
const BOUNDARY = "modules/domains/provider.ts";
const DECISION = "modules/domains/activation.ts";
/** #141's decision, which asks the host to release rather than to serve. */
const REMOVAL = "modules/domains/removal.ts";
/** The one place that chooses a provider, and the route that asks it to. */
const SELECTION = "app/api/domains/provider.ts";

describe("every hosting-provider call goes through the one boundary", () => {
  it("has source files to check, so a broken scan cannot pass silently", () => {
    expect(files.length).toBeGreaterThan(0);
    expect(files.map(([name]) => name)).toContain(IMPLEMENTATION);
  });

  it("names the provider's API host in the implementation and nowhere else", () => {
    expect(named((source) => /api\.vercel\.com/.test(source))).toEqual([IMPLEMENTATION]);
  });

  /**
   * The origin constant is the obvious road and not the only one: a relative
   * path against a base URL, or a second client library, would miss the
   * assertion above. This looks for the *act* — a `fetch` at a Vercel project
   * or domain endpoint — which is the form a second caller would take however
   * it built its URL.
   */
  it("performs the project-domain calls in the implementation and nowhere else", () => {
    expect(
      named((source) => /\/v\d+\/(projects|domains)\//.test(source)),
    ).toEqual([IMPLEMENTATION]);
  });

  /**
   * The other half, and the one that stays true as the phase grows: the module
   * that decides what an answer *means* must not be able to fetch one. #140
   * adds a scheduled caller of this same path and could reach for the
   * implementation instead of taking the argument; this is what says no.
   */
  it("leaves the activation decision unable to reach a provider", () => {
    const decision = sourceOf(DECISION);

    // A type-only import, which erases: the decision knows the *shape* of an
    // answer and has no way to obtain one.
    expect(decision).toMatch(
      /import type \{[\s\S]*?DomainRegistrar[\s\S]*?\} from "\.\/provider"/,
    );
    expect(decision).not.toMatch(/^import \{[^}]*\} from "\.\/provider"/m);
    expect(decision).not.toMatch(/\bvercelDomainRegistrar\s*\(/);
  });

  /**
   * Criterion 2's refusal is only loud if it cannot be walked around.
   * `selectDomainRegistrar` is the one function that weighs the credentials
   * against the environment, so the real registrar must be unreachable except
   * through it — and it is deliberately absent from the module's barrel for
   * that reason.
   */
  it("calls the real registrar only from inside the boundary module", () => {
    // Call sites rather than mentions: a docblock naming the implementation is
    // how a reader finds it, and the thing being pinned is who can *build* one.
    expect(named((source) => /\bvercelDomainRegistrar\s*\(/.test(source))).toEqual([
      BOUNDARY,
      IMPLEMENTATION,
    ]);
  });

  /**
   * #141's half of the second pin: the module that decides what a *release*
   * means cannot perform one either. Its import of the boundary is type-only
   * and erases, exactly as the activation decision's is.
   */
  it("leaves the removal decision unable to reach a provider", () => {
    const decision = sourceOf(REMOVAL);

    expect(decision).toMatch(
      /import type \{[\s\S]*?DomainReleaser[\s\S]*?\} from "\.\/provider"/,
    );
    expect(decision).not.toMatch(/^import \{[^}]*\} from "\.\/provider"/m);
    expect(decision).not.toMatch(/\bvercelDomainReleaser\s*\(/);
  });

  /**
   * And #141's half of the third: the real releaser is reached only through
   * `selectDomainReleaser`, and is deliberately absent from the module's barrel
   * for the same reason the registrar is.
   */
  it("calls the real releaser only from inside the boundary module", () => {
    expect(named((source) => /\bvercelDomainReleaser\s*\(/.test(source))).toEqual([
      BOUNDARY,
      IMPLEMENTATION,
    ]);
  });

  it("chooses the releaser at one route seam", () => {
    // Beside `domainRegistrar`, in the file that already reads the credentials:
    // two files resolving them would be a deployment that registers domains
    // with one project and detaches them from another.
    expect(named((source) => /\bselectDomainReleaser\s*\(/.test(source))).toEqual([
      SELECTION,
      BOUNDARY,
    ]);
  });

  /**
   * And the environment is read in one place. `selectDomainRegistrar` is pure —
   * it takes `isProduction` and three optionals — so a second caller that built
   * that argument itself could decide this deployment was not production and
   * quietly select the no-op, which is criterion 2 defeated in one line.
   */
  it("weighs the credentials against the environment at one route seam", () => {
    // One caller, and it is a route (ADR-0002). The definition matches this
    // pattern too, which is why the boundary itself is in the list.
    expect(named((source) => /\bselectDomainRegistrar\s*\(/.test(source))).toEqual([
      SELECTION,
      BOUNDARY,
    ]);
    // And one reader of the credential, beside the schema that declares it:
    // anything else reading `VERCEL_API_TOKEN` would be a second opinion about
    // whether this deployment has a provider.
    expect(named((source) => /\benv\.VERCEL_API_TOKEN\b/.test(source))).toEqual([
      SELECTION,
    ]);
  });
});
