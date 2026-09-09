import { and, eq, isNull, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { type NewMunicipality, featureFlags, municipalities } from "@/db/schema";
import { isUniqueViolation, uniqueViolationConstraint } from "@/db/unique-violation";
import type { RequestContext } from "@/lib/auth/request-context";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { findApplicableFeatureFlag, listApplicableFeatureFlags } from "@/modules/feature-flags";

import { closeClient, testDb } from "../helpers/db";

/**
 * `feature_flags` against real rows (ticket #48, PRD §28, §29).
 *
 * The constraint and the layering are the two things only a database can
 * prove: that a second ambiguous row is refused — including the global row,
 * whose null `municipality_id` a default `UNIQUE` would not have caught — and
 * that a tenant's read returns its own override beside the platform default
 * without reaching another tenant's.
 */

const db = testDb();

const SAN_ROQUE: NewMunicipality = {
  name: "Municipality of San Roque",
  province: "Northern Samar",
  region: "Region VIII (Eastern Visayas)",
};

const EXAMPLE_CITY: NewMunicipality = {
  name: "City of Example",
  province: "Batangas",
  region: "Region IV-A (CALABARZON)",
};

async function insertMunicipality(values: NewMunicipality) {
  const [row] = await db.insert(municipalities).values(values).returning();

  return row!;
}

function contextFor(municipalityId: string): TenantRequestContext {
  return {
    municipalityId,
    clerkUserId: "user_2integration",
    organizationId: null,
    actorId: null,
    actorRole: null,
    permissions: [],
    scope: { kind: "MUNICIPALITY" },
    correlationId: "5a5d0a4e-4a2f-4f6a-9d0a-2b6c1d8e3f40",
    ipAddress: "203.0.113.7",
    userAgent: "Mozilla/5.0 (integration test)",
  } satisfies RequestContext as TenantRequestContext;
}

function columnsOf(table: string) {
  return db.execute<{ column_name: string }>(
    sql`select column_name from information_schema.columns
        where table_schema = 'public' and table_name = ${table}
        order by column_name`,
  );
}

function indexesOf(table: string) {
  return db.execute<{ indexdef: string }>(
    sql`select indexdef from pg_indexes
        where schemaname = 'public' and tablename = ${table}`,
  );
}

beforeEach(async () => {
  await db.execute(sql`truncate table ${municipalities}, ${featureFlags} cascade`);
});

afterAll(async () => {
  await closeClient(db);
});

describe("the feature_flags table", () => {
  it("declares §28's columns in snake_case (4.1)", async () => {
    const columns = await columnsOf("feature_flags");

    expect(columns.rows.map((row) => row.column_name)).toEqual([
      "config",
      "created_at",
      "enabled",
      "environment",
      "id",
      "key",
      "municipality_id",
      "updated_at",
    ]);
  });

  it("carries §83's index on key, and the composite as its unique index", async () => {
    const indexes = await indexesOf("feature_flags");
    const definitions = indexes.rows.map((row) => row.indexdef);

    expect(definitions).toContainEqual(
      expect.stringContaining("feature_flags_key_idx ON public.feature_flags USING btree (key)"),
    );

    const composite = definitions.find((definition) =>
      definition.includes("feature_flags_municipality_id_environment_key_unique"),
    );

    expect(composite).toContain("UNIQUE");
    expect(composite).toContain("NULLS NOT DISTINCT");
    expect(composite).toContain("municipality_id, environment, key");
  });

  it("defaults a new row to off (§35, CODING_STANDARDS 5.2)", async () => {
    const [row] = await db
      .insert(featureFlags)
      .values({ key: "bulk_import", environment: "test" })
      .returning();

    expect(row!.enabled).toBe(false);
    expect(row!.config).toBeNull();
    expect(row!.municipalityId).toBeNull();
  });

  it("stores §28's per-feature config as JSON", async () => {
    await db
      .insert(featureFlags)
      .values({
        key: "bulk_import",
        environment: "test",
        enabled: true,
        config: { maxImportRows: 5000 },
      })
      .returning();

    const row = await db.query.featureFlags.findFirst({
      where: eq(featureFlags.key, "bulk_import"),
    });

    expect(row!.config).toEqual({ maxImportRows: 5000 });
  });
});

describe("the unique constraint (§28)", () => {
  it("rejects a duplicate (municipality_id, environment, key) for a tenant", async () => {
    const sanRoque = await insertMunicipality(SAN_ROQUE);

    await db.insert(featureFlags).values({
      key: "household_registry",
      municipalityId: sanRoque.id,
      environment: "test",
      enabled: true,
    });

    const duplicate = db.insert(featureFlags).values({
      key: "household_registry",
      municipalityId: sanRoque.id,
      environment: "test",
      enabled: false,
    });

    await expect(duplicate).rejects.toSatisfy(isUniqueViolation);
    await expect(duplicate).rejects.toSatisfy(
      (thrown: unknown) =>
        uniqueViolationConstraint(thrown) ===
        "feature_flags_municipality_id_environment_key_unique",
    );
  });

  it("rejects a second global row too, which NULLS NOT DISTINCT is for", async () => {
    await db
      .insert(featureFlags)
      .values({ key: "new_dashboard", environment: "test", enabled: false });

    const duplicate = db
      .insert(featureFlags)
      .values({ key: "new_dashboard", environment: "test", enabled: true });

    await expect(duplicate).rejects.toSatisfy(isUniqueViolation);
  });

  it("lets the global row and a municipality override coexist (§29)", async () => {
    const sanRoque = await insertMunicipality(SAN_ROQUE);

    await db.insert(featureFlags).values([
      { key: "household_registry", environment: "test", enabled: false },
      {
        key: "household_registry",
        municipalityId: sanRoque.id,
        environment: "test",
        enabled: true,
      },
    ]);

    const rows = await db.query.featureFlags.findMany({
      where: eq(featureFlags.key, "household_registry"),
    });

    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.municipalityId === null)).toHaveLength(1);
  });

  it("lets the same flag differ between environments", async () => {
    await db.insert(featureFlags).values([
      { key: "advanced_reports", environment: "test", enabled: false },
      { key: "advanced_reports", environment: "production", enabled: true },
    ]);

    const rows = await db.query.featureFlags.findMany({
      where: eq(featureFlags.key, "advanced_reports"),
    });

    expect(rows).toHaveLength(2);
  });

  it("takes a tenant's overrides with the tenant (§29)", async () => {
    const sanRoque = await insertMunicipality(SAN_ROQUE);

    await db.insert(featureFlags).values([
      { key: "bulk_import", environment: "test", enabled: false },
      {
        key: "bulk_import",
        municipalityId: sanRoque.id,
        environment: "test",
        enabled: true,
      },
    ]);

    await db.delete(municipalities).where(eq(municipalities.id, sanRoque.id));

    const rows = await db.query.featureFlags.findMany();

    // The global default survives; the override does not. Configuration
    // belonging to a tenant has no meaning once the tenant is gone.
    expect(rows.map((row) => row.municipalityId)).toEqual([null]);
  });
});

