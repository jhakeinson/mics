import { sql } from "drizzle-orm";
import { afterAll, expect, it } from "vitest";

import { closeClient, createClient } from "@/db/client";

const db = createClient(process.env.TEST_DATABASE_URL!);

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

afterAll(async () => {
  await closeClient(db);
});
