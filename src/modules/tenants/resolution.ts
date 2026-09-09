import { and, eq } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { municipalities, municipalityBranding, municipalityDomains } from "@/db/schema";
import { type HostnameConfig, resolveHostname } from "@/lib/tenant/hostname";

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

/**
 * The tenant's stored palette, as nullable as the columns it comes from
 * (§17, §19).
 *
 * The palette alone so far: it is what the root layout needs to emit tokens
 * during server rendering (§64.1), and it is deliberately the *stored* hex
 * rather than anything derived — conversion and validation happen in
 * `@/modules/branding` at emission, in one place (story 14). The rest of the
 * branding row — the application name, the logo, the favicon — joins this type
 * in the tickets that render them.
 *
 * Structurally `BrandPalette` from `@/modules/branding/token-declarations`,
 * and not an import of it: the resolver describes a row, the branding module
 * describes what it accepts, and the two agreeing is what makes the palette
 * usable rather than a coupling either one needs.
 */
export type TenantBranding = {
  primaryColor: string | null;
  secondaryColor: string | null;
  accentColor: string | null;
};

/** The tenant a request is served as. */
export type Tenant = {
  municipalityId: string;
  name: string;
  /**
   * The Clerk Organization backing this tenant (§16), which session resolution
   * reconciles the session's active organization against (§20,
   * CODING_STANDARDS 1.7). Nullable because the column is: a municipality is
   * created in two systems (ADR-0005), and a row that resolves without an
   * organization has nothing to reconcile against, so the request is refused
   * rather than served.
   */
  clerkOrgId: string | null;
  /** The normalized hostname it resolved from, and the key it was found by. */
  hostname: string;
  /**
   * The palette to render as, read in the same lookup so a branded page costs
   * no second round trip and needs no client-side fetch (§64.1).
   *
   * `null` means no branding row at all, which is where a municipality starts
   * (story 12) and is not a failure: the platform theme covers it. A row whose
   * colours are all null is reported as itself rather than flattened to
   * `null`, because "not configured yet" and "nothing to configure" are
   * different answers to the branding editor even though the layout treats
   * them the same.
   */
  branding: TenantBranding | null;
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
 * municipality is `ACTIVE`. A `PROVISIONING` municipality has no Clerk
 * organization yet and nothing behind it to serve (ADR-0005), and an
 * `ARCHIVED` one has been withdrawn (§57, ticket #30) — its rows are all still
 * there, because archiving deletes nothing (CODING_STANDARDS 4.5, §47), and
 * they are reached through §21.4's platform surface rather than by serving the
 * hostname as a live tenant. An unverified custom domain is a hostname
 * somebody claimed, not one they proved (PRD §8.3).
 *
 * Both exclusions are the same answer to a caller, `UNKNOWN_HOSTNAME`: which
 * state a municipality is in is not something an unauthenticated visitor on
 * its hostname is told (CODING_STANDARDS 7.2, §15).
 */
async function findTenantByHostname(
  db: SchemaDatabase,
  hostname: string,
): Promise<Tenant | undefined> {
  const [row] = await db
    .select({
      municipalityId: municipalities.id,
      name: municipalities.name,
      clerkOrgId: municipalities.clerkOrgId,
      hostname: municipalityDomains.hostname,
      // Selected so an existing row with no colours is distinguishable from no
      // row at all: a left join reports both as three nulls.
      brandingId: municipalityBranding.id,
      primaryColor: municipalityBranding.primaryColor,
      secondaryColor: municipalityBranding.secondaryColor,
      accentColor: municipalityBranding.accentColor,
    })
    .from(municipalityDomains)
    .innerJoin(municipalities, eq(municipalities.id, municipalityDomains.municipalityId))
    // Left, not inner: a municipality with no branding row still resolves and
    // still serves — it renders the platform theme (§64.1, story 12).
    .leftJoin(
      municipalityBranding,
      eq(municipalityBranding.municipalityId, municipalities.id),
    )
    .where(
      and(
        eq(municipalityDomains.hostname, hostname),
        eq(municipalityDomains.isActive, true),
        eq(municipalityDomains.isVerified, true),
        eq(municipalities.status, "ACTIVE"),
      ),
    )
    .limit(1);

  if (!row) {
    return undefined;
  }

  const { brandingId, primaryColor, secondaryColor, accentColor, ...tenant } = row;

  return {
    ...tenant,
    branding: brandingId ? { primaryColor, secondaryColor, accentColor } : null,
  };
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
  // Classified first, so a malformed host and a reserved subdomain never
  // reach the database at all (`RESERVED_SLUGS`), and the hostname the lookup
  // is keyed by is the one the classifier normalized.
  const classified = resolveHostname(host, config);

  if (!classified) {
    return { kind: "NO_TENANT", reason: "MALFORMED_HOSTNAME", hostname: null };
  }

  if (classified.kind === "PLATFORM") {
    return { kind: "PLATFORM" };
  }

  const { hostname } = classified;
  const tenant = await findTenantByHostname(db, hostname);

  return tenant
    ? { kind: "TENANT", tenant }
    : { kind: "NO_TENANT", reason: "UNKNOWN_HOSTNAME", hostname };
}
