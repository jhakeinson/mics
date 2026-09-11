import { sql } from "drizzle-orm";
import { afterAll, beforeEach, expect, it } from "vitest";

import { municipalities, systemSettings } from "@/db/schema";
import { uuidV7Timestamp } from "@/lib/utils/uuid";

import { closeClient, testDb } from "../helpers/db";

const db = testDb();

/**
 * A tenant to scope a setting to (#75). Minimal on purpose: what these cases
 * are about is the constraint on `system_settings`, not §19's own columns.
 */
async function insertMunicipality(name: string): Promise<string> {
  const [row] = await db
    .insert(municipalities)
    .values({ name, province: "Northern Samar", region: "Region VIII (Eastern Visayas)" })
    .returning({ id: municipalities.id });

  return row!.id;
}

beforeEach(async () => {
  // `municipalities` cascades into the settings scoped to it, and the settings
  // with no municipality are truncated in the same statement.
  await db.execute(sql`truncate table ${systemSettings}, ${municipalities} cascade`);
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
    // #75's scope: null for the platform default, a tenant's id for its own
    // value of the same key (§40).
    "municipality_id",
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

it("stores a platform default with no municipality (§29's shape, #75)", async () => {
  await db.insert(systemSettings).values({ key: "resident.minor_max_age", value: 17 });

  const stored = await db.query.systemSettings.findFirst();

  expect(stored!.municipalityId).toBeNull();
});

it("rejects a second platform default for the same key", async () => {
  // `NULLS NOT DISTINCT`: Postgres treats nulls as distinct by default, so
  // without it the platform default — the row every tenant inherits — could be
  // inserted twice and the fallback would be whichever one a query returned
  // first (#75).
  await db.insert(systemSettings).values({ key: "duplicate.key", value: 1 });

  await expect(
    db.insert(systemSettings).values({ key: "duplicate.key", value: 2 }),
  ).rejects.toThrow();
});

it("rejects a second row for the same key in one municipality", async () => {
  const municipalityId = await insertMunicipality("Municipality of San Roque");

  await db.insert(systemSettings).values({ municipalityId, key: "duplicate.key", value: 1 });

  await expect(
    db.insert(systemSettings).values({ municipalityId, key: "duplicate.key", value: 2 }),
  ).rejects.toThrow();
});

it("lets two municipalities hold the same key, beside the platform default (#75)", async () => {
  // The constraint the table-wide unique on `key` made impossible, and the
  // whole reason §40's thresholds can be a municipality's own.
  const [sanRoque, exampleCity] = await Promise.all([
    insertMunicipality("Municipality of San Roque"),
    insertMunicipality("City of Example"),
  ]);

  await expect(
    db.insert(systemSettings).values([
      { key: "resident.minor_max_age", value: 17 },
      { municipalityId: sanRoque, key: "resident.minor_max_age", value: 15 },
      { municipalityId: exampleCity, key: "resident.minor_max_age", value: 25 },
    ]),
  ).resolves.toBeDefined();
});

it("takes a municipality's settings with the municipality", async () => {
  const municipalityId = await insertMunicipality("Municipality of San Roque");

  await db.insert(systemSettings).values([
    { key: "resident.minor_max_age", value: 17 },
    { municipalityId, key: "resident.minor_max_age", value: 15 },
  ]);

  await db.delete(municipalities);

  // The tenant's row cascaded, because a setting belonging to a tenant has no
  // meaning once the tenant is gone; the platform default never had a
  // municipality to cascade from.
  const remaining = await db.query.systemSettings.findMany();

  expect(remaining.map((row) => row.municipalityId)).toEqual([null]);
});

afterAll(async () => {
  await closeClient(db);
});
