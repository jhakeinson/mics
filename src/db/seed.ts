import { and, eq } from "drizzle-orm";

import { FEATURE_FLAG_ENVIRONMENTS } from "@/lib/feature-flags/environment";
import { FEATURE_FLAG_DEFINITIONS } from "@/lib/feature-flags/registry";

import type { SchemaDatabase } from "./client";
import {
  type NewFeatureFlag,
  type NewMunicipality,
  type NewMunicipalityBranding,
  type NewMunicipalityDomain,
  type NewSystemSetting,
  featureFlags,
  municipalities,
  municipalityBranding,
  municipalityDomains,
  systemSettings,
} from "./schema";

/**
 * Platform defaults for `system_settings`. Only PRD §40's classification
 * thresholds live here so far; each later phase appends its own rows, and the
 * command stays the single entry point for bootstrapping a database.
 *
 * These duplicate `RESIDENT_MINOR_MAX_AGE` / `RESIDENT_SENIOR_MIN_AGE` in
 * `serverEnv()` on purpose, and the row wins: the env vars configure the app
 * before a database exists, while Phase 6 reads the row and layers
 * per-municipality overrides on it. The env vars retire when it does.
 */
export const PLATFORM_SETTINGS: readonly NewSystemSetting[] = [
  {
    key: "resident.minor_max_age",
    value: 17,
    description: "Oldest age still classified as a minor (PRD §40).",
  },
  {
    key: "resident.senior_min_age",
    value: 60,
    description: "Youngest age classified as a senior citizen (PRD §40).",
  },
];

/**
 * The platform-wide default row for every declared flag, in every environment
 * (PRD §29, §88).
 *
 * `municipalityId` is absent, which is what makes the row global: it belongs
 * to no municipality and is the default a tenant with no override inherits.
 * `enabled` comes from the registry, where every flag's safe default is
 * `false` (CODING_STANDARDS 5.2), so the seed cannot switch a capability on by
 * accident — and the five flags §88 asks for exist as rows to be switched on
 * deliberately.
 *
 * One row per environment rather than per the environment this seed happens to
 * run in. The row is what §35's evaluation reads, and reading it must not
 * depend on which `FEATURE_FLAG_ENVIRONMENT` the process that seeded the
 * database was configured with — a database seeded by a `development` shell
 * and then browsed by a `preview` deployment would otherwise have no default
 * at all for the environment doing the reading.
 */
export const PLATFORM_FEATURE_FLAGS: readonly NewFeatureFlag[] =
  FEATURE_FLAG_ENVIRONMENTS.flatMap((environment) =>
    FEATURE_FLAG_DEFINITIONS.map((definition) => ({
      key: definition.key,
      environment,
      enabled: definition.defaultEnabled,
    })),
  );

/**
 * A demo tenant: the municipality, the hostname it answers on, and its
 * branding. `psgcCode` is the natural key the seed re-recognizes the row by, so
 * every demo municipality must carry one.
 *
 * `branding` is optional because an absent branding row is a state the
 * platform has to serve, not a gap in the fixture: it is where every
 * municipality starts, and it must render the platform theme rather than
 * unstyled markup (§64.1, story 12).
 */
type DemoMunicipality = {
  municipality: NewMunicipality & { psgcCode: string };
  domain: Omit<NewMunicipalityDomain, "municipalityId">;
  branding?: Omit<NewMunicipalityBranding, "municipalityId">;
};

/**
 * Three demo tenants, so local work can prove isolation rather than assume it:
 * a single tenant cannot show that a query filtered by the wrong municipality
 * returns nothing (§79, §80).
 *
 * Both hostnames are `.localhost` subdomains of the development root domain, so
 * `resolveHostname` classifies them as PLATFORM_SUBDOMAIN (§8.2) and the
 * browser resolves them without an /etc/hosts entry.
 *
 * They are seeded `ACTIVE` with no `clerkOrgId`: the seed does not reach out to
 * Clerk, and ADR-0005's `PROVISIONING` state resolves to no tenant, which would
 * make the demo data unreachable. A ticket that needs a real organization
 * attaches one to these rows.
 */
