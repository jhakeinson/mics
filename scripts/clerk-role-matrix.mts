/**
 * Reconciles a Clerk instance's role-to-permission edges against
 * `ROLE_PERMISSION_MATRIX` (#56).
 *
 *   pnpm clerk:roles:check     # report the drift, change nothing, exit 1 if any
 *   pnpm clerk:roles:apply     # grant and revoke until there is none
 *
 * Idempotent: a second run finds an empty plan and says so. That is what makes
 * this the recorded reconciliation rather than a one-off — a fresh instance
 * reaches the matrix by running it, and an already-correct one is unchanged.
 *
 * It goes through the `clerk` CLI rather than the Backend SDK, and reads no
 * environment: the CLI is authenticated on the machine and resolves the
 * instance's secret key itself (AGENTS.md), so nothing here holds a credential
 * and CODING_STANDARDS 3.2 has nothing to catch. Every call names an instance.
 * Production reads need --instance prod --allow-production; writes additionally
 * require --apply --confirm-production prod (#13). No implicit CLI default.
 */
import { spawn } from "node:child_process";

import {
  planRoleReconciliation,
  resolveInstanceTarget,
  type InstancePermission,
  type InstanceRole,
  type ReconciliationPlan,
  type ReconciliationStep,
} from "@/lib/authorization/role-reconciliation";

/** Clerk paginates at ten by default, and §21.3 alone declares twenty-seven. */
const PAGE_LIMIT = 200;

type Argv = {
  readonly instance: string | undefined;
  readonly apply: boolean;
  readonly allowProduction: boolean;
  readonly confirmProduction: string | undefined;
};

export function parseArgv(argv: readonly string[]): Argv | null {
  const values = new Set(["--instance", "--confirm-production"]);
  const flags = new Set(["--apply", "--allow-production"]);
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (seen.has(arg) || (!values.has(arg) && !flags.has(arg))) return null;
    seen.add(arg);
    if (values.has(arg)) {
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) return null;
      i++;
    }
  }
  const instanceFlag = argv.indexOf("--instance");
  const named = instanceFlag === -1 ? undefined : argv[instanceFlag + 1];

  return {
    // `--instance --apply` names no instance; taking the next token blindly
    // would read the flag as one and refuse for the wrong reason.
    instance: named?.startsWith("--") === true ? undefined : named,
    apply: argv.includes("--apply"),
    allowProduction: argv.includes("--allow-production"),
    confirmProduction: argv.includes("--confirm-production")
      ? argv[argv.indexOf("--confirm-production") + 1]
      : undefined,
  };
}

/**
 * One `clerk api` call, as JSON.
 *
 * `spawn` with stdin closed rather than `execFile`: the CLI accepts a request
 * body on stdin, so an open pipe it will never receive anything on is a
 * request it waits forever for. `--mode agent` keeps it out of the interactive
 * prompts a non-TTY cannot answer, and `--yes` is what a mutating call needs
 * for the same reason.
 */
async function clerkApi(instance: string, path: string, method?: "POST" | "DELETE") {
  const args = ["api", path, "--instance", instance, "--mode", "agent"];

  if (method !== undefined) {
    args.push("--method", method, "--yes");
  }

  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn("clerk", args, { stdio: ["ignore", "pipe", "pipe"] });

    let out = "";

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    // CLI diagnostics may include credentials or response bodies. Never echo them.
    child.stderr.resume();

    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(out)
        : reject(new Error(`Clerk request failed (exit ${code}); inspect provider logs securely`)),
    );
  });

  return stdout.trim() === "" ? null : (JSON.parse(stdout) as unknown);
}

/**
 * Clerk's list responses wrap their rows in `data`; the shapes are narrowed to
 * the three fields the plan needs, because everything else about a role is the
 * instance's business (CODING_STANDARDS 2.4).
 */
