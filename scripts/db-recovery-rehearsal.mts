#!/usr/bin/env -S pnpm exec tsx
/** §74 / #13. Operator-approved empty scratch only; never creates or drops a database/branch. */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import pg from "pg";
import { recoveryCommands, recoveryTarget, quoteIdentifier } from "./recovery-safety.mjs";

function command(binary: string, args: string[], url: URL, archiveFd: number, container: boolean): Promise<void> {
  // Credentials stay in the child's environment, not argv, shell history or logs.
  // Whitelist instead of inheriting PGHOSTADDR/PGSERVICE/PGOPTIONS or an ambient URL.
  const env = {
    PATH: process.env.PATH, NODE_ENV: process.env.NODE_ENV,
    PGHOST: url.hostname, PGPORT: url.port || "5432", PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
    PGSSLMODE: url.searchParams.get("sslmode") || "disable", PGCONNECT_TIMEOUT: "15",
  };
  if (container) { env.PGHOST = "127.0.0.1"; env.PGPORT = "5432"; }
  const executable = container ? "docker" : binary;
  const commandArgs = container
    ? ["exec", "-i", ...Object.keys(env).filter((key) => key.startsWith("PG")).flatMap((key) => ["--env", key]), "mics-postgres-test", binary, ...args]
    : args;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, commandArgs, { env, stdio: binary === "pg_dump" ? ["ignore", archiveFd, "ignore"] : [archiveFd, "ignore", "ignore"] });
    child.on("error", () => reject(new Error("Recovery command unavailable")));
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error("Recovery command failed")));
  });
}

async function fingerprint(client: pg.Client) {
  const tables = await client.query<{ schema: string; name: string }>(
    `select schemaname as schema, tablename as name from pg_tables
     where schemaname not in ('pg_catalog', 'information_schema') order by 1, 2`,
  );
  const result: Record<string, { count: string; digest: string | null }> = {};
  for (const { schema, name } of tables.rows) {
    // Ordered per-row hashes retain duplicates and avoid leaking resident values.
    const value = await client.query<{ count: string; digest: string | null }>(
      `select count(*)::text as count, md5(string_agg(h, '' order by h)) as digest
       from (select md5(row_to_json(t)::text) as h from ${quoteIdentifier(schema)}.${quoteIdentifier(name)} t) s`,
    );
    result[`${schema}.${name}`] = value.rows[0];
  }
  return result;
}

let stage = "target-validation";

