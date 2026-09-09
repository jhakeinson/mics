/**
 * Reconciles a municipality's users mirror against its Clerk organization's
 * memberships (#62, PRD §16.2, §16.3, ADR-0005).
 *
 *   pnpm db:mirror:check --municipality <id>   # report the drift, write nothing
 *   pnpm db:mirror:reconcile --municipality <id>
 *   pnpm db:mirror:check --all                 # every municipality with an organization
 *
 * The repair for a period of webhook loss. The mirror's only writer is the
 * membership webhook, so an outage or a signing secret rotated at the wrong
 * moment leaves the mirror quietly behind Clerk; this re-reads the memberships
 * and converges on them. Idempotent: a second run over a converged mirror finds
 * an empty plan and says so.
 *
 * It converges *toward Clerk* on the two fields Clerk owns — the membership and
 * the role — and never writes `users.barangay_id` (§22.1) or returns a
 * MICS-deactivated user to active (§56.2). Both invariants live in
 * `src/modules/users`, not here: this file parses argv, prints, and picks an
 * exit code.
 *
 * Reading is the default and `--apply` is not, because an operator reaching for
 * this has a mirror they do not trust and the plan is the thing they need to
 * read first.
 */
import { closeClient, createClient } from "@/db/client";
import { readOrganizationMemberships } from "@/modules/users/clerk-memberships";
import { reconcileMunicipalityMirror, type MunicipalityMirrorReport } from "@/modules/users/reconciliation";
import {
  resolveReconciliationTarget,
  type ReconciliationTarget,
} from "@/modules/users/reconciliation-plan";
import {
  findMunicipalityForReconciliation,
  listReconcilableMunicipalities,
} from "@/modules/users/repository";

type Argv = {
  readonly municipalityIds: readonly string[];
  readonly all: boolean;
  readonly apply: boolean;
};

function parseArgv(argv: readonly string[]): Argv {
  const municipalityIds: string[] = [];

  for (const [index, token] of argv.entries()) {
    if (token !== "--municipality") {
      continue;
    }

    const named = argv[index + 1];

    // `--municipality --apply` names no municipality; taking the next token
    // blindly would read the flag as an id and fail for the wrong reason.
    if (named !== undefined && !named.startsWith("--")) {
      municipalityIds.push(named);
    }
  }

  return {
    municipalityIds,
    all: argv.includes("--all"),
    apply: argv.includes("--apply"),
  };
}

/**
 * `node-postgres` over the direct endpoint, as the migration and seed commands
 * use.
 *
 * `DATABASE_URL_UNPOOLED` rather than `DATABASE_URL`: on Neon the pooled URL
 * defaults to the `neon-http` driver, which is one HTTP round trip per
 * statement (CODING_STANDARDS 4.3) — the wrong shape for a command that writes
 * a row per drifted membership in a loop.
 */
function operatorDb() {
  const direct = process.env.DATABASE_URL_UNPOOLED;

  if (!direct) {
    throw new Error("DATABASE_URL_UNPOOLED is not set");
  }

  return createClient(direct, { driver: "node-postgres" });
}

const REFUSALS = {
  NO_SUCH_MUNICIPALITY: "no municipality has that id",
  NO_CLERK_ORGANIZATION:
    "the municipality has no clerk_org_id; it is still provisioning (ADR-0005) and has no organization to read",
} as const;

function report(municipality: MunicipalityMirrorReport): void {
  console.log(
    `\n${municipality.municipalityName} (${municipality.municipalityId}) ${municipality.clerkOrgId}`,
  );
  console.log(
    `  clerk memberships: ${municipality.membershipsRead}  already converged: ${municipality.convergedCount}`,
  );

  for (const notice of municipality.notices) {
    console.error(
      notice.kind === "DEACTIVATED_IN_MICS"
        ? `  notice: clerk still has a membership MICS deactivated (§56.2): ${notice.clerkUserId} — left inactive`
        : notice.kind === "ROWS_UNDER_ANOTHER_ORGANIZATION"
          ? `  notice: ${notice.count} mirror row(s) under another organization id — left alone, a remap is a migration`
          : `  notice: clerk returned ${notice.count} membership(s) with no public user data — not reconcilable`,
    );
  }

  if (municipality.steps.length === 0) {
    console.log("  converged; nothing to do");
    return;
  }

  // The plan when nothing was written, the outcomes when something was: a
  // `SUPERSEDED` step is the ordering guard finding a newer event on the row,
  // and printing it as a repair would be the report's one lie.
  const lines = municipality.applied
    ? municipality.results.map(({ step, outcome }) => `${describe(step)}  ${outcome.toLowerCase()}`)
    : municipality.steps.map(describe);

  for (const line of lines) {
    console.log(line);
  }
}

