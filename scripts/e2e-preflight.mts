/**
 * Phase 12's explicit actor-readiness gate, not a credential-free CI green skip.
 *
 *   pnpm exec dotenv -e .env -- tsx scripts/e2e-preflight.mts
 *
 * Reads only the existing fixture variables and DATABASE_URL_UNPOOLED. This
 * operator boundary deliberately does not boot serverEnv(): Clerk access is the
 * authenticated dev CLI, so no app secret key or impersonation token is needed.
 * Exit 0 means actor prerequisites hold now; exit 2 refuses. Never repairs state.
 */
import { execFile } from "node:child_process";

import { Client } from "pg";

import {
  formatPreflight,
  inspectPreflight,
  planPreflight,
  type Mirror,
  type PreflightReport,
  type Tenant,
} from "./e2e-preflight-plan.mjs";

async function clerkGet(path: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "clerk",
      ["api", path, "--instance", "dev", "-X", "GET"],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(new Error("Clerk dev read failed"));
          return;
        }
        try { resolve(JSON.parse(stdout)); }
        catch { reject(new Error("Clerk dev response invalid")); }
      },
    );
    // clerk api otherwise waits for a request body on its open stdin pipe.
    child.stdin?.end();
  });
}

async function main(): Promise<number> {
  if (process.argv.length > 2) {
    console.error("REFUSED: this read-only preflight accepts no arguments; configure the existing E2E environment variables.");
    return 2;
  }
  const planned = planPreflight({
    E2E_CLERK_USER_EMAIL: process.env.E2E_CLERK_USER_EMAIL,
    E2E_CLERK_USER_ID: process.env.E2E_CLERK_USER_ID,
    E2E_BARANGAY_CLERK_USER_EMAIL: process.env.E2E_BARANGAY_CLERK_USER_EMAIL,
    E2E_BARANGAY_ADMIN_CLERK_USER_EMAIL: process.env.E2E_BARANGAY_ADMIN_CLERK_USER_EMAIL,
    E2E_ENABLED_TENANT_HOSTNAME: process.env.E2E_ENABLED_TENANT_HOSTNAME,
    E2E_DISABLED_TENANT_HOSTNAME: process.env.E2E_DISABLED_TENANT_HOSTNAME,
    DATABASE_URL_UNPOOLED: process.env.DATABASE_URL_UNPOOLED,
  });
  if (!planned.ok) {
    console.error(formatPreflight({ ready: false, checks: planned.checks }));
    return 2;
  }
  const client = new Client({
    connectionString: planned.plan.databaseUrl,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 10_000,
    query_timeout: 15_000,
    // PostgreSQL enforces read-only even if a future query accidentally writes.
    options: "-c default_transaction_read_only=on -c search_path=public",
  });
  // An idle socket error must not escape as an unhandled event with provider details.
  let connectionFailed = false;
  client.on("error", () => { connectionFailed = true; });
  let report: PreflightReport;
  try {
    await client.connect();
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    report = await inspectPreflight(planned.plan, {
      clerkGet,
      tenant: async (hostname) => {
        const result = await client.query<Tenant>(`
          SELECT m.id AS "municipalityId", m.clerk_org_id AS "clerkOrgId",
                 m.status, d.is_verified AS verified, d.is_active AS active
            FROM municipality_domains d
            JOIN municipalities m ON m.id = d.municipality_id
           WHERE d.hostname = $1
        `, [hostname]);
        return result.rows;
      },
      mirror: async (municipalityId, userId) => {
        const result = await client.query<Mirror>(`
          SELECT u.clerk_org_id AS "clerkOrgId", u.role, u.status,
                 b.id AS "barangayId", b.status AS "barangayStatus"
            FROM users u
            LEFT JOIN barangays b ON b.id = u.barangay_id
                                 AND b.municipality_id = u.municipality_id
           WHERE u.municipality_id = $1 AND u.clerk_user_id = $2
        `, [municipalityId, userId]);
        return result.rows;
      },
    });
    await client.query("ROLLBACK");
    if (connectionFailed) throw new Error("Database connection failed");
  } catch {
    report = { ready: false, checks: [{ ok: false, message: "Database read failed; verify the direct URL, connectivity, and committed migrations. Provider details suppressed." }] };
  } finally {
    await client.end().catch(() => undefined);
  }
  console.log(formatPreflight(report));
  return report.ready ? 0 : 2;
}

process.exitCode = await main().catch(() => {
  console.error("REFUSED: preflight could not complete; provider details suppressed and no changes requested.");
  return 2;
});
