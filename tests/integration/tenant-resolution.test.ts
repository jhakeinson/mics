import { sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import {
  type NewMunicipality,
  type NewMunicipalityDomain,
  auditLogs,
  municipalities,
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
