import { and, eq } from "drizzle-orm";

import { FEATURE_FLAG_ENVIRONMENTS } from "@/lib/feature-flags/environment";
import { FEATURE_FLAGS, FEATURE_FLAG_KEYS } from "@/lib/feature-flags/registry";
import { DEFAULT_DUPLICATE_SCORING } from "@/modules/duplicates/configuration";
import { duplicateScoringSeeds } from "@/modules/duplicates/scoring-settings";

import type { SchemaDatabase } from "./client";
import {
  type NewBarangay,
  type NewFeatureFlag,
  type NewMunicipality,
  type NewMunicipalityBranding,
  type NewMunicipalityDomain,
  type NewSystemSetting,
  barangays,
  featureFlags,
  municipalities,
  municipalityBranding,
  DOMAIN_STATUS_BOOLEANS,
  municipalityDomains,
  systemSettings,
} from "./schema";

/**
 * Platform defaults for `system_settings`: PRD §40's classification thresholds
 * and §42's duplicate scoring. Each later phase appends its own rows, and the
 * command stays the single entry point for bootstrapping a database.
 *
 * Every row here has a null `municipality_id`, which is what makes it a
 * platform *default* rather than anybody's configuration (#75): a
 * municipality with no row of its own inherits it, and #76's administrator
 * writes a row beside it rather than editing this one.
 *
 * These duplicate `RESIDENT_MINOR_MAX_AGE` / `RESIDENT_SENIOR_MIN_AGE` in
 * `serverEnv()` on purpose, and the row wins — `thresholds.ts` reads the
 * municipality's row, then this one, then the environment. The env vars stay
 * as the answer for a deployment whose database has not been seeded, which is
 * a real state: the application boots before `pnpm db:seed` has ever run.
 *
 * §42's rows duplicate `DEFAULT_DUPLICATE_SCORING` for the same reason and
 * resolve in the same order — the municipality's row, then this one, then the
 * compiled-in number (#98). Re-running the command is still idempotent with
 * them: the conflict target below is #75's constraint, which every row here
 * carries a null `municipality_id` against.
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
  // §42's cutoff, its name floor and one row per signal (#98). Built from the
  // compiled-in configuration rather than written out here, so the numbers and
  // the arguments for them stay in the one file that holds both
  // (`@/modules/duplicates/configuration`) and no key is spelled twice — the
  // write half seeds a municipality's own rows through the same function.
  ...duplicateScoringSeeds(DEFAULT_DUPLICATE_SCORING),
];

/**
 * The platform-wide default row for every declared flag, in every environment
 * (PRD §29, §88).
 *
 * A row with no `municipalityId` is the global one: it belongs to no
 * municipality and is the default a tenant with no override inherits.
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
    FEATURE_FLAG_KEYS.map((key) => ({
      key,
      environment,
      enabled: FEATURE_FLAGS[key].defaultEnabled,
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
  /**
   * A `CUSTOM_DOMAIN` already verified and serving, beside the platform
   * subdomain (#142). Optional, and carried by one tenant only: it exists so
   * the browser can prove a custom domain serves its municipality exactly as
   * the subdomain does — see `DEMO_CUSTOM_DOMAIN`.
   */
  customDomain?: Omit<NewMunicipalityDomain, "municipalityId">;
  branding?: Omit<NewMunicipalityBranding, "municipalityId">;
};

/**
 * San Roque's seeded custom domain (#142, criterion 10).
 *
 * **Under `.test`, which RFC 2606 reserves and no registry will ever
 * delegate**, so the name can never collide with a real municipality's
 * address and nothing outside this machine can ever resolve it. That is also
 * why it is not a `.localhost` name: `resolveHostname` classifies everything
 * under the root domain as `PLATFORM_SUBDOMAIN` (or `PLATFORM`), so a
 * `.localhost` hostname can never be the `CUSTOM_DOMAIN` case this row exists
 * to exercise. The browser reaches it through Chromium's
 * `--host-resolver-rules` (`playwright.config.ts`); `docs/runbooks/e2e.md`
 * says how to reach it by hand.
 *
 * **Seeded `ACTIVE`, not driven there**, deliberately. The real path proves the
 * zone with a TXT lookup at `_vercel.<hostname>`, and a reserved name has no
 * zone anybody can publish into — so no run, local or nightly, could reach
 * `ACTIVE` through it. The row is therefore written in the state a passing
 * verify and #139's no-op provider would have left it in: the booleans from
 * `DOMAIN_STATUS_BOOLEANS.ACTIVE`, a `verified_at`, and a token, because every
 * `CUSTOM_DOMAIN` row carries one (#137). The token is a fixed fixture value
 * and proves nothing about any real zone.
 *
 * Not primary: the subdomain stays the address invitations are composed from,
 * so seeding this row changes nothing about any other journey.
 */
