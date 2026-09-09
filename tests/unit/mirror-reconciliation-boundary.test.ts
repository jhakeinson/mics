import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * Ticket #62's last acceptance criterion, which no type can express: the mirror
 * reconciliation is an operator's command and not a surface a session can
 * invoke.
 *
 * It is the one thing in the codebase that writes a mirror row without a signed
 * Clerk delivery behind it, and it takes a municipality id that no hostname
 * vouched for. Reachable from a route handler it would be both of
 * CODING_STANDARDS 1.1's failure modes at once — an untrusted tenant, and a
 * writer that bypasses §16.3's only writer. So the pin is on the import graph
 * rather than on a permission check: there is no request-time caller to gate.
 *
 * Asserted over the whole of `src/` rather than over a list of allowed callers,
 * so a route, a page or a shared module added in a later phase is covered the
 * day it lands (CODING_STANDARDS 8.5). `src/app` alone would not be enough: a
 * `src/lib` or `src/modules` file that imported the reconciliation and was then
 * re-exported into a request path would reach a session without any file under
 * `src/app` naming it. A phase that genuinely needs a reconciliation button
 * changes this file in the same commit, having decided what permission gates it.
 */

/**
 * The two modules that must be unreachable, by either specifier form.
 *
 * `reconciliation-plan.ts` is deliberately not among them: it is pure, it holds
 * no database and no SDK, and `src/modules/users/repository.ts` imports a type
 * from it. Reaching it from a request would be inert, so pinning it would be
 * pinning the wrong thing — the hazard is the module that *writes* and the one
 * that reads Clerk with the instance's secret key. Its own importers are
 * checked separately below.
 */
const UNREACHABLE_MODULES = [
  "@/modules/users/reconciliation",
  "@/modules/users/clerk-memberships",
  "./reconciliation",
  "./clerk-memberships",
];

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      return sourceFiles(path);
    }

    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/**
 * The reconciliation's own three files, which import each other and are the
 * only things in `src/` allowed to.
 */
const RECONCILIATION_FILES = [
  "src/modules/users/reconciliation.ts",
  "src/modules/users/reconciliation-plan.ts",
  "src/modules/users/clerk-memberships.ts",
];

const sourceFilesUnderSrc = sourceFiles(join(process.cwd(), "src"))
  .map((file) => ({
    path: relative(process.cwd(), file),
    source: readFileSync(file, "utf8"),
  }))
  .filter(({ path }) => !RECONCILIATION_FILES.includes(path));

const usersModule = readFileSync(join(process.cwd(), "src/modules/users/index.ts"), "utf8");

describe("the mirror reconciliation", () => {
  it("finds the files to check, so an empty glob cannot pass this file", () => {
    expect(sourceFilesUnderSrc.length).toBeGreaterThan(50);
  });

  it.each(UNREACHABLE_MODULES)("is imported by nothing else in src/ (%s)", (specifier) => {
    const importers = sourceFilesUnderSrc
      .filter(({ source }) => source.includes(`"${specifier}"`))
      .map(({ path }) => path);

    expect(importers).toEqual([]);
  });

  /**
   * The pure plan's own reach, pinned rather than left open: a `src/app` file
   * importing it would be planning a repair inside a request, which is the
   * shape of the thing this file exists to prevent even though the plan itself
   * writes nothing.
   */
  it("has its plan imported only by the repository it types", () => {
    const importers = sourceFilesUnderSrc
      .filter(
        ({ source }) =>
          source.includes('"@/modules/users/reconciliation-plan"') ||
          source.includes('"./reconciliation-plan"'),
      )
      .map(({ path }) => path);

    expect(importers).toEqual(["src/modules/users/repository.ts"]);
  });

  /**
   * The barrel is the other way in. `@/modules/users` is what a route imports
   * for `applyMembershipEvent`, so a re-export here would put the reconciliation
   * one named import away from every caller the check above is protecting
   * (CODING_STANDARDS 6.6's reasoning, applied to reachability rather than to
   * the bundle).
   */
  it("is not re-exported from the users module's barrel", () => {
    expect(usersModule).not.toMatch(/reconcil/i);
    expect(usersModule).not.toMatch(/clerk-memberships/);
  });

  /**
   * The command exists and is the only entry point, which is what makes the
   * absence above a decision rather than dead code.
   */
  it("is reached from the operator's command", () => {
    const script = readFileSync(join(process.cwd(), "scripts/db-reconcile-mirror.mts"), "utf8");

    expect(script).toContain('from "@/modules/users/reconciliation"');
    expect(script).toContain('from "@/modules/users/clerk-memberships"');
  });
});
