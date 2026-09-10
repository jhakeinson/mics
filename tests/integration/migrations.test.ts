import { sql } from "drizzle-orm";
import { afterAll, expect, it } from "vitest";

import { migrate } from "drizzle-orm/node-postgres/migrator";

import { closeClient, testDatabaseName, testDb, testDbNamed } from "../helpers/db";
import { MIGRATIONS_FOLDER, migrateTestDb } from "../helpers/migrate";

const db = testDb();

/**
 * Every table the committed migrations declare. `tests/global-setup.ts` applies
 * nothing else, so a table missing here is a table that only exists after a
 * `db:push` — which is the drift this suite exists to catch.
 */
const MIGRATED_TABLES = [
  "audit_logs",
  "barangays",
  "feature_flags",
  "municipalities",
  "municipality_branding",
  "municipality_domains",
  "pending_invitations",
  "processed_webhook_events",
  "system_settings",
  "users",
];

/** Drizzle's own ledger of what it has applied. */
function appliedMigrations() {
  return db.execute<{ hash: string }>(
    sql`select hash from drizzle.__drizzle_migrations order by created_at`,
  );
}

function publicTables(client: ReturnType<typeof testDb>) {
  return client.execute<{ table_name: string }>(
    sql`select table_name from information_schema.tables
        where table_schema = 'public' and table_type = 'BASE TABLE'
        order by table_name`,
  );
}

it("has applied every committed migration", async () => {
  const applied = await appliedMigrations();

  expect(applied.rows.length).toBeGreaterThan(0);
});

it("is a no-op when the migrations are applied again", async () => {
  const before = await appliedMigrations();

  await migrateTestDb();

  const after = await appliedMigrations();

  expect(after.rows).toEqual(before.rows);
});

it("declares the tables the schema declares, and no others", async () => {
  const result = await publicTables(db);

  expect(result.rows.map((row) => row.table_name)).toEqual(MIGRATED_TABLES);
});

/**
 * The suite's own database is only empty the first time, so it cannot show that
 * the committed SQL still builds the schema from nothing. A scratch database
 * can, and it is the state a new developer and a fresh Neon branch both start
 * from.
 *
 * Given its own timeout: it creates a database, applies every migration and
 * drops it again, while the unit project runs in parallel on the same machine.
 * Vitest's 5s default is a bet on how loaded the machine is, and losing it says
 * nothing about the migrations (#26 made the suite heavier and started losing
 * it).
 */
it("builds the whole schema from an empty database", async () => {
  const scratchName = `${testDatabaseName()}_scratch`;

  // `create database` cannot run inside a transaction and needs a connection to
  // another database, so it goes through `postgres`. Identifiers cannot be
  // parameterized; the name is derived from this worktree's own database rather
  // than from any input.
  async function onMaintenance(statement: string) {
    const maintenance = testDbNamed("postgres");

    try {
      await maintenance.execute(sql.raw(statement));
    } finally {
      await closeClient(maintenance);
    }
  }

  await onMaintenance(`drop database if exists "${scratchName}"`);
  await onMaintenance(`create database "${scratchName}"`);

  const scratch = testDbNamed(scratchName);

  try {
    await migrate(scratch, { migrationsFolder: MIGRATIONS_FOLDER });

    const result = await publicTables(scratch);

    expect(result.rows.map((row) => row.table_name)).toEqual(MIGRATED_TABLES);
  } finally {
    await closeClient(scratch);
  }

  await onMaintenance(`drop database if exists "${scratchName}"`);
}, 30_000);

afterAll(async () => {
  await closeClient(db);
});