describe("listApplicableFeatureFlags", () => {
  it("returns the global default and the tenant's override, global first", async () => {
    const sanRoque = await insertMunicipality(SAN_ROQUE);

    await db.insert(featureFlags).values([
      { key: "household_registry", environment: "test", enabled: false },
      {
        key: "household_registry",
        municipalityId: sanRoque.id,
        environment: "test",
        enabled: true,
      },
    ]);

    const rows = await listApplicableFeatureFlags(contextFor(sanRoque.id), db, "test");

    expect(rows.map((row) => [row.municipalityId, row.enabled])).toEqual([
      [null, false],
      [sanRoque.id, true],
    ]);
  });

  it("returns no other tenant's rows (CODING_STANDARDS 1.2)", async () => {
    const sanRoque = await insertMunicipality(SAN_ROQUE);
    const exampleCity = await insertMunicipality(EXAMPLE_CITY);

    await db.insert(featureFlags).values([
      { key: "new_dashboard", environment: "test", enabled: false },
      {
        key: "new_dashboard",
        municipalityId: exampleCity.id,
        environment: "test",
        enabled: true,
      },
    ]);

    const rows = await listApplicableFeatureFlags(contextFor(sanRoque.id), db, "test");

    // The other tenant's override is invisible; only the default it inherits
    // comes back, and the enabled row stays with the tenant that owns it.
    expect(rows.map((row) => row.municipalityId)).toEqual([null]);
    expect(rows.every((row) => row.enabled === false)).toBe(true);
  });

  it("returns one environment's rows only (§30)", async () => {
    const sanRoque = await insertMunicipality(SAN_ROQUE);

    await db.insert(featureFlags).values([
      { key: "advanced_reports", environment: "test", enabled: false },
      { key: "advanced_reports", environment: "production", enabled: true },
      {
        key: "advanced_reports",
        municipalityId: sanRoque.id,
        environment: "production",
        enabled: true,
      },
    ]);

    const rows = await listApplicableFeatureFlags(contextFor(sanRoque.id), db, "test");

    expect(rows.map((row) => row.environment)).toEqual(["test"]);
    expect(rows[0]!.enabled).toBe(false);
  });

  it("orders by key, so the layers of each flag arrive together", async () => {
    const sanRoque = await insertMunicipality(SAN_ROQUE);

    await db.insert(featureFlags).values([
      { key: "new_dashboard", environment: "test", enabled: false },
      { key: "bulk_import", environment: "test", enabled: false },
      {
        key: "bulk_import",
        municipalityId: sanRoque.id,
        environment: "test",
        enabled: true,
      },
    ]);

    const rows = await listApplicableFeatureFlags(contextFor(sanRoque.id), db, "test");

    expect(rows.map((row) => row.key)).toEqual([
      "bulk_import",
      "bulk_import",
      "new_dashboard",
    ]);
  });

  it("returns nothing for a tenant with no configured flag at all", async () => {
    const sanRoque = await insertMunicipality(SAN_ROQUE);

    expect(await listApplicableFeatureFlags(contextFor(sanRoque.id), db, "test")).toEqual([]);
  });
});

