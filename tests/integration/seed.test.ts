import { asc, sql } from "drizzle-orm";
import { afterAll, beforeEach, expect, it } from "vitest";

import { systemSettings } from "@/db/schema";
import { PLATFORM_SETTINGS, seed } from "@/db/seed";

import { closeClient, testDb } from "../helpers/db";

const db = testDb();

function snapshot() {
  return db.query.systemSettings.findMany({
    orderBy: asc(systemSettings.key),
  });
}

beforeEach(async () => {
  await db.execute(sql`truncate table ${systemSettings}`);
});

it("inserts the platform settings on an empty database", async () => {
  const result = await seed(db);

  expect(result.systemSettings).toEqual({
    inserted: PLATFORM_SETTINGS.length,
    unchanged: 0,
  });

  const rows = await snapshot();

  expect(rows.map((row) => row.key)).toEqual(
    PLATFORM_SETTINGS.map((setting) => setting.key).sort(),
  );
});

it("leaves the same state when run twice", async () => {
  await seed(db);
  const first = await snapshot();

  const result = await seed(db);

  expect(result.systemSettings).toEqual({
    inserted: 0,
    unchanged: PLATFORM_SETTINGS.length,
  });
  expect(await snapshot()).toEqual(first);
});

it("does not overwrite an administrator's edit", async () => {
  await seed(db);
  await db
    .update(systemSettings)
    .set({ value: 21 })
    .where(sql`${systemSettings.key} = 'resident.minor_max_age'`);

  await seed(db);

  const edited = await db.query.systemSettings.findFirst({
    where: sql`${systemSettings.key} = 'resident.minor_max_age'`,
  });

  expect(edited?.value).toBe(21);
});

it("seeds §40's classification thresholds", async () => {
  await seed(db);

  const rows = await snapshot();
  const values = Object.fromEntries(rows.map((row) => [row.key, row.value]));

  expect(values["resident.minor_max_age"]).toBe(17);
  expect(values["resident.senior_min_age"]).toBe(60);
});

afterAll(async () => {
  await closeClient(db);
});