export const DEMO_CUSTOM_DOMAIN = {
  hostname: "portal.sanroque.test",
  domainType: "CUSTOM_DOMAIN",
  isPrimary: false,
  status: "ACTIVE",
  ...DOMAIN_STATUS_BOOLEANS.ACTIVE,
  verifiedAt: new Date("2026-01-01T00:00:00.000Z"),
  verificationToken: "seeded-demo-token-not-a-real-zone-proof",
} as const satisfies Omit<NewMunicipalityDomain, "municipalityId">;

/**
 * The barangays every demo municipality gets (§55) — the same names in each,
 * which is the whole point.
 *
 * "Barangay 1" and "Poblacion" are names almost every municipality in the
 * country uses, so seeding them into all three tenants is what makes §60's
 * constraint demonstrable rather than asserted: the same name coexists across
 * municipalities, and only a second one *inside* a municipality is refused. A
 * fixture that gave each tenant distinct names would pass identically under a
 * table-wide unique index, which is the bug §60 exists to prevent (ADR-0015).
 *
 * One of them is seeded `INACTIVE`, because a merged or renamed unit that still
 * holds its history is a state the platform has to serve and not a gap in the
 * fixture (§47) — a roster with no deactivated row cannot show that
 * deactivation retains anything.
 */
const DEMO_BARANGAYS: readonly {
  readonly name: string;
  /**
   * The last three digits of the barangay's PSGC code. A barangay's national
   * code is its municipality's with these in place of its trailing zeroes, so
   * deriving it gives every demo barangay a distinct code — across
   * municipalities as well as within one, which the table does not require but
   * real PSGC codes have — without a table of literals to keep in step.
   */
  readonly psgcSuffix: string;
  readonly status?: NewBarangay["status"];
  readonly address: string;
  readonly contactInformation: string;
}[] = [
  {
    name: "Barangay 1",
    psgcSuffix: "001",
    address: "Barangay Hall, Rizal Street",
    contactInformation: "barangay1@example.gov.ph",
  },
  {
    name: "Poblacion",
    psgcSuffix: "002",
    address: "Barangay Hall, Municipal Plaza",
    contactInformation: "poblacion@example.gov.ph",
  },
  {
    name: "San Isidro",
    psgcSuffix: "003",
    address: "Barangay Hall, San Isidro Road",
    contactInformation: "sanisidro@example.gov.ph",
  },
  {
    name: "Bagong Silang",
    psgcSuffix: "004",
    // Merged into Poblacion: it accepts no new records, and every record
    // already attributed to it stays where it is (§47).
    status: "INACTIVE",
    address: "Barangay Hall, Bagong Silang",
    contactInformation: "bagongsilang@example.gov.ph",
  },
];

/** How many barangay rows the seed writes per municipality. */
export const DEMO_BARANGAY_COUNT = DEMO_BARANGAYS.length;

/** One municipality's barangays, each PSGC code built from the municipality's own. */
export function demoBarangays(
  municipalityPsgcCode: string,
): Omit<NewBarangay, "municipalityId">[] {
  return DEMO_BARANGAYS.map(({ psgcSuffix, ...barangay }) => ({
    ...barangay,
    psgcCode: `${municipalityPsgcCode.slice(0, -psgcSuffix.length)}${psgcSuffix}`,
  }));
}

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
      // Named rather than defaulted, because the column has no default (#137):
      // a seeded platform subdomain is verified and serving, so it is `ACTIVE`,
      // and `DOMAIN_STATUS_BOOLEANS` is the agreement it is holding to.
      status: "ACTIVE",
    },
    customDomain: DEMO_CUSTOM_DOMAIN,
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
      // Named rather than defaulted, because the column has no default (#137):
      // a seeded platform subdomain is verified and serving, so it is `ACTIVE`,
      // and `DOMAIN_STATUS_BOOLEANS` is the agreement it is holding to.
      status: "ACTIVE",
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
      // Named rather than defaulted, because the column has no default (#137):
      // a seeded platform subdomain is verified and serving, so it is `ACTIVE`,
      // and `DOMAIN_STATUS_BOOLEANS` is the agreement it is holding to.
      status: "ACTIVE",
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
  barangays: SeedCounts;
};