export async function rehearse() {
  const args = process.argv.slice(2);
  const container = args.length === 3 && args[2] === "--local-container";
  const target = (args.length === 2 || container) && args[0] === "--confirm-scratch"
    ? recoveryTarget(process.env.RECOVERY_SOURCE_URL, process.env.RECOVERY_TARGET_URL, args[1]) : null;
  if (container && target && ![target.source, target.target].every((url) => ["localhost", "127.0.0.1"].includes(url.hostname) && url.port === "5434")) return 2;
  if (!target) {
    console.error("Refused: supply approved direct source and scratch URLs in RECOVERY_SOURCE_URL / RECOVERY_TARGET_URL and --confirm-scratch HOST:PORT/mics_recovery_NAME; see recovery runbook");
    return 2;
  }
  const source = new pg.Client({ connectionString: target.source.toString(), connectionTimeoutMillis: 15000 });
  const scratch = new pg.Client({ connectionString: target.target.toString(), connectionTimeoutMillis: 15000 });
  let directory: string | undefined;
  try {
    stage = "connect";
    await source.connect();
    await scratch.connect();
    stage = "scratch-empty-check";
    const identity = await scratch.query<{ name: string }>("select current_database() as name");
    if (identity.rows[0].name !== target.target.pathname.slice(1)) throw new Error("Scratch identity mismatch");
    const existing = await scratch.query<{ count: string }>(
      `select count(*)::text as count from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%'
       and c.relkind in ('r','p','v','m','S','f')`,
    );
    if (existing.rows[0].count !== "0") throw new Error("Scratch must be empty");
    stage = "source-snapshot";
    await source.query("begin isolation level repeatable read read only");
    const snapshot = await source.query<{ snapshot: string }>("select pg_export_snapshot() as snapshot");
    const before = await fingerprint(source);
    if (!before["public.residents"] || !before["public.audit_logs"]) throw new Error("Not a MICS backup source");
    directory = await mkdtemp(join(tmpdir(), "mics-recovery-"));
    await chmod(directory, 0o700);
    const archive = join(directory, "database.dump");
    const commands = recoveryCommands(snapshot.rows[0].snapshot, target.target.pathname.slice(1));
    const output = await open(archive, "wx", 0o600);
    stage = "dump";
    try { await command("pg_dump", commands.dump, target.source, output.fd, container); }
    finally { await output.close(); }
    await source.query("rollback");
    const input = await open(archive, "r");
    stage = "restore";
    try { await command("pg_restore", commands.restore, target.target, input.fd, container); }
    finally { await input.close(); }
    stage = "fingerprint";
    const after = await fingerprint(scratch);
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("Restored row counts or digests differ");
    stage = "constraints";
    const invalid = await scratch.query<{ count: string }>(
      "select count(*)::text as count from pg_constraint where contype in ('f','c') and not convalidated",
    );
    if (invalid.rows[0].count !== "0") throw new Error("Unvalidated restored constraints");
    stage = "scope";
    const scope = await scratch.query<{ count: string }>(
      `select count(*)::text as count from (
        select r.id from public.residents r left join public.barangays b on b.id = r.barangay_id
          where b.id is null or b.municipality_id <> r.municipality_id
        union all
        select u.id from public.users u join public.barangays b on b.id = u.barangay_id
          where b.municipality_id <> u.municipality_id
      ) invalid_scope`,
    );
    if (scope.rows[0].count !== "0") throw new Error("Restored tenant-scope links disagree");
    stage = "audit";
    const audit = await scratch.query<{ count: string }>(
      `select count(*)::text as count from pg_trigger where tgrelid = 'public.audit_logs'::regclass
       and tgname = 'audit_logs_no_update_or_delete' and tgenabled = 'O'`,
    );
    if (audit.rows[0].count !== "1") throw new Error("Audit protection not restored");
    stage = "vacuum";
    await scratch.query("VACUUM (ANALYZE) public.residents");
    await scratch.query("VACUUM (ANALYZE) public.audit_logs");
    stage = "plan";
    const tenant = await scratch.query<{ id: string }>("select municipality_id as id from public.residents group by municipality_id order by count(*) desc limit 1");
    if (!tenant.rows[0]) throw new Error("Need a populated source for query-plan rehearsal");
    const plan = await scratch.query(
      `explain (analyze, format json) select id from public.residents
       where municipality_id = $1 and deleted_at is null and status <> 'MERGED'
       and ((normalized_name % $2 and similarity(normalized_name, $2) >= 0.3)
         or (coalesce(purok_sitio, '') || ' ' || coalesce(house_number, '') || ' ' || coalesce(street, '') || ' ' || coalesce(additional_address, '')) ilike $3)`,
      [tenant.rows[0].id, "recovery", "%recovery%"],
    );
    // Plans are operator-only output: values never include real resident search terms.
    const planText = JSON.stringify(plan.rows[0]);
    const trigram = planText.includes("residents_normalized_name_trgm_idx") && planText.includes("residents_address_trgm_idx");
    console.log(JSON.stringify({ status: trigram ? "verified" : "integrity-verified-plan-review-required", tablesVerified: Object.keys(after).length, sourceManifestSha256: createHash("sha256").update(JSON.stringify(before)).digest("hex"), restoredManifestSha256: createHash("sha256").update(JSON.stringify(after)).digest("hex"), vacuum: true, trigramIndexesObserved: trigram, plan: plan.rows[0] }));
    // A small dataset may legitimately choose a scan, but this is not a green scale proof.
    return trigram ? 0 : 1;
  } finally {
    await source.end().catch(() => undefined);
    await scratch.end().catch(() => undefined);
    if (directory) {
      const resolved = await realpath(directory);
      const parent = await realpath(tmpdir());
      // Verify the absolute deletion target, never delete a caller-supplied path.
      if (dirname(resolved) !== parent || !resolved.startsWith(join(parent, "mics-recovery-"))) throw new Error("Unsafe cleanup path");
      await rm(resolved, { recursive: true });
    }
  }
}

rehearse().then((code) => { process.exitCode = code; }).catch(() => {
  // pg / provider errors can contain URLs, credentials, SQL and resident values.
  console.error(JSON.stringify({ status: "failed", stage, category: "operation-failed-or-safety-refusal", diagnostics: "withheld", action: "quarantine scratch; follow recovery runbook; no automatic retry" }));
  process.exitCode = 2;
});