describe("findApplicableFeatureFlag", () => {
  it("narrows to one key, global first", async () => {
    const sanRoque = await insertMunicipality(SAN_ROQUE);

    await db.insert(featureFlags).values([
      { key: "bulk_import", environment: "test", enabled: false },
      { key: "advanced_reports", environment: "test", enabled: false },
      {
        key: "bulk_import",
        municipalityId: sanRoque.id,
        environment: "test",
        enabled: true,
        config: { maxImportRows: 5000 },
      },
    ]);

    const rows = await findApplicableFeatureFlag(
      contextFor(sanRoque.id),
      db,
      "test",
      "bulk_import",
    );

    expect(rows.map((row) => [row.municipalityId, row.enabled, row.config])).toEqual([
      [null, false, null],
      [sanRoque.id, true, { maxImportRows: 5000 }],
    ]);
  });

  it("returns nothing for a key nobody has configured (§35 then applies)", async () => {
    const sanRoque = await insertMunicipality(SAN_ROQUE);

    await db
      .insert(featureFlags)
      .values({ key: "bulk_import", environment: "test", enabled: true });

    expect(
      await findApplicableFeatureFlag(contextFor(sanRoque.id), db, "test", "retired_flag"),
    ).toEqual([]);
  });

  it("does not return another tenant's override of the same key", async () => {
    const sanRoque = await insertMunicipality(SAN_ROQUE);
    const exampleCity = await insertMunicipality(EXAMPLE_CITY);

    await db.insert(featureFlags).values({
      key: "bulk_import",
      municipalityId: exampleCity.id,
      environment: "test",
      enabled: true,
    });

    expect(
      await findApplicableFeatureFlag(contextFor(sanRoque.id), db, "test", "bulk_import"),
    ).toEqual([]);

    // The row is there; it just is not this tenant's.
    const owned = await db.query.featureFlags.findMany({
      where: and(eq(featureFlags.key, "bulk_import"), isNull(featureFlags.municipalityId)),
    });

    expect(owned).toEqual([]);
  });
});
