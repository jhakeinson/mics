import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, expect, it } from "vitest";

import {
  barangays,
  featureFlags,
  municipalities,
  municipalityBranding,
  municipalityDomains,
  systemSettings,
} from "@/db/schema";
import {
  BRANDED_DEMO_MUNICIPALITIES,
  DEMO_BARANGAY_COUNT,
  DEMO_CUSTOM_DOMAIN,
  DEMO_MUNICIPALITIES,
  demoBarangays,
  PLATFORM_FEATURE_FLAGS,
  PLATFORM_SETTINGS,
  seed,
} from "@/db/seed";
import { FEATURE_FLAG_ENVIRONMENTS } from "@/lib/feature-flags/environment";
import { FEATURE_FLAG_KEYS } from "@/lib/feature-flags/registry";
import { DEFAULT_DUPLICATE_SCORING } from "@/modules/duplicates/configuration";
import { DUPLICATE_SIGNALS } from "@/modules/duplicates/contract";
import {
  duplicateWeightSetting,
  DUPLICATE_NAME_SIMILARITY_FLOOR_SETTING,
  DUPLICATE_SCORING_SETTINGS,
  DUPLICATE_THRESHOLD_SETTING,
} from "@/modules/duplicates/scoring-settings";
import { uuidV7Timestamp } from "@/lib/utils/uuid";

import { closeClient, testDb } from "../helpers/db";

const db = testDb();

/**
 * Every domain row the seed writes: one platform subdomain per demo tenant,
 * plus the custom domain a tenant may carry (#142's `DEMO_CUSTOM_DOMAIN`).
 */
const SEEDED_DOMAIN_COUNT = DEMO_MUNICIPALITIES.reduce(
  (count, demo) => count + (demo.customDomain === undefined ? 1 : 2),
  0,
);

function snapshot() {
  return db.query.systemSettings.findMany({
    orderBy: asc(systemSettings.key),
  });
}

function tenantSnapshot() {
  return db.query.municipalities.findMany({
    orderBy: asc(municipalities.psgcCode),
  });
}

function barangaySnapshot() {
  return db.query.barangays.findMany({
    orderBy: [asc(barangays.municipalityId), asc(barangays.name)],
  });
}

function flagSnapshot() {
  return db.query.featureFlags.findMany({
    orderBy: [asc(featureFlags.key), asc(featureFlags.environment)],
  });
}

