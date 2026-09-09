import { describe, expect, it } from "vitest";

import { expectNoSwallowedFailures, loadWorkflow } from "../helpers/workflow";

/**
 * The browser suite's schedule is configuration, so nothing else in the suite
 * notices when it drifts. These assertions pin the properties it exists for:
 * it runs nightly and on the default branch, it never runs on a pull request
 * (that is what keeps pull-request feedback fast), a failure carries its own
 * evidence away as an artifact, and it needs no secret.
 */
const loaded = loadWorkflow(".github/workflows/e2e.yml");
const { source, workflow, jobs, steps, runCommands } = loaded;

/** The gate this suite is deliberately absent from. */
const ci = loadWorkflow(".github/workflows/ci.yml");

describe("triggers", () => {
  it("runs on a schedule", () => {
    expect(workflow.on?.schedule?.length).toBeGreaterThan(0);
    for (const entry of workflow.on?.schedule ?? []) {
      expect(entry.cron, "a schedule entry needs a cron expression").toMatch(
        /^(\S+\s+){4}\S+$/,
      );
    }
  });

  it("runs on the default branch", () => {
    expect(workflow.on?.push?.branches).toContain("main");
  });

  it("never runs on a pull request", () => {
    // The whole point of the split: a pull request waits on ci.yml only.
    expect(workflow.on).not.toHaveProperty("pull_request");
    expect(workflow.on).not.toHaveProperty("pull_request_target");
  });

  it("leaves the pull-request gate free of the browser suite", () => {
    // Asserted against ci.yml's commands, not its text: a comment there
    // mentioning Playwright is not the same as a pull request paying for it.
    for (const command of ci.runCommands) {
      expect(command).not.toMatch(/playwright|test:e2e/i);
    }
  });
});

describe("the run", () => {
  it("builds before it browses, so the suite drives the production output", () => {
    const build = runCommands.findIndex((command) => /\bpnpm\s+build\b/.test(command));
    const e2e = runCommands.findIndex((command) => /\bpnpm\s+test:e2e\b/.test(command));

    expect(build).toBeGreaterThanOrEqual(0);
    expect(e2e).toBeGreaterThan(build);
  });

  it("migrates and seeds before it browses", () => {
    // The landing page is the tenant the hostname resolves to (PRD §13), so
    // the isolation test browses the seeded municipalities. A run that built
    // and browsed before seeding would 404 on both of them.
    const index = (pattern: RegExp) => runCommands.findIndex((c) => pattern.test(c));
    const migrate = index(/\bpnpm\s+db:(test:)?migrate\b/);
    const seed = index(/\bpnpm\s+db:seed\b/);
    const e2e = index(/\bpnpm\s+test:e2e\b/);

    expect(migrate).toBeGreaterThanOrEqual(0);
    expect(seed).toBeGreaterThan(migrate);
    expect(e2e).toBeGreaterThan(seed);
  });

  it("brings its own throwaway database (CODING_STANDARDS 8.3)", () => {
    // A service container, never a Neon branch and never a shared database:
    // the suite browses seeded rows and would otherwise write to whatever the
    // variable named.
    const images = jobs.flatMap((job) =>
      Object.values(job.services ?? {}).map((service) => service.image ?? ""),
    );

    expect(images.some((image) => image.startsWith("postgres:"))).toBe(true);

    for (const job of jobs) {
      for (const [key, value] of Object.entries(job.env ?? {})) {
        if (/DATABASE_URL/.test(key)) {
          expect(value, `${key} must stay in the job's own container`).toMatch(
            /^postgresql:\/\/[^@]+@localhost:\d+\//,
          );
        }
      }
    }
  });

  it("installs the browser it drives", () => {
    expect(
      runCommands.some((command) => /playwright\s+install\b.*\bchromium\b/.test(command)),
    ).toBe(true);
  });

  it("respects the lockfile and caches the pnpm store", () => {
    const installs = runCommands.filter((command) => /\bpnpm\s+install\b/.test(command));

    expect(installs.length).toBeGreaterThan(0);
    for (const install of installs) {
      expect(install).toMatch(/--frozen-lockfile/);
    }
    expect(
      steps.find((step) => step.uses?.startsWith("actions/setup-node"))?.with?.cache,
    ).toBe("pnpm");
  });

  it("never lets a job swallow a failing step", () => {
    expectNoSwallowedFailures(loaded);
  });
});

describe("failure evidence", () => {
  const upload = steps.find((step) => step.uses?.startsWith("actions/upload-artifact"));

  it("uploads the report and traces when the suite fails", () => {
    expect(upload, "a nightly failure nobody watched needs its evidence kept").toBeDefined();
    expect(upload?.if).toBe("failure()");

    const paths = String(upload?.with?.path ?? "");
    expect(paths).toMatch(/playwright-report/);
    // Where `trace: "retain-on-failure"` writes the trace, video and
    // screenshot for a failed test.
    expect(paths).toMatch(/test-results/);
  });
});

describe("secrets", () => {
  it("requires none", () => {
    // Not because a scheduled run cannot hold one, but because a harness that
    // needs a credential to prove a public page renders has grown a
    // dependency it does not need.
    expect(source).not.toMatch(/\$\{\{\s*secrets\./i);
    expect(source).not.toMatch(/^\s*environment:/m);
  });

  it("carries a Clerk key that cannot reach Clerk", () => {
    // A publishable key is not a secret (CODING_STANDARDS 3.3), but a real one
    // would point the run at a live Clerk instance. This one decodes to a host
    // under `.invalid`, which RFC 2606 reserves as unresolvable.
    const key = jobs
      .flatMap((job) => Object.entries(job.env ?? {}))
      .find(([name]) => name === "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY")?.[1];

    expect(key).toBeDefined();
    const [, mode, encoded] = /^pk_(test|live)_(.+)$/.exec(key ?? "") ?? [];
    expect(Buffer.from(encoded ?? "", "base64").toString()).toMatch(/\.invalid\$?$/);
    // A test-mode key would put ClerkJS in development mode, where it
    // navigates the browser to that unresolvable host to mint a dev-browser
    // token and every navigation fails. See the comment in the workflow.
    expect(mode).toBe("live");
  });

  it("points every hostname variable at the local server", () => {
    // A run that browsed a deployed environment would assert against data it
    // does not control, and would need credentials to reach it.
    for (const job of jobs) {
      for (const [key, value] of Object.entries(job.env ?? {})) {
        if (/HOSTNAME|ROOT_DOMAIN|APP_URL/.test(key)) {
          expect(value, `${key} must stay local`).toMatch(/^(http:\/\/)?localhost(:\d+)?$/);
        }
      }
    }
  });
});
