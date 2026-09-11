/**
 * Which Clerk organization backs which municipality, decided without either
 * system present (CODING_STANDARDS 8.1). `scripts/db-link-org.mts` adds the
 * two reads and the update.
 *
 * This exists because of what `seed.ts` deliberately does not do. The demo
 * municipalities are seeded `ACTIVE` with a null `clerk_org_id` — the seed
 * never reaches out to Clerk — and a membership webhook resolves its tenant by
 * that column. So a freshly seeded database answers every
 * `organizationMembership.*` delivery with `UNCLAIMED_ORGANIZATION`: a correct
 * answer, a 404, and useless. Per-worktree dev databases
 * (`scripts/setup-worktree.sh`) made that the normal state of every worker
 * rather than a thing one developer met once.
 *
 * **It is a development fixture, not ADR-0005's provisioning.** Provisioning
 * creates an organization for a municipality that has none and moves the row
 * `PROVISIONING -> ACTIVE` in one transaction with an audit entry
 * (`src/modules/municipalities/provisioning.ts`). This adopts an organization
 * that already exists, for rows that are already `ACTIVE`, with no actor to
 * attribute the change to. Those are different operations, so this one does not
 * borrow the other's seam.
 *
 * The join is the **name**, and the alternatives are worse rather than
 * unconsidered: `clerk_org_id` is the thing being established, and a
 * MICS-provisioned organization's slug carries the municipality id of whichever
 * database provisioned it — a different id in every freshly seeded one, since
 * the seed mints `uuidV7` per row. The name is what a human reads in both
 * systems, and an exact match is narrow enough that the ambiguous case below is
 * a refusal rather than a guess.
 */

export type LinkableMunicipality = {
  readonly id: string;
  readonly name: string;
  readonly clerkOrgId: string | null;
};

/** As much of a Clerk organization as the join needs. */
export type LinkableOrganization = {
  readonly id: string;
  readonly name: string;
};

export type LinkStep = {
  readonly municipalityId: string;
  readonly municipalityName: string;
  readonly clerkOrgId: string;
};

/**
 * Everything this cannot decide on its own. Each names the municipality rather
 * than only the condition, because the automatic run considers every row and a
 * notice that said "ambiguous" alone would not say ambiguous *where*.
 */
export type LinkNotice =
  | { readonly kind: "NO_SUCH_MUNICIPALITY"; readonly municipalityId: string }
  | { readonly kind: "NO_SUCH_ORGANIZATION"; readonly clerkOrgId: string }
  | {
      readonly kind: "ALREADY_LINKED";
      readonly municipalityName: string;
      readonly clerkOrgId: string;
      /** False when the column points at an organization the instance does not have. */
      readonly presentInInstance: boolean;
    }
  | { readonly kind: "NO_ORGANIZATION_NAMED"; readonly municipalityName: string }
  | {
      readonly kind: "AMBIGUOUS_NAME";
      readonly municipalityName: string;
      readonly clerkOrgIds: readonly string[];
    }
  | {
      readonly kind: "ORGANIZATION_ALREADY_CLAIMED";
      readonly municipalityName: string;
      readonly clerkOrgId: string;
      readonly claimedBy: string;
    };

export type LinkPlan = {
  readonly steps: readonly LinkStep[];
  readonly notices: readonly LinkNotice[];
};

export type LinkTarget = {
  readonly municipalityId: string;
  readonly clerkOrgId: string;
};

/**
 * The links to write.
 *
 * `target` names one pairing explicitly and skips the name join entirely —
 * the escape hatch for a demo tenant no organization is named after, and for a
 * municipality renamed on one side only. It narrows the rows considered as
 * well, so an explicit run reports on the row it was asked about and stays
 * silent about the others.
 *
 * Idempotent by construction: a row that already carries a `clerk_org_id`
 * produces a notice and never a step, so a re-run after a successful one plans
 * nothing. That matters more than it reads — `setup-worktree.sh` is itself
 * idempotent and calls this every time.
 */
export function planOrganizationLinks(
  municipalities: readonly LinkableMunicipality[],
  organizations: readonly LinkableOrganization[],
  target?: LinkTarget,
): LinkPlan {
  const notices: LinkNotice[] = [];
  const steps: LinkStep[] = [];

  const considered =
    target === undefined
      ? municipalities
      : municipalities.filter((municipality) => municipality.id === target.municipalityId);

  if (target !== undefined && considered.length === 0) {
    return {
      steps: [],
      notices: [{ kind: "NO_SUCH_MUNICIPALITY", municipalityId: target.municipalityId }],
    };
  }

  if (target !== undefined && !organizations.some(({ id }) => id === target.clerkOrgId)) {
    // Refused rather than written. `clerk_org_id` is only useful if a delivery
    // can arrive carrying it, and one for an organization this instance does
    // not have never will — so an unchecked write here would produce a row
    // that looks linked and behaves exactly like an unlinked one.
    return {
      steps: [],
      notices: [{ kind: "NO_SUCH_ORGANIZATION", clerkOrgId: target.clerkOrgId }],
    };
  }

  /*
    Claims held before this run, so the uniqueness refusal below is about the
    database's state rather than the plan's. `clerk_org_id` is unique (§16, §91:
    one organization is one municipality), and `claimed` also grows as steps are
    planned — two municipalities sharing a name would otherwise both plan the
    same organization and the second update would fail on the constraint
    instead of being reported.
  */
  const claimed = new Map<string, string>();

  for (const municipality of municipalities) {
    if (municipality.clerkOrgId !== null) claimed.set(municipality.clerkOrgId, municipality.name);
  }

  for (const municipality of considered) {
    if (municipality.clerkOrgId !== null) {
      notices.push({
        kind: "ALREADY_LINKED",
        municipalityName: municipality.name,
        clerkOrgId: municipality.clerkOrgId,
        presentInInstance: organizations.some(({ id }) => id === municipality.clerkOrgId),
      });
      continue;
    }

    const matches =
      target === undefined
        ? organizations.filter((organization) => organization.name === municipality.name)
        : organizations.filter((organization) => organization.id === target.clerkOrgId);

    if (matches.length === 0) {
      notices.push({ kind: "NO_ORGANIZATION_NAMED", municipalityName: municipality.name });
      continue;
    }

    if (matches.length > 1) {
      notices.push({
        kind: "AMBIGUOUS_NAME",
        municipalityName: municipality.name,
        clerkOrgIds: matches.map(({ id }) => id),
      });
      continue;
    }

    const [organization] = matches;
    const holder = claimed.get(organization.id);

    if (holder !== undefined) {
      notices.push({
        kind: "ORGANIZATION_ALREADY_CLAIMED",
        municipalityName: municipality.name,
        clerkOrgId: organization.id,
        claimedBy: holder,
      });
      continue;
    }

    claimed.set(organization.id, municipality.name);
    steps.push({
      municipalityId: municipality.id,
      municipalityName: municipality.name,
      clerkOrgId: organization.id,
    });
  }

  return { steps, notices };
}