export const DEMO_MUNICIPALITIES: readonly DemoMunicipality[] = [
  {
    municipality: {
      name: "Municipality of San Roque",
      province: "Northern Samar",
      region: "Region VIII (Eastern Visayas)",
      psgcCode: "0484822000",
      status: "ACTIVE",
    },
    domain: {
      hostname: "sanroque.localhost",
      domainType: "PLATFORM_SUBDOMAIN",
      isPrimary: true,
      isVerified: true,
      isActive: true,
    },
    branding: {
      appName: "San Roque Municipal Information System",
      // Served from `public/brand`, not from blob storage: the uploads that
      // will write these columns are #41, and the render has to be demoable
      // before they exist. A root-relative path is one of the two shapes
      // `brandAssetUrl` accepts, so the seed exercises the same validation an
      // uploaded URL will (#38, CODING_STANDARDS 2.3).
      logoUrl: "/brand/san-roque-logo.svg",
      faviconUrl: "/brand/san-roque-favicon.svg",
      primaryColor: "#1d4ed8",
      secondaryColor: "#0f172a",
      accentColor: "#0e7490",
      headerText: "Municipality of San Roque",
      footerText: "Local Government Unit of San Roque",
    },
  },
  {
    municipality: {
      name: "City of Example",
      province: "Batangas",
      region: "Region IV-A (CALABARZON)",
      psgcCode: "0410510000",
      status: "ACTIVE",
    },
    domain: {
      hostname: "examplecity.localhost",
      domainType: "PLATFORM_SUBDOMAIN",
      isPrimary: true,
      isVerified: true,
      isActive: true,
    },
    branding: {
      appName: "Example City Information System",
      logoUrl: "/brand/example-city-logo.svg",
      faviconUrl: "/brand/example-city-favicon.svg",
      primaryColor: "#166533",
      secondaryColor: "#052e16",
      accentColor: "#b4530a",
      headerText: "City of Example",
      footerText: "City Government of Example",
    },
  },
  {
    // The third tenant carries no branding row on purpose. Two branded
    // municipalities show that the hostname decides the palette; this one
    // shows that a municipality which has not configured one yet still gets a
    // usable page — the platform theme — rather than unstyled markup (§64.1,
    // story 12). It is the state every tenant is created in.
    municipality: {
      name: "Municipality of Plainview",
      province: "Nueva Ecija",
      region: "Region III (Central Luzon)",
      psgcCode: "0304914000",
      status: "ACTIVE",
    },
    domain: {
      hostname: "plainview.localhost",
      domainType: "PLATFORM_SUBDOMAIN",
      isPrimary: true,
      isVerified: true,
      isActive: true,
    },
  },
];

/** The demo tenants that carry a palette, which is not all of them. */
export const BRANDED_DEMO_MUNICIPALITIES = DEMO_MUNICIPALITIES.filter(
  (demo) => demo.branding !== undefined,
);

/**
 * The one that does not, which story 12 is about.
 *
 * Throws at module load rather than resolving to `undefined`, so removing the
 * unbranded tenant breaks every suite that browses it instead of quietly
 * turning its assertions into no-ops. It is a fixture the browser suite needs
 * to exist, not one it can do without.
 */
function unbrandedDemoMunicipality(): DemoMunicipality {
  const unbranded = DEMO_MUNICIPALITIES.filter((demo) => demo.branding === undefined);

  if (unbranded.length !== 1) {
    throw new Error(
      `Expected exactly one demo municipality with no branding row, found ${unbranded.length}`,
    );
  }

  return unbranded[0]!;
}

export const UNBRANDED_DEMO_MUNICIPALITY = unbrandedDemoMunicipality();

export type SeedCounts = {
  inserted: number;
  unchanged: number;
};

export type SeedResult = {
  systemSettings: SeedCounts;
  featureFlags: SeedCounts;
  municipalities: SeedCounts;
  municipalityDomains: SeedCounts;
  municipalityBranding: SeedCounts;
};

/**
 * Whether each of one demo tenant's rows was inserted or already there.
 * `branding` is `null` for a tenant that declares none — neither inserted nor
 * unchanged, because there was never a row to count.
 */
type DemoMunicipalityCounts = {
  municipality: boolean;
  domain: boolean;
  branding: boolean | null;
};

function tally(inserted: readonly boolean[]): SeedCounts {
  const count = inserted.filter(Boolean).length;

  return { inserted: count, unchanged: inserted.length - count };
}

/**
 * Idempotent: a key already present is left exactly as it is rather than reset
 * to its default. Settings are administrator-editable, so re-running the seed
 * on a live database must not silently revert a deliberate change.
 */
async function seedSystemSettings(db: SchemaDatabase): Promise<SeedCounts> {
  const inserted = await db
    .insert(systemSettings)
    .values([...PLATFORM_SETTINGS])
    .onConflictDoNothing({ target: systemSettings.key })
    .returning({ key: systemSettings.key });

  return {
    inserted: inserted.length,
    unchanged: PLATFORM_SETTINGS.length - inserted.length,
  };
}