function describe(step: MunicipalityMirrorReport["steps"][number]): string {
  switch (step.kind) {
    case "CREATE":
      return `  + create      ${step.clerkUserId}  ${step.role}`;
    case "CONVERGE_ROLE":
      return `  ~ role        ${step.clerkUserId}  ${step.from} -> ${step.role}`;
    case "CLOSE_OUT":
      return `  - close out   ${step.clerkUserId}  clerk no longer has this membership`;
  }
}

/**
 * The run, as an exit code.
 *
 * A function rather than top-level statements so `process.exit` is called in
 * one place, after the pool is closed: `process.exit` inside a `try` skips its
 * `finally`, which would leave the connection open for the moment the process
 * has left anyway — and, more to the point, would put an early exit in the
 * middle of the reporting where the next reader would not look for one.
 *
 * `2` refuses, `1` reports drift a check did not write, `0` is converged or
 * reconciled — the same three the role-matrix command uses, so a CI job or a
 * runbook reads them the same way.
 */
async function main(): Promise<number> {
  const { municipalityIds, all, apply } = parseArgv(process.argv.slice(2));

  if (municipalityIds.length === 0 && !all) {
    console.error("name a municipality with --municipality <id>, or pass --all");
    return 2;
  }

  const db = operatorDb();

  try {
    const targets: readonly ReconciliationTarget[] = all
      ? (await listReconcilableMunicipalities(db)).map((municipality) => ({
          kind: "READY" as const,
          municipality,
        }))
      : await Promise.all(
          municipalityIds.map(async (id) =>
            resolveReconciliationTarget(id, await findMunicipalityForReconciliation(db, id)),
          ),
        );

    const ready = targets.filter((target) => target.kind === "READY");
    let refused = false;

    for (const target of targets) {
      if (target.kind === "REFUSED") {
        refused = true;
        console.error(`refusing ${target.municipalityId}: ${REFUSALS[target.reason]}`);
      }
    }

    // Before any read of Clerk and before any write: a run that reconciled
    // three of four municipalities and then refused the fourth would leave an
    // operator guessing which three.
    if (refused) {
      return 2;
    }

    if (ready.length === 0) {
      console.log("no municipality has a clerk_org_id; nothing to reconcile");
      return 0;
    }

    const reports: MunicipalityMirrorReport[] = [];

    for (const { municipality } of ready) {
      let result: MunicipalityMirrorReport;

      try {
        result = await reconcileMunicipalityMirror(
          db,
          municipality,
          readOrganizationMemberships,
          { apply },
        );
      } catch (thrown) {
        // Named, and then stopped. Clerk answering 404 for a `clerk_org_id`
        // means the column points at an organization that is not there, which
        // is a bigger finding than any drift below it; carrying on to the next
        // municipality would bury it, and an unhandled rejection would bury it
        // in a stack trace (CODING_STANDARDS 7.1's reasoning, for an operator
        // rather than a user). The detail follows, because a Clerk trace id is
        // exactly what the next step needs.
        console.error(
          `\nfailed reconciling ${municipality.name} (${municipality.id}) ${municipality.clerkOrgId}`,
        );
        console.error(thrown);

        return 2;
      }

      report(result);
      reports.push(result);
    }

    const drifted = reports.filter((municipality) => municipality.steps.length > 0);

    console.log(
      `\n${reports.length} municipality(ies) read; ${drifted.length} with drift${apply ? ", reconciled" : ""}`,
    );

    if (drifted.length > 0 && !apply) {
      console.error("drift found; re-run with --apply to reconcile");
      return 1;
    }

    return 0;
  } finally {
    await closeClient(db);
  }
}

process.exit(await main());
