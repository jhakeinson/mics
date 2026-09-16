import { sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import {
  type NewMunicipality,
  type NewMunicipalityDomain,
  auditLogs,
  domainStatusFor,
  municipalities,
  municipalityBranding,
  municipalityDomains,
} from "@/db/schema";
import type { HostnameConfig } from "@/lib/tenant/hostname";
import { resolveTenant } from "@/modules/tenants/resolution";

import { closeClient, testDb } from "../helpers/db";

/**
 * The database half of tenant resolution (PRD §13).
 *
 * It lives here rather than in `tests/unit` because it queries Postgres, and
 * because the misses it has to prove — an inactive row, an unverified row, a
 * `PROVISIONING` municipality — are rows, not branches of a pure function.
 */
const db = testDb();

const config: HostnameConfig = {
  platformHostnames: ["localhost:3000", "mics.example.com"],
  rootDomain: "mics.example.com",
};

/** The same classification on a `.localhost` root, which PRD §10 requires. */
const localConfig: HostnameConfig = {
  platformHostnames: ["localhost:3000"],
  rootDomain: "localhost",
};

const SAN_ROQUE: NewMunicipality = {
  name: "Municipality of San Roque",
  province: "Northern Samar",
  region: "Region VIII (Eastern Visayas)",
  status: "ACTIVE",
};

async function insertTenant(
  municipality: Partial<NewMunicipality>,
  domain: Omit<NewMunicipalityDomain, "municipalityId">,
) {
  const [row] = await db
    .insert(municipalities)
    .values({ ...SAN_ROQUE, ...municipality })
    .returning({ id: municipalities.id });

  await db.insert(municipalityDomains).values({ ...domain, municipalityId: row!.id });

  return row!.id;
}

/** An active, verified platform subdomain — the shape that must resolve. */
function subdomain(
  hostname: string,
  overrides: Partial<NewMunicipalityDomain> = {},
): Omit<NewMunicipalityDomain, "municipalityId"> {
  return {
    hostname,
    domainType: "PLATFORM_SUBDOMAIN",
    isPrimary: true,
    isVerified: true,
    isActive: true,
    // Derived from the booleans rather than stated, so an override that flips
    // one of them cannot leave the row disagreeing with itself (#137).
    status: domainStatusFor({
      isVerified: overrides.isVerified ?? true,
      isActive: overrides.isActive ?? true,
    }),
    ...overrides,
  };
}

beforeEach(async () => {
  await db.execute(sql`truncate table ${municipalities}, ${auditLogs} cascade`);
});

afterAll(async () => {
  await closeClient(db);
});

describe("a hostname that names a tenant", () => {
  it("resolves a platform subdomain to its municipality", async () => {
    const id = await insertTenant({}, subdomain("sanroque.mics.example.com"));

    await expect(resolveTenant(db, "sanroque.mics.example.com", config)).resolves.toEqual({
      kind: "TENANT",
      tenant: {
        municipalityId: id,
        name: "Municipality of San Roque",
        // Carried since #26: session resolution reconciles the session's
        // active organization against it (§20, CODING_STANDARDS 1.7).
        clerkOrgId: null,
        hostname: "sanroque.mics.example.com",
        // Carried since #37: the palette reaches the root layout with the
        // tenant rather than through a second lookup (§64.1).
        branding: null,
      },
    });
  });

  it("resolves each of two hostnames to its own municipality", async () => {
    // One tenant cannot show isolation: the assertion worth making is that the
    // other hostname is the other tenant, not merely that both resolve.
    const sanRoque = await insertTenant({}, subdomain("sanroque.localhost"));
    const exampleCity = await insertTenant(
      { name: "City of Example", psgcCode: "0410510000" },
      subdomain("examplecity.localhost"),
    );

    const first = await resolveTenant(db, "sanroque.localhost:3000", localConfig);
    const second = await resolveTenant(db, "examplecity.localhost:3000", localConfig);

    expect(first.kind === "TENANT" && first.tenant.municipalityId).toBe(sanRoque);
    expect(second.kind === "TENANT" && second.tenant.municipalityId).toBe(exampleCity);
  });

  it("resolves a .localhost subdomain exactly as a production one (PRD §10)", async () => {
    await insertTenant({}, subdomain("sanroque.localhost"));
    await insertTenant(
      { psgcCode: "0484822000" },
      subdomain("sanroque.mics.example.com", { isPrimary: false }),
    );

    const local = await resolveTenant(db, "sanroque.localhost:3000", localConfig);
    const production = await resolveTenant(db, "sanroque.mics.example.com", config);

    expect(local.kind).toBe("TENANT");
    expect(production.kind).toBe("TENANT");
  });

  it("resolves a verified custom domain", async () => {
    const id = await insertTenant(
      {},
      subdomain("mis.sanroque.gov.ph", { domainType: "CUSTOM_DOMAIN" }),
    );

    const resolution = await resolveTenant(db, "mis.sanroque.gov.ph", config);

    expect(resolution).toEqual({
      kind: "TENANT",
      tenant: {
        municipalityId: id,
        name: "Municipality of San Roque",
        clerkOrgId: null,
        hostname: "mis.sanroque.gov.ph",
        branding: null,
      },
    });
  });

  it("ignores the port and the case the hostname arrived in", async () => {
    await insertTenant({}, subdomain("sanroque.mics.example.com"));

    await expect(
      resolveTenant(db, "SanRoque.Mics.Example.Com:8443", config),
    ).resolves.toMatchObject({ kind: "TENANT" });
  });
});

describe("the branding that travels with the tenant (#37, #38, §64.1)", () => {
  const PALETTE = {
    primaryColor: "#1d4ed8",
    secondaryColor: "#0f172a",
    accentColor: "#0e7490",
  } as const;

  /** The rest of the identity, which the chrome renders (§17, §18, #38). */
  const CHROME = {
    appName: "San Roque Municipal Information System",
    logoUrl: "/brand/san-roque-logo.svg",
    faviconUrl: "/brand/san-roque-favicon.svg",
    headerText: "Serving the people of San Roque",
    footerText: "Local Government Unit of San Roque",
  } as const;

  const EMPTY_BRANDING = {
    appName: null,
    logoUrl: null,
    faviconUrl: null,
    headerText: null,
    footerText: null,
    primaryColor: null,
    secondaryColor: null,
    accentColor: null,
  } as const;

  it("carries the tenant's palette", async () => {
    const id = await insertTenant({}, subdomain("sanroque.mics.example.com"));
    await db.insert(municipalityBranding).values({ ...PALETTE, municipalityId: id });

    const resolution = await resolveTenant(db, "sanroque.mics.example.com", config);

    expect(resolution.kind === "TENANT" && resolution.tenant.branding).toEqual({
      ...EMPTY_BRANDING,
      ...PALETTE,
    });
  });

  // The chrome travels in the same lookup as the palette, and for the same
  // reason: the header, the document title and the favicon are decided during
  // the render the layout is already doing (§64.1, #38).
  it("carries the name, the assets and the administrator's two lines", async () => {
    const id = await insertTenant({}, subdomain("sanroque.mics.example.com"));
    await db
      .insert(municipalityBranding)
      .values({ ...PALETTE, ...CHROME, municipalityId: id });

    const resolution = await resolveTenant(db, "sanroque.mics.example.com", config);

    expect(resolution.kind === "TENANT" && resolution.tenant.branding).toEqual({
      ...PALETTE,
      ...CHROME,
    });
  });

  // Story 12: the absent row is the state a municipality starts in, and the
  // difference between "no branding" and "branding with no colours" is not one
  // the layout acts on — both are the platform theme. It is reported honestly
  // all the same, so the branding editor can tell an administrator whether
  // there is anything to edit.
  it("reports no branding at all when the row is absent", async () => {
    await insertTenant({}, subdomain("sanroque.mics.example.com"));

    const resolution = await resolveTenant(db, "sanroque.mics.example.com", config);

    expect(resolution.kind === "TENANT" && resolution.tenant.branding).toBeNull();
  });

  it("reports an empty palette when the row exists but holds no colours", async () => {
    const id = await insertTenant({}, subdomain("sanroque.mics.example.com"));
    await db
      .insert(municipalityBranding)
      .values({ municipalityId: id, appName: "San Roque MIS" });

    const resolution = await resolveTenant(db, "sanroque.mics.example.com", config);

    expect(resolution.kind === "TENANT" && resolution.tenant.branding).toEqual({
      ...EMPTY_BRANDING,
      appName: "San Roque MIS",
    });
  });

  // The acceptance criterion, asserted rather than reviewed: branding arrives
  // in the lookup that resolves the tenant, so a branded page costs no extra
  // round trip and needs no client-side fetch (§64.1).
  it("costs no query beyond the one that resolves the tenant", async () => {
    const id = await insertTenant({}, subdomain("sanroque.mics.example.com"));
    await db.insert(municipalityBranding).values({ ...PALETTE, municipalityId: id });

    let queries = 0;
    const counted = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "select" || property === "query" || property === "execute") {
          queries += 1;
        }

        return Reflect.get(target, property, receiver);
      },
    }) as typeof db;

    const resolution = await resolveTenant(counted, "sanroque.mics.example.com", config);

    expect(resolution.kind).toBe("TENANT");
    expect(queries).toBe(1);
  });

  it("does not hand one municipality's palette to another's hostname", async () => {
    const sanRoque = await insertTenant({}, subdomain("sanroque.localhost"));
    const exampleCity = await insertTenant(
      { name: "City of Example", psgcCode: "0410510000" },
      subdomain("examplecity.localhost"),
    );

    await db
      .insert(municipalityBranding)
      .values({ ...PALETTE, municipalityId: sanRoque });
    await db.insert(municipalityBranding).values({
      primaryColor: "#166533",
      secondaryColor: "#052e16",
      accentColor: "#b4530a",
      municipalityId: exampleCity,
    });

    const first = await resolveTenant(db, "sanroque.localhost:3000", localConfig);
    const second = await resolveTenant(db, "examplecity.localhost:3000", localConfig);

    expect(first.kind === "TENANT" && first.tenant.branding?.primaryColor).toBe("#1d4ed8");
    expect(second.kind === "TENANT" && second.tenant.branding?.primaryColor).toBe(
      "#166533",
    );
  });
});

