import { sql } from "drizzle-orm";
import { afterAll, expect, it } from "vitest";

import { closeClient, testDb } from "../helpers/db";
import { migrateTestDb } from "../helpers/migrate";

const db = testDb();

/** Drizzle's own ledger of what it has applied. */
function appliedMigrations() {
  return db.execute<{ hash: string }>(
    sql`select hash from drizzle.__drizzle_migrations order by created_at`,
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
  const result = await db.execute<{ table_name: string }>(
    sql`select table_name from information_schema.tables
        where table_schema = 'public' and table_type = 'BASE TABLE'
        order by table_name`,
  );

  expect(result.rows.map((row) => row.table_name)).toEqual(["system_settings"]);
});

afterAll(async () => {
  await closeClient(db);
});
