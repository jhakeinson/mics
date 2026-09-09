import { sql } from "drizzle-orm";
import { afterAll, expect, it } from "vitest";

import { createClient } from "@/db/client";

import { closeClient, testDb } from "../helpers/db";
import { MIGRATIONS_FOLDER, migrateTestDb } from "../helpers/migrate";

const db = testDb();

/**
 * Every table the committed migrations declare. `tests/global-setup.ts` applies
 * nothing else, so a table missing here is a table that only exists after a
 * `db:push` — which is the drift this suite exists to catch.
 */
const MIGRATED_TABLES = [
  "audit_logs",
  "municipalities",
  "municipality_branding",
  "municipality_domains",
  "system_settings",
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
 */
it("builds the whole schema from an empty database", async () => {
  const { migrate } = await import("drizzle-orm/node-postgres/migrator");

  const connection = new URL(process.env.TEST_DATABASE_URL!);
  const scratchName = `${connection.pathname.slice(1)}_scratch`;

  function connect(database: string) {
    const url = new URL(connection);
    url.pathname = `/${database}`;

    return createClient(url.toString(), { driver: "node-postgres" });
  }

  // `create database` cannot run inside a transaction and needs a connection to
  // some other database, so it goes through `postgres`. Identifiers cannot be
  // parameterized; the name is derived from this worktree's own database rather
  // than from any input.
  async function onMaintenance(statement: string) {
    const maintenance = connect("postgres");

    try {
      await maintenance.execute(sql.raw(statement));
    } finally {
      await closeClient(maintenance);
    }
  }

  await onMaintenance(`drop database if exists "${scratchName}"`);
  await onMaintenance(`create database "${scratchName}"`);

  const scratch = connect(scratchName);

  try {
    await migrate(scratch, { migrationsFolder: MIGRATIONS_FOLDER });

    const result = await publicTables(scratch);

    expect(result.rows.map((row) => row.table_name)).toEqual(MIGRATED_TABLES);
  } finally {
    await closeClient(scratch);
  }

  await onMaintenance(`drop database if exists "${scratchName}"`);
});

afterAll(async () => {
  await closeClient(db);
});
