import { readFileSync } from "node:fs";

import { expect } from "vitest";
import { parse } from "yaml";

/**
 * Reading a GitHub Actions workflow as data.
 *
 * The workflows are configuration, so nothing else in the suite notices when
 * one drifts — `tests/unit/ci-workflow.test.ts` and
 * `tests/unit/e2e-workflow.test.ts` exist to pin the properties each one is
 * for. They asked the same questions of two files, which is why the loading
 * and the one assertion they share live here.
 */

export type WorkflowStep = {
  name?: string;
  uses?: string;
  run?: string;
  if?: unknown;
  "continue-on-error"?: unknown;
  with?: Record<string, unknown>;
};

export type WorkflowJob = {
  "runs-on"?: string;
  "continue-on-error"?: unknown;
  services?: Record<string, { image?: string; env?: Record<string, string> }>;
  env?: Record<string, string>;
  steps?: WorkflowStep[];
};

export type Workflow = {
  on?: {
    pull_request?: unknown;
    pull_request_target?: unknown;
    push?: { branches?: string[] };
    schedule?: { cron?: string }[];
  };
  jobs?: Record<string, WorkflowJob>;
};

export type LoadedWorkflow = {
  /** The raw YAML, for the questions the parse tree cannot answer. */
  source: string;
  workflow: Workflow;
  jobs: WorkflowJob[];
  steps: WorkflowStep[];
  runCommands: string[];
  /** Jobs that actually run the toolchain, so an aggregation job is exempt. */
  pnpmJobs: WorkflowJob[];
};

export function loadWorkflow(path: string): LoadedWorkflow {
  const source = readFileSync(path, "utf8");
  const workflow = parse(source) as Workflow;
  const jobs = Object.values(workflow.jobs ?? {});
  const steps = jobs.flatMap((job) => job.steps ?? []);

  return {
    source,
    workflow,
    jobs,
    steps,
    runCommands: steps.map((step) => step.run ?? "").filter(Boolean),
    pnpmJobs: jobs.filter((job) =>
      (job.steps ?? []).some((step) => /\bpnpm\b/.test(step.run ?? "")),
    ),
  };
}

/**
 * The three cheap ways to leave a check nominally present but toothless: let
 * the job continue past it, guard it with a condition, or end its command in
 * something that always succeeds.
 *
 * A `uses` step may be conditional — uploading a failure's artifacts is
 * supposed to be — so only `run` steps are held to it.
 */
export function expectNoSwallowedFailures({ jobs, steps, runCommands }: LoadedWorkflow): void {
  expect([...jobs, ...steps].filter((entry) => entry["continue-on-error"])).toEqual([]);
  expect(steps.filter((step) => step.run && step.if !== undefined)).toEqual([]);
  for (const command of runCommands) {
    expect(command).not.toMatch(/\|\||\btrue\s*$|;\s*exit\s+0/);
  }
}
