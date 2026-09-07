import { sql } from "drizzle-orm";
import { afterAll, expect, it } from "vitest";

import { closeClient, testDb } from "../helpers/db";

const db = testDb();

it("connects to the test database", async () => {
  const result = await db.execute(sql`select 1 as ok`);

  expect(result.rows[0]).toEqual({ ok: 1 });
});

it("has the extensions the schema depends on", async () => {
  const result = await db.execute<{ extname: string }>(
    sql`select extname from pg_extension where extname in ('pg_trgm', 'unaccent') order by extname`,
  );

  expect(result.rows.map((row) => row.extname)).toEqual(["pg_trgm", "unaccent"]);
});

it("supports transactions and rolls back (PRD §84)", async () => {
  await db.execute(sql`create temporary table tx_probe (id integer primary key)`);

  await expect(
    db.transaction(async (tx) => {
      await tx.execute(sql`insert into tx_probe (id) values (1)`);
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");

  const result = await db.execute<{ count: string }>(
    sql`select count(*)::int as count from tx_probe`,
  );

  expect(result.rows[0].count).toBe(0);
});

afterAll(async () => {
  await closeClient(db);
});