/**
 * Idempotent for the reason the settings above are, and one that matters more:
 * a global default that had been switched on deliberately (§36) must not be
 * reset to off by a re-run. The conflict target is §28's unique constraint,
 * which is `NULLS NOT DISTINCT` — without that, a null `municipality_id`
 * would not conflict with itself and every re-run would insert a second
 * global row for every flag.
 *
 * A key that has left the registry keeps its row: the column stores text, and
 * removing configuration is a migration with an audit trail, not a side effect
 * of seeding (§37).
 */
async function seedFeatureFlags(db: SchemaDatabase): Promise<SeedCounts> {
  const inserted = await db
    .insert(featureFlags)
    .values([...PLATFORM_FEATURE_FLAGS])
    .onConflictDoNothing({
      target: [featureFlags.municipalityId, featureFlags.environment, featureFlags.key],
    })
    .returning({ key: featureFlags.key });

  return {
    inserted: inserted.length,
    unchanged: PLATFORM_FEATURE_FLAGS.length - inserted.length,
  };
}

/**
 * Idempotent the same way, and for the same reason: an administrator may have
 * renamed a demo municipality or changed its palette, and re-running the seed
 * must not undo that. Each row is recognized by its natural key —
 * `psgc_code`, `hostname`, `municipality_id` — never by a generated id, which
 * would differ on every run (ADR-0003).
 *
 * The ids are minted by Drizzle's `$defaultFn`, so the demo rows carry UUID v7
 * primary keys like every other row.
 *
 * One transaction per municipality: a tenant whose domain row failed to land
 * would resolve on no hostname at all, which is the same integrity argument as
 * CODING_STANDARDS 4.2 and needs the `node-postgres` driver (4.3).
 */
async function seedDemoMunicipality(
  tx: SchemaDatabase,
  demo: DemoMunicipality,
): Promise<DemoMunicipalityCounts> {
  const [insertedMunicipality] = await tx
    .insert(municipalities)
    .values(demo.municipality)
    .onConflictDoNothing({ target: municipalities.psgcCode })
    .returning({ id: municipalities.id });

  const municipalityId =
    insertedMunicipality?.id ??
    (
      await tx.query.municipalities.findFirst({
        columns: { id: true },
        where: eq(municipalities.psgcCode, demo.municipality.psgcCode),
      })
    )?.id;

  if (!municipalityId) {
    throw new Error(
      `Could not resolve the seeded municipality ${demo.municipality.psgcCode}`,
    );
  }

  // Recognized by "this tenant already has a primary hostname", not by the
  // seeded hostname: an administrator who renamed the demo tenant's hostname
  // would otherwise get a second domain row on every re-run.
  const existingDomain = await tx.query.municipalityDomains.findFirst({
    columns: { id: true },
    where: and(
      eq(municipalityDomains.municipalityId, municipalityId),
      eq(municipalityDomains.isPrimary, true),
    ),
  });

  const insertedDomain = existingDomain
    ? []
    : await tx
        .insert(municipalityDomains)
        .values({ ...demo.domain, municipalityId })
        // The hostname may already belong to another tenant (§60); the seed
        // does not take it from them.
        .onConflictDoNothing({ target: municipalityDomains.hostname })
        .returning({ id: municipalityDomains.id });

  const insertedBranding = demo.branding
    ? await tx
        .insert(municipalityBranding)
        .values({ ...demo.branding, municipalityId })
        .onConflictDoNothing({ target: municipalityBranding.municipalityId })
        .returning({ id: municipalityBranding.id })
    : undefined;

  return {
    municipality: insertedMunicipality !== undefined,
    domain: insertedDomain.length > 0,
    branding: insertedBranding === undefined ? null : insertedBranding.length > 0,
  };
}

export async function seed(db: SchemaDatabase): Promise<SeedResult> {
  const systemSettings = await seedSystemSettings(db);
  const flags = await seedFeatureFlags(db);
  const demo: DemoMunicipalityCounts[] = [];

  for (const municipality of DEMO_MUNICIPALITIES) {
    demo.push(await db.transaction((tx) => seedDemoMunicipality(tx, municipality)));
  }

  return {
    systemSettings,
    featureFlags: flags,
    municipalities: tally(demo.map((counts) => counts.municipality)),
    municipalityDomains: tally(demo.map((counts) => counts.domain)),
    municipalityBranding: tally(
      demo.map((counts) => counts.branding).filter((counted) => counted !== null),
    ),
  };
}
