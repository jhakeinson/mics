import { describe, expect, it } from "vitest";

import {
  planOrganizationLinks,
  type LinkableMunicipality,
  type LinkableOrganization,
} from "@/db/organization-link";

/**
 * The name join's decisions, tested with neither database nor instance present
 * (CODING_STANDARDS 8.1). `scripts/db-link-org.mts` adds only the two reads and
 * the update.
 */

function municipality(
  name: string,
  clerkOrgId: string | null = null,
  id = `mun_${name.toLowerCase().replace(/\W+/g, "_")}`,
): LinkableMunicipality {
  return { id, name, clerkOrgId };
}

function organization(name: string, id = `org_${name.toLowerCase().replace(/\W+/g, "_")}`): LinkableOrganization {
  return { id, name };
}

describe("planOrganizationLinks", () => {
  it("links a municipality to the organization sharing its name", () => {
    const plan = planOrganizationLinks(
      [municipality("Municipality of San Roque")],
      [organization("Municipality of San Roque"), organization("City of Example")],
    );

    expect(plan.steps).toEqual([
      {
        municipalityId: "mun_municipality_of_san_roque",
        municipalityName: "Municipality of San Roque",
        clerkOrgId: "org_municipality_of_san_roque",
      },
    ]);
    expect(plan.notices).toEqual([]);
  });

  it("matches exactly, so a near-miss is reported rather than guessed at", () => {
    const plan = planOrganizationLinks(
      [municipality("Municipality of San Roque")],
      [organization("San Roque")],
    );

    expect(plan.steps).toEqual([]);
    expect(plan.notices).toEqual([
      { kind: "NO_ORGANIZATION_NAMED", municipalityName: "Municipality of San Roque" },
    ]);
  });

  it("refuses a name two organizations answer to", () => {
    const plan = planOrganizationLinks(
      [municipality("City of Example")],
      [organization("City of Example", "org_a"), organization("City of Example", "org_b")],
    );

    expect(plan.steps).toEqual([]);
    expect(plan.notices).toEqual([
      {
        kind: "AMBIGUOUS_NAME",
        municipalityName: "City of Example",
        clerkOrgIds: ["org_a", "org_b"],
      },
    ]);
  });

  /* The property `setup-worktree.sh` depends on: it is itself idempotent. */
  it("plans nothing for a row that is already linked", () => {
    const plan = planOrganizationLinks(
      [municipality("City of Example", "org_city_of_example")],
      [organization("City of Example")],
    );

    expect(plan.steps).toEqual([]);
    expect(plan.notices).toEqual([
      {
        kind: "ALREADY_LINKED",
        municipalityName: "City of Example",
        clerkOrgId: "org_city_of_example",
        presentInInstance: true,
      },
    ]);
  });

  /*
    A column pointing at an organization the instance does not have looks linked
    and behaves exactly like an unlinked row: no delivery will ever carry that
    id. Worth saying out loud, because nothing else in the system will.
  */
  it("says when an existing link names an organization the instance does not have", () => {
    const plan = planOrganizationLinks(
      [municipality("City of Example", "org_from_another_instance")],
      [organization("City of Example")],
    );

    expect(plan.notices).toEqual([
      {
        kind: "ALREADY_LINKED",
        municipalityName: "City of Example",
        clerkOrgId: "org_from_another_instance",
        presentInInstance: false,
      },
    ]);
  });

  /* `clerk_org_id` is unique: one organization is one municipality (§16, §91). */
  it("will not give one organization to a second municipality", () => {
    const plan = planOrganizationLinks(
      [
        municipality("Twinned", "org_twinned", "mun_first"),
        municipality("Twinned", null, "mun_second"),
      ],
      [organization("Twinned")],
    );

    expect(plan.steps).toEqual([]);
    expect(plan.notices).toContainEqual({
      kind: "ORGANIZATION_ALREADY_CLAIMED",
      municipalityName: "Twinned",
      clerkOrgId: "org_twinned",
      claimedBy: "Twinned",
    });
  });

  it("will not plan the same organization twice within one run", () => {
    const plan = planOrganizationLinks(
      [municipality("Twinned", null, "mun_first"), municipality("Twinned", null, "mun_second")],
      [organization("Twinned")],
    );

    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0].municipalityId).toBe("mun_first");
    expect(plan.notices).toContainEqual({
      kind: "ORGANIZATION_ALREADY_CLAIMED",
      municipalityName: "Twinned",
      clerkOrgId: "org_twinned",
      claimedBy: "Twinned",
    });
  });

  describe("with an explicit pairing", () => {
    const rows = [
      municipality("Municipality of Plainview", null, "mun_plainview"),
      municipality("City of Example", null, "mun_example"),
    ];
    const instance = [organization("City of Example", "org_example")];

    it("skips the name join entirely", () => {
      const plan = planOrganizationLinks(rows, instance, {
        municipalityId: "mun_plainview",
        clerkOrgId: "org_example",
      });

      expect(plan.steps).toEqual([
        {
          municipalityId: "mun_plainview",
          municipalityName: "Municipality of Plainview",
          clerkOrgId: "org_example",
        },
      ]);
    });

    /* An explicit run reports on the row it was asked about and no other. */
    it("says nothing about the rows it was not asked about", () => {
      const plan = planOrganizationLinks(rows, instance, {
        municipalityId: "mun_plainview",
        clerkOrgId: "org_example",
      });

      expect(plan.notices).toEqual([]);
    });

    it("refuses an id no municipality here has", () => {
      const plan = planOrganizationLinks(rows, instance, {
        municipalityId: "mun_nowhere",
        clerkOrgId: "org_example",
      });

      expect(plan.steps).toEqual([]);
      expect(plan.notices).toEqual([
        { kind: "NO_SUCH_MUNICIPALITY", municipalityId: "mun_nowhere" },
      ]);
    });

    it("refuses an organization the instance does not have", () => {
      const plan = planOrganizationLinks(rows, instance, {
        municipalityId: "mun_plainview",
        clerkOrgId: "org_imagined",
      });

      expect(plan.steps).toEqual([]);
      expect(plan.notices).toEqual([{ kind: "NO_SUCH_ORGANIZATION", clerkOrgId: "org_imagined" }]);
    });
  });
});
