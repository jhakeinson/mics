import { clerkClient } from "@clerk/nextjs/server";

/**
 * The Clerk half of ADR-0005: the Organization that backs a municipality
 * (PRD §16, §57).
 *
 * One seam, so the second system a municipality lives in is reached from
 * exactly one file — the same shape `src/modules/auth/super-admin.ts` uses for
 * the platform grant, and the reason `tests/unit/clerk-sdk-boundary.test.ts`
 * pins the list of files allowed to import the SDK at all.
 */

/**
 * The prefix a MICS-provisioned organization's slug carries, so an
 * organization created by this platform is recognisable in the Clerk
 * dashboard beside one created by hand.
 */
export const ORGANIZATION_SLUG_PREFIX = "mics-";

/**
 * The Clerk metadata key tying an organization back to its municipality. The
 * membership webhooks (§16.3) resolve the tenant by `clerk_org_id`, so this is
 * a convenience for an operator reading Clerk, not a second source of truth.
 */
export const MUNICIPALITY_ID_METADATA_KEY = "micsMunicipalityId";

/**
 * The organization's slug, derived from the municipality's id and nothing else.
 *
 * Derived, and therefore deterministic, because that is what makes ADR-0005's
 * retry safe: a retry re-derives the same slug, finds the organization a
 * previous attempt created, and adopts it instead of creating a second one.
 * The id rather than the name, because §57 requires tenant identity to be
 * independent of the name — a municipality that renames itself must not
 * thereby acquire a new organization.
 */
export function municipalityOrganizationSlug(municipalityId: string): string {
  return `${ORGANIZATION_SLUG_PREFIX}${municipalityId}`;
}

/** Clerk's answer for a slug that names no organization. */
function isNotFound(thrown: unknown): boolean {
  return (
    typeof thrown === "object" &&
    thrown !== null &&
    (thrown as { status?: unknown }).status === 404
  );
}

export type MunicipalityOrganization = {
  clerkOrgId: string;
  /** False when a previous provisioning attempt had already created it. */
  created: boolean;
};

/**
 * The organization for a municipality, creating it only if the derived slug
 * names none yet.
 *
 * Look-up first, unconditionally, and that is the whole retry story: the case
 * this guards is an attempt that created the organization and then failed to
 * record it, which leaves Clerk holding a row MICS does not know about. A
 * retry that went straight to `createOrganization` would leave the first one
 * orphaned for good.
 *
 * No `createdBy`: whoever creates an organization through Clerk becomes its
 * administrator, and a super administrator is deliberately not a member of
 * every tenant (§21.4, §20.2). The municipality's first users arrive by
 * invitation (§56.1).
 */
export async function ensureMunicipalityOrganization(municipality: {
  id: string;
  name: string;
}): Promise<MunicipalityOrganization> {
  const client = await clerkClient();
  const slug = municipalityOrganizationSlug(municipality.id);

  try {
    const existing = await client.organizations.getOrganization({ slug });

    return { clerkOrgId: existing.id, created: false };
  } catch (thrown) {
    // Only "no such organization" falls through to the create. A rate limit or
    // an expired secret must not be read as absence, or a retry would create a
    // duplicate the moment Clerk had a bad minute (CODING_STANDARDS 2.1).
    if (!isNotFound(thrown)) {
      throw thrown;
    }
  }

  const created = await client.organizations.createOrganization({
    name: municipality.name,
    slug,
    publicMetadata: { [MUNICIPALITY_ID_METADATA_KEY]: municipality.id },
  });

  return { clerkOrgId: created.id, created: true };
}
