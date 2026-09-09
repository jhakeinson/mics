import { and, eq, ne } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { type DomainType, municipalities, municipalityDomains } from "@/db/schema";
import {
  type HostnameConfig,
  normalizeHostname,
  resolveHostname,
} from "@/lib/tenant/hostname";

/**
 * Turning a hostname into a tenant (PRD §13).
 *
 * The hostname is the only authority (PRD §14, CODING_STANDARDS 1.1), so this
 * takes one and nothing else: no municipality id from a query string, a body
 * or a client header takes part. It is the database half of the resolution —
 * the pure classification lives in `@/lib/tenant/hostname` — and the
 * request-scoped accessor that wires it to the current request lives in
 * `./current-tenant`.
 */

/** The tenant a request is served as. */
export type Tenant = {
  municipalityId: string;
  name: string;
  /** The normalized hostname it resolved from, for logs and canonical URLs. */
  hostname: string;
  domainType: DomainType;
};

/** Why a request has no tenant, when it has none. */
export type NoTenantReason =
  /** The Host header was not a usable hostname (CODING_STANDARDS 2.1). */
  | "MALFORMED_HOSTNAME"
  /** No active, verified domain row for a non-provisioning municipality. */
  | "UNKNOWN_HOSTNAME";

export type TenantResolution =
  | { kind: "TENANT"; tenant: Tenant }
  /**
   * The platform's own hostname or a reserved subdomain (PRD §8.1). There is
   * legitimately no tenant here (§20.2), so this is not a failure and does not
   * 404.
   */
  | { kind: "PLATFORM" }
  | { kind: "NO_TENANT"; reason: NoTenantReason; hostname: string | null };

/**
 * The one lookup tenant resolution performs.
 *
 * A row only names a tenant when it is active and verified and its
 * municipality is past `PROVISIONING`: a half-created municipality has no
 * Clerk organization yet and nothing behind it to serve (ADR-0005). An
 * unverified custom domain is a hostname somebody claimed, not one they proved
 * (PRD §8.3).
 *
 * `ARCHIVED` still resolves, deliberately: an archived tenant's data is
 * retained (CODING_STANDARDS 4.5) and §21.4's platform administrator has to be
 * able to reach it. Refusing it is a separate decision from this one.
 */
async function findTenantByHostname(
  db: SchemaDatabase,
  hostname: string,
): Promise<Tenant | undefined> {
  const [row] = await db
    .select({
      municipalityId: municipalities.id,
      name: municipalities.name,
      hostname: municipalityDomains.hostname,
      domainType: municipalityDomains.domainType,
    })
    .from(municipalityDomains)
    .innerJoin(municipalities, eq(municipalities.id, municipalityDomains.municipalityId))
    .where(
      and(
        eq(municipalityDomains.hostname, hostname),
        eq(municipalityDomains.isActive, true),
        eq(municipalityDomains.isVerified, true),
        ne(municipalities.status, "PROVISIONING"),
      ),
    )
    .limit(1);

  return row;
}

/**
 * Resolves `host` — a raw Host header value — to a tenant, the platform, or
 * nothing.
 *
 * Takes its database and its hostname configuration as arguments (ADR-0002),
 * so an integration test drives it against the local Postgres without a
 * request and without an environment.
 *
 * A `.localhost` subdomain resolves exactly as a production subdomain does
 * (PRD §10): both are one lookup by the full normalized hostname, which is the
 * form `municipality_domains.hostname` stores.
 */
export async function resolveTenant(
  db: SchemaDatabase,
  host: string | null | undefined,
  config: HostnameConfig,
): Promise<TenantResolution> {
  const hostname = normalizeHostname(host);

  if (!hostname) {
    return { kind: "NO_TENANT", reason: "MALFORMED_HOSTNAME", hostname: null };
  }

  // Classified first, so a reserved subdomain never reaches the database even
  // if a municipality has somehow claimed the row (`RESERVED_SLUGS`).
  const classified = resolveHostname(hostname, config);

  if (!classified) {
    // Unreachable in practice — `hostname` is already normalized, so the
    // classifier cannot reject it. Failing closed rather than falling through
    // to the platform page keeps a future disagreement between the two a miss.
    return { kind: "NO_TENANT", reason: "MALFORMED_HOSTNAME", hostname };
  }

  if (classified.kind === "PLATFORM") {
    return { kind: "PLATFORM" };
  }

  const tenant = await findTenantByHostname(db, hostname);

  return tenant
    ? { kind: "TENANT", tenant }
    : { kind: "NO_TENANT", reason: "UNKNOWN_HOSTNAME", hostname };
}
