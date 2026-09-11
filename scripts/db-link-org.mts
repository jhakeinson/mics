/**
 * Give this database's municipalities the Clerk organizations that back them.
 *
 *   pnpm db:link:org                                   # the plan, nothing written
 *   pnpm db:link:org --apply
 *   pnpm db:link:org --municipality <id> --org <org_id> --apply
 *
 * The step `pnpm db:seed` cannot take. The seed writes its demo municipalities
 * with a null `clerk_org_id` because it never reaches out to Clerk, and
 * `/api/webhooks/clerk` resolves a delivery's tenant by exactly that column —
 * so until something fills it in, every `organizationMembership.*` event that
 * reaches a freshly seeded database is answered `404 UNCLAIMED_ORGANIZATION`.
 * That was one developer's one-time chore until per-worktree dev databases
 * (`scripts/setup-worktree.sh`) made it every worker's, on every worktree, which
 * is why it is a command now and why setup runs it.
 *
 * The decisions are in `src/db/organization-link.ts`, tested without either
 * system present. This file reads the two, prints, and picks an exit code.
 *
 * Reading is the default and `--apply` is not, for the reason its neighbour
 * `db:mirror:check` gives: the name join is a guess about two systems and the
 * plan is the thing worth reading before it is written. `setup-worktree.sh`
 * types `--apply` out.
 */
import { execFileSync } from "node:child_process";

import { eq } from "drizzle-orm";

import { closeClient, createClient } from "@/db/client";
import {
  planOrganizationLinks,
  type LinkNotice,
  type LinkTarget,
  type LinkableOrganization,
} from "@/db/organization-link";
import { municipalities } from "@/db/schema/municipalities";
import { serverEnv } from "@/lib/env";

type Argv = {
  readonly target: LinkTarget | undefined;
  readonly apply: boolean;
  readonly refusal: string | undefined;
};

function named(argv: readonly string[], flag: string): string | undefined {
  const at = argv.indexOf(flag);
  const value = at === -1 ? undefined : argv[at + 1];

  // `--municipality --apply` names no municipality; taking the next token
  // blindly would read the flag as an id and refuse for the wrong reason.
  return value?.startsWith("--") === true ? undefined : value;
}

function parseArgv(argv: readonly string[]): Argv {
  const municipalityId = named(argv, "--municipality");
  const clerkOrgId = named(argv, "--org");
  const apply = argv.includes("--apply");

  // Both or neither. One alone is the shape where a caller believes it has
  // narrowed the run and has not — `--org` without `--municipality` would fall
  // through to the name join and link some *other* row.
  if ((municipalityId === undefined) !== (clerkOrgId === undefined)) {
    return {
      target: undefined,
      apply,
      refusal: "--municipality and --org are a pair; pass both or neither",
    };
  }

  return {
    target:
      municipalityId === undefined || clerkOrgId === undefined
        ? undefined
        : { municipalityId, clerkOrgId },
    apply,
    refusal: undefined,
  };
}

/**
 * `node-postgres` over the direct endpoint, as `pnpm db:seed` and
 * `pnpm db:mirror:check` do (CODING_STANDARDS 4.3, 4.4).
 *
 * No guard on *which* database, which is the answer `db:migrate`, `db:seed` and
 * `db:mirror:*` all give: a `db:*` command acts on the `.env` it is handed, and
 * a check invented for this one alone would be a guard an operator learns to
 * expect and does not get from its neighbours.
 */
function operatorDb() {
  return createClient(serverEnv().DATABASE_URL_UNPOOLED, { driver: "node-postgres" });
}

/**
 * The instance's organizations, through the `clerk` CLI rather than the SDK.
 *
 * `tests/unit/clerk-sdk-boundary.test.ts` records that `scripts/` holds no SDK
 * call of its own: the seams in `src/` exist so a request and an operator's
 * command read Clerk the same way, and neither seam here fits — `organizations.ts`
 * resolves its key from a request it does not have, and this needs a *list*,
 * which no production path wants. The CLI is authenticated on the machine and
 * is what AGENTS.md points at for exactly this.
 *
 * `--instance dev` is not a flag. A production municipality gets its
 * organization from ADR-0005's provisioning, in a transaction, with an audit
 * entry; nothing about adopting one by name belongs near `prod`.
 */