function rows(payload: unknown): readonly Record<string, unknown>[] {
  const data = (payload as { data?: unknown } | null)?.data;

  if (!Array.isArray(data)) {
    throw new Error("Clerk returned no `data` array; the CLI may not be authenticated");
  }

  if (data.length >= PAGE_LIMIT) {
    // A truncated page is the worst failure this script has: the plan would
    // see fewer permissions than the instance has and emit spurious blockers,
    // or fewer roles and revoke from a role it read as bare. Refusing to plan
    // off a full page is cheaper than paginating for a list of thirty-six.
    throw new Error(`Clerk returned a full page of ${PAGE_LIMIT}; this script does not paginate`);
  }

  return data as readonly Record<string, unknown>[];
}

async function readInstance(instance: string) {
  const [rolePayload, permissionPayload] = await Promise.all([
    clerkApi(instance, `/organization_roles?limit=${PAGE_LIMIT}`),
    clerkApi(instance, `/organization_permissions?limit=${PAGE_LIMIT}`),
  ]);

  const roles: readonly InstanceRole[] = rows(rolePayload).map((role) => ({
    key: String(role.key),
    id: String(role.id),
    permissionKeys: (Array.isArray(role.permissions) ? role.permissions : []).map(
      (permission: { key?: unknown }) => String(permission.key),
    ),
  }));

  const permissions: readonly InstancePermission[] = rows(permissionPayload).map((permission) => ({
    key: String(permission.key),
    id: String(permission.id),
  }));

  return { roles, permissions };
}

function describe(step: ReconciliationStep): string {
  const arrow = step.kind === "GRANT" ? "+" : "-";

  return `  ${arrow} ${step.role.padEnd(24)} ${step.permission}`;
}

async function execute(instance: string, step: ReconciliationStep): Promise<void> {
  await clerkApi(
    instance,
    `/organization_roles/${step.roleId}/permissions/${step.permissionId}`,
    step.kind === "GRANT" ? "POST" : "DELETE",
  );
}

function report(plan: ReconciliationPlan): void {
  console.log(`untouched instance roles: ${plan.untouchedRoles.join(", ") || "none"}`);

  for (const blocker of plan.blockers) {
    console.error(
      blocker.kind === "ROLE_ABSENT"
        ? `blocker: role ${blocker.role} does not exist on the instance (§21.2)`
        : `blocker: permission ${blocker.permission} does not exist on the instance (§21.3)`,
    );
  }
}

async function main() {
const args = parseArgv(process.argv.slice(2));
if (args === null) {
  console.error("refusing invalid, unknown, repeated or incomplete arguments");
  process.exit(2);
}
const { instance: named, apply } = args;
const target = resolveInstanceTarget(named, args);

if (target.kind === "REFUSED") {
  console.error(`refusing to reconcile: ${target.reason}`);
  process.exit(2);
}

const { instance } = target;
const plan = planRoleReconciliation(await readInstance(instance));

report(plan);

if (plan.blockers.length > 0) {
  process.exit(2);
}

if (plan.steps.length === 0) {
  console.log(`${instance}: already matches the matrix; nothing to do`);
  process.exit(0);
}

console.log(`${instance}: ${plan.steps.length} change(s)`);
for (const step of plan.steps) {
  console.log(describe(step));
}

if (!apply) {
  console.error("drift found; re-run with --apply to reconcile");
  process.exit(1);
}

// Serially, so a failure names the step it failed on and leaves the rest
// unattempted rather than half-applied in an order nobody can reconstruct.
for (const step of plan.steps) {
  await execute(instance, step);
  console.log(`applied${describe(step)}`);
}

const verified = planRoleReconciliation(await readInstance(instance));
if (verified.steps.length > 0 || verified.blockers.length > 0) {
  console.error("post-apply verification failed; re-run check before proceeding");
  process.exit(1);
}
console.log(`${instance}: reconciled and verified`);
}

main().catch(() => {
  console.error("Clerk reconciliation failed; provider output withheld to protect credentials");
  process.exitCode = 2;
});
