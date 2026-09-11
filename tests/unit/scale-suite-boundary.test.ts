import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { loadWorkflow } from "../helpers/workflow";

/**
 * **The scale proof runs deliberately, and this is what keeps it that way**
 * (#80, PRD §82).
 *
 * `tests/scale/` seeds fifteen thousand residents and vacuums after them
 * before it measures anything. That is seconds of work and a warm local
 * database, and neither belongs in the pull-request gate: the gate's Postgres
 * is a service container brought up for the job, and a timing taken on a
 * shared CI runner is not a measurement anybody should act on. So the suite
 * has its own Vitest configuration and its own script, and the default
 * configuration does not know it exists.
 *
 * That is an easy thing to undo by accident — a third project added to
 * `vitest.config.mts`, an `include` widened to `tests/**`, a `pnpm test:scale`
 * added to a workflow for tidiness — and nothing else in the repository would
 * notice, because the result is a *slower green gate* rather than a failure.
 * These assertions are the notice. `docs/runbooks/scale-proof.md` is how the
 * suite is meant to be run.
 */

const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
  scripts: Record<string, string>;
};

const defaultConfig = readFileSync("vitest.config.mts", "utf8");

/** Every `include` glob the default configuration declares. */
const defaultIncludes = [
  ...defaultConfig.matchAll(/include:\s*\[([^\]]*)\]/g),
].flatMap((match) =>
  [...match[1]!.matchAll(/["']([^"']+)["']/g)].map((quoted) => quoted[1]!),
);

describe("the default Vitest configuration", () => {
  it("declares the two projects the gate runs and no more", () => {
    // Read off the `name:` of each project rather than counted, so a failure
    // says which project appeared.
    const names = [...defaultConfig.matchAll(/name:\s*"([^"]+)"/g)].map(
      (match) => match[1]!,
    );

    expect(names).toEqual(["unit", "integration"]);
  });

  /**
   * Pinned rather than pattern-matched, because the interesting failure is a
   * glob nobody thought of.
   *
   * An assertion that each `include` merely does not *begin* `tests/scale`
   * would pass a widening to a `tests` glob or a repository-wide one, which is
   * exactly how the scale suite would end up in the gate — silently, as a
   * slower green run. Naming the two globs the gate is allowed to have means any change to
   * either fails here and has to be argued for.
   */
  it("declares only the two globs the gate is allowed to run", () => {
    expect(defaultIncludes).toEqual([
      "tests/unit/**/*.test.{ts,tsx}",
      "tests/integration/**/*.test.ts",
    ]);
  });
});

describe("the scale suite's own entry point", () => {
  it("is a script of its own, against its own configuration", () => {
    expect(packageJson.scripts["test:scale"]).toBe(
      "vitest run --config vitest.scale.config.mts",
    );
  });

  it("is not reached by the scripts the gate runs", () => {
    for (const script of ["test", "test:run", "test:unit", "test:integration"]) {
      expect(
        packageJson.scripts[script],
        `${script} must not run the scale suite`,
      ).not.toContain("scale");
    }
  });

  it("is documented next to the runbooks", () => {
    const runbook = readFileSync("docs/runbooks/scale-proof.md", "utf8");

    expect(runbook).toContain("pnpm test:scale");
  });
});

describe("continuous integration", () => {
  it.each([".github/workflows/ci.yml", ".github/workflows/e2e.yml"])(
    "%s never runs it",
    (path) => {
      const { runCommands } = loadWorkflow(path);

      for (const command of runCommands) {
        expect(command, `${path} must not run the scale suite`).not.toMatch(
          /\bpnpm\s+test:scale\b/,
        );
      }
    },
  );
});
