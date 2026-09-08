import { sql } from "drizzle-orm";
import { afterAll, beforeEach, expect, it } from "vitest";

import { systemSettings } from "@/db/schema";
import { uuidV7Timestamp } from "@/lib/utils/uuid";

import { closeClient, testDb } from "../helpers/db";

const db = testDb();

beforeEach(async () => {
  await db.execute(sql`truncate table ${systemSettings}`);
});

it("has the migrated table, with snake_case columns (4.1)", async () => {
  const result = await db.execute<{ column_name: string }>(
    sql`select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'system_settings'
        order by column_name`,
  );

  expect(result.rows.map((row) => row.column_name)).toEqual([
    "created_at",
    "description",
    "id",
    "key",
    "updated_at",
    "value",
  ]);
});

it("round-trips a row through the camelCase fields", async () => {
  await db.insert(systemSettings).values({
    key: "resident.minor_max_age",
    value: 17,
    description: "PRD §40",
  });

  const stored = await db.query.systemSettings.findFirst();

  expect(stored).toMatchObject({
    key: "resident.minor_max_age",
    value: 17,
    description: "PRD §40",
  });
  expect(uuidV7Timestamp(stored!.id)).toBeInstanceOf(Date);
  expect(stored!.createdAt).toBeInstanceOf(Date);
});

it("rejects a second row with the same key", async () => {
  await db.insert(systemSettings).values({ key: "duplicate.key", value: 1 });

  await expect(
    db.insert(systemSettings).values({ key: "duplicate.key", value: 2 }),
  ).rejects.toThrow();
});

afterAll(async () => {
  await closeClient(db);
});