function readOrganizations(): readonly LinkableOrganization[] {
  let raw: string;

  try {
    raw = execFileSync("clerk", ["api", "/organizations?limit=200", "--instance", "dev"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (cause) {
    /*
      The two failures read identically from the outside and want opposite
      fixes, so they are told apart here rather than left to whoever finds the
      404 later. `clerk` is installed under one node version on a machine that
      may have several — `pnpm` resolving does not mean `clerk` does — so a hook
      that inherits a thinner PATH than a terminal hits ENOENT specifically, and
      "try `clerk whoami`" would send its reader to look at authentication that
      is perfectly fine.
    */
    if ((cause as { code?: unknown })?.code === "ENOENT") {
      throw new Error(
        "`clerk` is not on PATH. It is installed per node version, so a PATH that resolves " +
          "`pnpm` need not resolve it (AGENTS.md, Provider CLIs). `command -v clerk` in the " +
          "environment this ran in is the check",
      );
    }

    throw new Error(
      "`clerk` is on PATH but could not read the dev instance's organizations. It must be " +
        "authenticated (AGENTS.md, Provider CLIs); `clerk whoami` is the check",
      { cause },
    );
  }

  const body: unknown = JSON.parse(raw);

  if (
    typeof body !== "object" ||
    body === null ||
    !Array.isArray((body as { data?: unknown }).data)
  ) {
    throw new Error("the dev instance answered something other than an organization list");
  }

  const { data, total_count: total } = body as {
    data: { id: string; name: string }[];
    total_count?: number;
  };

  // The join is over the whole instance, so a truncated list would not read as
  // an error — it would read as "no organization is named that" and quietly
  // leave a municipality unlinked. No MICS dev instance is near 200 and paging
  // for a case that does not arise would be untested code, so this stops.
  if (typeof total === "number" && total > data.length) {
    throw new Error(`the instance has ${total} organizations and this read only ${data.length}`);
  }

  return data.map(({ id, name }) => ({ id, name }));
}

function describe(notice: LinkNotice): string {
  switch (notice.kind) {
    case "NO_SUCH_MUNICIPALITY":
      return `  refused: no municipality in this database has id ${notice.municipalityId}`;
    case "NO_SUCH_ORGANIZATION":
      return `  refused: the dev instance has no organization ${notice.clerkOrgId}`;
    case "ALREADY_LINKED":
      return notice.presentInInstance
        ? `  = ${notice.municipalityName}  already ${notice.clerkOrgId}`
        : `  notice: ${notice.municipalityName} points at ${notice.clerkOrgId}, which the dev` +
            " instance does not have — webhooks for it will never arrive. clear the column to relink";
    case "NO_ORGANIZATION_NAMED":
      return (
        `  notice: no organization is named ${JSON.stringify(notice.municipalityName)} — create one,` +
        " or name the pair with --municipality/--org:\n" +
        `             clerk api /organizations --instance dev --yes -X POST -d '{"name":${JSON.stringify(
          notice.municipalityName,
        )}}'`
      );
    case "AMBIGUOUS_NAME":
      return (
        `  notice: ${notice.clerkOrgIds.length} organizations are named ` +
        `${JSON.stringify(notice.municipalityName)} (${notice.clerkOrgIds.join(", ")})` +
        " — name the one you mean with --municipality/--org"
      );
    case "ORGANIZATION_ALREADY_CLAIMED":
      return (
        `  notice: ${notice.clerkOrgId} already backs ${notice.claimedBy}, so ` +
        `${notice.municipalityName} cannot have it too (§16, §91)`
      );
  }
}

/** A refusal the plan makes rather than a finding it reports. */
function isRefusal(notice: LinkNotice): boolean {
  return notice.kind === "NO_SUCH_MUNICIPALITY" || notice.kind === "NO_SUCH_ORGANIZATION";
}

async function main(): Promise<number> {
  const { target, apply, refusal } = parseArgv(process.argv.slice(2));

  if (refusal !== undefined) {
    console.error(refusal);
    return 2;
  }

  let organizations: readonly LinkableOrganization[];

  try {
    organizations = readOrganizations();
  } catch (thrown) {
    console.error(thrown instanceof Error ? thrown.message : thrown);
    return 2;
  }

  const db = operatorDb();

  try {
    const rows = await db
      .select({
        id: municipalities.id,
        name: municipalities.name,
        clerkOrgId: municipalities.clerkOrgId,
      })
      .from(municipalities);

    const plan = planOrganizationLinks(rows, organizations, target);

    // Refusals first and alone: a run that printed two links and then refused
    // a third would leave a reader working out which of the three happened.
    const refusals = plan.notices.filter(isRefusal);

    if (refusals.length > 0) {
      for (const notice of refusals) console.error(describe(notice));
      return 2;
    }

    for (const step of plan.steps) {
      console.log(`  ${apply ? "+" : "~"} ${step.municipalityName}  ${step.clerkOrgId}`);
    }

    for (const notice of plan.notices) console.log(describe(notice));

    if (plan.steps.length === 0) {
      console.log(
        plan.notices.length === 0
          ? "no municipality in this database; nothing to link"
          : "nothing to link",
      );
    }

    if (apply) {
      // One row at a time rather than one transaction: each link stands alone,
      // and a second municipality whose organization was claimed between the
      // read and the write should not undo the first one's.
      for (const step of plan.steps) {
        await db
          .update(municipalities)
          .set({ clerkOrgId: step.clerkOrgId })
          .where(eq(municipalities.id, step.municipalityId));
      }
    }

    if (plan.steps.length > 0 && !apply) {
      console.error(`\n${plan.steps.length} link(s) to make; re-run with --apply`);
      return 1;
    }

    // A notice after a successful --apply is still a notice: these are the
    // states the join cannot resolve, and a run whose only finding was one and
    // which exited 0 would hide it from every unattended caller.
    if (plan.notices.some((notice) => notice.kind !== "ALREADY_LINKED")) {
      console.error("\nnotices above need a human");
      return 1;
    }

    return 0;
  } finally {
    await closeClient(db);
  }
}

process.exit(await main());