/**
 * Whether each of one demo tenant's rows was inserted or already there.
 * `branding` is `null` for a tenant that declares none — neither inserted nor
 * unchanged, because there was never a row to count.
 */
type DemoMunicipalityCounts = {
  municipality: boolean;
  domain: boolean;
  /** `null` for a tenant that declares no custom domain, as `branding` is. */
  customDomain: boolean | null;
  branding: boolean | null;
  /** One flag per barangay, because they are counted as rows and not as a tenant. */
  barangays: boolean[];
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
    // The conflict target is #75's constraint, which is `NULLS NOT DISTINCT`
    // — without that, the null `municipality_id` on every row above would not
    // conflict with itself and each re-run would insert a second platform
    // default for every key.
    .onConflictDoNothing({
      target: [systemSettings.municipalityId, systemSettings.key],
    })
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

  // Recognized by its hostname, which is unique across the table (§60): an
  // existing row — this tenant's from an earlier run, or anybody's — is left
  // exactly as it is, including a state an administrator moved it to.
  const insertedCustomDomain = demo.customDomain
    ? await tx
        .insert(municipalityDomains)
        .values({ ...demo.customDomain, municipalityId })
        .onConflictDoNothing({ target: municipalityDomains.hostname })
        .returning({ id: municipalityDomains.id })
    : undefined;

  const insertedBranding = demo.branding
    ? await tx
        .insert(municipalityBranding)
        .values({ ...demo.branding, municipalityId })
        .onConflictDoNothing({ target: municipalityBranding.municipalityId })
        .returning({ id: municipalityBranding.id })
    : undefined;

  /**
   * `onConflictDoNothing` with no target, unlike every other insert in this
   * file, and the difference matters: the table has two unique constraints and
   * either can be the one a re-run meets. An administrator who renamed a demo
   * barangay leaves a row that no longer matches on `(municipality_id, name)`
   * but still holds its `psgc_code` — targeting one constraint would make the
   * other a unique violation, and `pnpm db:seed` would stop being re-runnable
   * against exactly the database somebody had been working in. Untargeted, the
   * row is left alone whichever of its two identities matched, and no duplicate
   * appears either way.
   *
   * Nothing about an existing row is re-asserted, including its status: a
   * barangay an administrator reactivated must not be pushed back to `INACTIVE`
   * by a re-seed, for the reason the feature-flag defaults are left alone.
   */
  const insertedBarangays = await tx
    .insert(barangays)
    .values(
      demoBarangays(demo.municipality.psgcCode).map((barangay) => ({
        ...barangay,
        municipalityId,
      })),
    )
    .onConflictDoNothing()
    .returning({ name: barangays.name });

  const insertedNames = new Set(insertedBarangays.map((row) => row.name));

  return {
    municipality: insertedMunicipality !== undefined,
    domain: insertedDomain.length > 0,
    customDomain: insertedCustomDomain === undefined ? null : insertedCustomDomain.length > 0,
    branding: insertedBranding === undefined ? null : insertedBranding.length > 0,
    barangays: DEMO_BARANGAYS.map((barangay) => insertedNames.has(barangay.name)),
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
    municipalityDomains: tally(
      demo.flatMap((counts) =>
        counts.customDomain === null ? [counts.domain] : [counts.domain, counts.customDomain],
      ),
    ),
    municipalityBranding: tally(
      demo.map((counts) => counts.branding).filter((counted) => counted !== null),
    ),
    barangays: tally(demo.flatMap((counts) => counts.barangays)),
  };
}