beforeEach(async () => {
  await db.execute(
    sql`truncate table ${systemSettings}, ${municipalities}, ${featureFlags} cascade`,
  );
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
  const firstTenants = await tenantSnapshot();
  const firstFlags = await flagSnapshot();
  const firstBarangays = await barangaySnapshot();

  const result = await seed(db);

  expect(result).toEqual({
    systemSettings: { inserted: 0, unchanged: PLATFORM_SETTINGS.length },
    featureFlags: { inserted: 0, unchanged: PLATFORM_FEATURE_FLAGS.length },
    municipalities: { inserted: 0, unchanged: DEMO_MUNICIPALITIES.length },
    municipalityDomains: { inserted: 0, unchanged: SEEDED_DOMAIN_COUNT },
    municipalityBranding: {
      inserted: 0,
      unchanged: BRANDED_DEMO_MUNICIPALITIES.length,
    },
    barangays: {
      inserted: 0,
      unchanged: DEMO_BARANGAY_COUNT * DEMO_MUNICIPALITIES.length,
    },
  });
  expect(await snapshot()).toEqual(first);
  expect(await tenantSnapshot()).toEqual(firstTenants);
  expect(await flagSnapshot()).toEqual(firstFlags);
  expect(await barangaySnapshot()).toEqual(firstBarangays);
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

it("seeds §42's duplicate scoring, one row per tunable number (#98)", async () => {
  await seed(db);

  const rows = await snapshot();
  const values = Object.fromEntries(rows.map((row) => [row.key, row.value]));

  expect(values[DUPLICATE_THRESHOLD_SETTING]).toBe(DEFAULT_DUPLICATE_SCORING.threshold);
  expect(values[DUPLICATE_NAME_SIMILARITY_FLOOR_SETTING]).toBe(
    DEFAULT_DUPLICATE_SCORING.nameSimilarityFloor,
  );

  for (const signal of DUPLICATE_SIGNALS) {
    expect(values[duplicateWeightSetting(signal)]).toBe(
      DEFAULT_DUPLICATE_SCORING.weights[signal],
    );
  }

  // Every row belongs to no municipality: this is the layer a tenant inherits,
  // and the write half is refused it (§29).
  expect(
    rows.filter((row) => DUPLICATE_SCORING_SETTINGS.includes(row.key)).every(
      (row) => row.municipalityId === null,
    ),
  ).toBe(true);
});

it("creates the demo municipalities with UUID v7 ids", async () => {
  const result = await seed(db);

  expect(result.municipalities).toEqual({
    inserted: DEMO_MUNICIPALITIES.length,
    unchanged: 0,
  });

  const tenants = await tenantSnapshot();

  expect(tenants.map((tenant) => tenant.name)).toEqual(
    [...DEMO_MUNICIPALITIES]
      .sort((a, b) => a.municipality.psgcCode.localeCompare(b.municipality.psgcCode))
      .map((demo) => demo.municipality.name),
  );
  expect(tenants.every((tenant) => uuidV7Timestamp(tenant.id) !== null)).toBe(true);
});

it("gives each demo municipality its own platform subdomain", async () => {
  await seed(db);

  const domains = await db.query.municipalityDomains.findMany({
    where: eq(municipalityDomains.domainType, "PLATFORM_SUBDOMAIN"),
    orderBy: asc(municipalityDomains.hostname),
  });

  expect(domains.map((domain) => domain.hostname)).toEqual(
    DEMO_MUNICIPALITIES.map((demo) => demo.domain.hostname).sort(),
  );
  // Distinct tenants, so a resolution test can prove isolation (§79, §80).
  expect(new Set(domains.map((domain) => domain.municipalityId)).size).toBe(
    DEMO_MUNICIPALITIES.length,
  );
  // A PROVISIONING municipality resolves to no tenant (ADR-0005), and the demo
  // data exists to be resolved.
  const tenants = await tenantSnapshot();
  expect(tenants.every((tenant) => tenant.status === "ACTIVE")).toBe(true);
});

it("gives San Roque a verified, active custom domain the resolver serves (#142)", async () => {
  await seed(db);

  const [row] = await db
    .select()
    .from(municipalityDomains)
    .where(eq(municipalityDomains.hostname, DEMO_CUSTOM_DOMAIN.hostname));
  const sanRoque = await db.query.municipalities.findFirst({
    where: eq(municipalities.psgcCode, DEMO_MUNICIPALITIES[0]!.municipality.psgcCode),
  });

  expect(row).toMatchObject({
    municipalityId: sanRoque!.id,
    domainType: "CUSTOM_DOMAIN",
    status: "ACTIVE",
    // The two columns `findTenantByHostname` reads, both true — and not the
    // primary, so the subdomain stays the address invitations are built from.
    isVerified: true,
    isActive: true,
    isPrimary: false,
    removedAt: null,
  });
  expect(row!.verifiedAt).not.toBeNull();
  expect(row!.verificationToken).not.toBeNull();
});

it("gives each branded demo municipality a branding row for Phase 3", async () => {
  await seed(db);

  const branding = await db.query.municipalityBranding.findMany({
    orderBy: asc(municipalityBranding.municipalityId),
  });

  expect(branding).toHaveLength(BRANDED_DEMO_MUNICIPALITIES.length);
  expect(branding.every((row) => row.appName !== null)).toBe(true);
});

// #38: the header, the tab icon and the two administrator-controlled lines are
// only demoable — and only assertable in the browser suite — against seeded
// rows that carry them, because the uploads that will write the two asset
// columns are #41.
it("gives each branded demo municipality a logo, a favicon and its two lines", async () => {
  await seed(db);

  const branding = await db.query.municipalityBranding.findMany({
    orderBy: asc(municipalityBranding.municipalityId),
  });

  for (const row of branding) {
    expect(row.logoUrl).toMatch(/^\/brand\//);
    expect(row.faviconUrl).toMatch(/^\/brand\//);
    expect(row.headerText).not.toBeNull();
    expect(row.footerText).not.toBeNull();
  }
});

// Story 12: the demo data has to include the state a municipality starts in,
// because "renders the platform theme rather than unstyled markup" is only
// demonstrable against a tenant that has no palette (§64.1). Asserted here so
// the fixture the browser suite depends on cannot quietly acquire one.
it("leaves the unbranded demo municipality without a branding row", async () => {
  await seed(db);

  const unbranded = DEMO_MUNICIPALITIES.filter((demo) => demo.branding === undefined);

  expect(unbranded).toHaveLength(1);

  const [tenant] = await db
    .select({ id: municipalities.id })
    .from(municipalities)
    .where(eq(municipalities.psgcCode, unbranded[0]!.municipality.psgcCode));

  const branding = await db.query.municipalityBranding.findMany({
    where: eq(municipalityBranding.municipalityId, tenant!.id),
  });

  expect(branding).toHaveLength(0);
});

it("does not overwrite an administrator's rename of a demo municipality", async () => {
  await seed(db);
  await db
    .update(municipalities)
    .set({ name: "Municipality of San Roque (renamed)" })
    .where(eq(municipalities.psgcCode, DEMO_MUNICIPALITIES[0]!.municipality.psgcCode));

  await seed(db);

  const renamed = await db.query.municipalities.findFirst({
    where: eq(municipalities.psgcCode, DEMO_MUNICIPALITIES[0]!.municipality.psgcCode),
  });

  expect(renamed?.name).toBe("Municipality of San Roque (renamed)");
});

it("adds no second hostname after an administrator renames one", async () => {
  await seed(db);
  await db
    .update(municipalityDomains)
    .set({ hostname: "sanroque.gov.ph", domainType: "CUSTOM_DOMAIN" })
    .where(eq(municipalityDomains.hostname, DEMO_MUNICIPALITIES[0]!.domain.hostname));

  const result = await seed(db);

  expect(result.municipalityDomains).toEqual({
    inserted: 0,
    unchanged: SEEDED_DOMAIN_COUNT,
  });

  const domains = await db.query.municipalityDomains.findMany({
    orderBy: asc(municipalityDomains.hostname),
  });

  // Both sides through the same comparator: the query orders by SQL `asc` and
  // this by JavaScript's default sort, which agree on these hostnames and are
  // not guaranteed to agree on a hostname somebody adds later.
  expect(domains.map((domain) => domain.hostname).sort()).toEqual(
    [
      ...DEMO_MUNICIPALITIES.slice(1).map((demo) => demo.domain.hostname),
      ...DEMO_MUNICIPALITIES.flatMap((demo) =>
        demo.customDomain === undefined ? [] : [demo.customDomain.hostname],
      ),
      "sanroque.gov.ph",
    ].sort(),
  );
});

// #48: the five §88 flags have to exist as rows before anything can evaluate
// them, and they have to exist off — a seed that switched a capability on
// would be the accident CODING_STANDARDS 5.2 is about.
it("seeds a global default row for every §88 flag, in every environment", async () => {
  const result = await seed(db);

  expect(result.featureFlags).toEqual({
    inserted: PLATFORM_FEATURE_FLAGS.length,
    unchanged: 0,
  });

  const rows = await flagSnapshot();

  expect(rows).toHaveLength(FEATURE_FLAG_KEYS.length * FEATURE_FLAG_ENVIRONMENTS.length);
  expect([...new Set(rows.map((row) => row.key))].sort()).toEqual(
    [...FEATURE_FLAG_KEYS].sort(),
  );
  expect([...new Set(rows.map((row) => row.environment))].sort()).toEqual(
    [...FEATURE_FLAG_ENVIRONMENTS].sort(),
  );
});

it("seeds every flag globally off, belonging to no municipality (§29)", async () => {
  await seed(db);

  const rows = await flagSnapshot();

  expect(rows.every((row) => row.enabled === false)).toBe(true);
  expect(rows.every((row) => row.municipalityId === null)).toBe(true);
  expect(rows.every((row) => row.config === null)).toBe(true);
});

it("does not switch a flag an administrator enabled back off (§36)", async () => {
  await seed(db);
  await db
    .update(featureFlags)
    .set({ enabled: true })
    .where(eq(featureFlags.key, "household_registry"));

  await seed(db);

  const rows = await db.query.featureFlags.findMany({
    where: eq(featureFlags.key, "household_registry"),
  });

  expect(rows).toHaveLength(FEATURE_FLAG_ENVIRONMENTS.length);
  expect(rows.every((row) => row.enabled)).toBe(true);
});

afterAll(async () => {
  await closeClient(db);
});

/**
 * #57: the demo data has to carry the same barangay name in more than one
 * municipality, because §60's constraint is only demonstrable against a fixture
 * that would fail under a table-wide unique index. A seed that gave each tenant
 * distinct names would pass identically either way (ADR-0015).
 */
it("gives every demo municipality the same barangay names (§55, §60)", async () => {
  const result = await seed(db);

  expect(result.barangays).toEqual({
    inserted: DEMO_BARANGAY_COUNT * DEMO_MUNICIPALITIES.length,
    unchanged: 0,
  });

  const rows = await barangaySnapshot();
  const rosters = new Map<string, string[]>();

  for (const row of rows) {
    rosters.set(row.municipalityId, [...(rosters.get(row.municipalityId) ?? []), row.name]);
  }

  expect(rosters.size).toBe(DEMO_MUNICIPALITIES.length);

  // Every municipality's roster is the same set of names, so the same name
  // exists in all three tenants at once.
  for (const roster of rosters.values()) {
    expect(roster).toEqual([...rosters.values()][0]);
  }

  // And each barangay's PSGC code is still distinct across the whole fixture,
  // which is the contrast the demo data is built to show: the name repeats
  // across municipalities, the national identifier does not.
  expect(new Set(rows.map((row) => row.psgcCode)).size).toBe(rows.length);
});

it("seeds a deactivated barangay, because that state has to be servable (§47)", async () => {
  await seed(db);

  const rows = await barangaySnapshot();
  const inactive = rows.filter((row) => row.status === "INACTIVE");

  expect(inactive.length).toBe(DEMO_MUNICIPALITIES.length);
  expect(rows.length).toBeGreaterThan(inactive.length);
});

it("does not reactivate a barangay an administrator reactivated", async () => {
  await seed(db);

  const [deactivated] = await db
    .select({ id: barangays.id })
    .from(barangays)
    .where(eq(barangays.status, "INACTIVE"))
    .limit(1);

  await db.update(barangays).set({ status: "ACTIVE" }).where(eq(barangays.id, deactivated!.id));

  await seed(db);

  const [after] = await db
    .select({ status: barangays.status })
    .from(barangays)
    .where(eq(barangays.id, deactivated!.id));

  // The seed re-recognizes the row by §60's natural key and leaves it exactly
  // as it is, for the reason it leaves an edited setting alone.
  expect(after!.status).toBe("ACTIVE");
});

it("stays re-runnable after an administrator renames a demo barangay", async () => {
  // The case an arbitrated `onConflictDoNothing` would break: the renamed row
  // no longer matches on `(municipality_id, name)` but still holds its
  // `psgc_code`, so the re-run meets the *other* unique constraint. Untargeted,
  // it is left alone and no duplicate appears.
  await seed(db);

  const [renamed] = await db
    .select({ id: barangays.id, psgcCode: barangays.psgcCode })
    .from(barangays)
    .limit(1);

  await db
    .update(barangays)
    .set({ name: "Renamed by an administrator" })
    .where(eq(barangays.id, renamed!.id));

  const before = await barangaySnapshot();

  await expect(seed(db)).resolves.toBeDefined();

  const after = await barangaySnapshot();

  // Same rows, and the rename survived: re-seeding is not a way to undo one.
  expect(after).toEqual(before);
  expect(after.filter((row) => row.psgcCode === renamed!.psgcCode)).toHaveLength(1);
});

it("derives each barangay PSGC code from its municipality's", async () => {
  // The property the fixture relies on for uniqueness, asserted rather than
  // trusted: the municipality codes are distinct, so the barangay codes are.
  for (const demo of DEMO_MUNICIPALITIES) {
    for (const barangay of demoBarangays(demo.municipality.psgcCode)) {
      expect(barangay.psgcCode).toMatch(/^\d{10}$/);
      expect(barangay.psgcCode!.slice(0, -3)).toBe(demo.municipality.psgcCode.slice(0, -3));
    }
  }
});
