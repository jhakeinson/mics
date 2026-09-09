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
 * Asserted over the directories rather than over a list of allowed callers, so
 * a route or a page added in a later phase is covered the day it lands
 * (CODING_STANDARDS 8.5). A phase that genuinely needs a reconciliation button
 * changes this file in the same commit, having decided what permission gates it.
 */

const RECONCILIATION_MODULES = [
  "@/modules/users/reconciliation",
  "@/modules/users/reconciliation-plan",
  "@/modules/users/clerk-memberships",
  "./reconciliation",
  "./reconciliation-plan",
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

const appFiles = sourceFiles(join(process.cwd(), "src/app")).map((file) => ({
  path: relative(process.cwd(), file),
  source: readFileSync(file, "utf8"),
}));

const usersModule = readFileSync(join(process.cwd(), "src/modules/users/index.ts"), "utf8");

describe("the mirror reconciliation", () => {
  it.each(RECONCILIATION_MODULES)("is not imported by anything under src/app (%s)", (specifier) => {
    const importers = appFiles
      .filter(({ source }) => source.includes(`"${specifier}"`))
      .map(({ path }) => path);

    expect(importers).toEqual([]);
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