describe("a hostname that names no tenant", () => {
  it("does not resolve an unknown hostname", async () => {
    await expect(resolveTenant(db, "nowhere.mics.example.com", config)).resolves.toEqual({
      kind: "NO_TENANT",
      reason: "UNKNOWN_HOSTNAME",
      hostname: "nowhere.mics.example.com",
    });
  });

  it("does not resolve a PROVISIONING municipality (ADR-0005)", async () => {
    await insertTenant(
      { status: "PROVISIONING", clerkOrgId: null },
      subdomain("sanroque.mics.example.com"),
    );

    await expect(
      resolveTenant(db, "sanroque.mics.example.com", config),
    ).resolves.toMatchObject({ kind: "NO_TENANT", reason: "UNKNOWN_HOSTNAME" });
  });

  it("does not resolve an inactive domain row", async () => {
    await insertTenant(
      {},
      subdomain("sanroque.mics.example.com", { isActive: false }),
    );

    await expect(
      resolveTenant(db, "sanroque.mics.example.com", config),
    ).resolves.toMatchObject({ kind: "NO_TENANT", reason: "UNKNOWN_HOSTNAME" });
  });

  it("does not resolve an unverified domain row (PRD §8.3)", async () => {
    await insertTenant(
      {},
      subdomain("mis.sanroque.gov.ph", {
        domainType: "CUSTOM_DOMAIN",
        isVerified: false,
      }),
    );

    await expect(
      resolveTenant(db, "mis.sanroque.gov.ph", config),
    ).resolves.toMatchObject({ kind: "NO_TENANT", reason: "UNKNOWN_HOSTNAME" });
  });

  it.each([undefined, null, "", "not a host", "http://sanroque.mics.example.com"])(
    "reports the malformed host %p without a hostname",
    async (host) => {
      await expect(resolveTenant(db, host, config)).resolves.toEqual({
        kind: "NO_TENANT",
        reason: "MALFORMED_HOSTNAME",
        hostname: null,
      });
    },
  );

  it("refuses a reserved subdomain even when a row claims it", async () => {
    // The row exists and is perfectly valid; the slug is not allowed to be a
    // tenant, so the classification wins and the lookup never happens.
    await insertTenant({}, subdomain("admin.mics.example.com"));

    await expect(
      resolveTenant(db, "admin.mics.example.com", config),
    ).resolves.toEqual({ kind: "PLATFORM" });
  });
});

describe("the platform's own hostname", () => {
  it("resolves to the platform, not to a failure (PRD §20.2)", async () => {
    await expect(resolveTenant(db, "mics.example.com", config)).resolves.toEqual({
      kind: "PLATFORM",
    });
    await expect(resolveTenant(db, "localhost:3000", localConfig)).resolves.toEqual({
      kind: "PLATFORM",
    });
  });

  it("never reads the database for it", async () => {
    // A tenant may not claim the platform hostname, so a row that somehow
    // does must not be able to take the platform domain over.
    await insertTenant({}, subdomain("mics.example.com"));

    await expect(resolveTenant(db, "mics.example.com", config)).resolves.toEqual({
      kind: "PLATFORM",
    });
  });
});
