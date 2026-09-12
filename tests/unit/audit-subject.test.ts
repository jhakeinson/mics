import { describe, expect, it } from "vitest";

import { auditSubjectPayload, type AuditReader } from "@/app/api/audit-logs/subject";
import type { RequestContext } from "@/lib/auth/request-context";
import type { MaybeScope } from "@/lib/auth/scope";
import type { FeatureFlagKey } from "@/lib/feature-flags/registry";
import { AUDIT_ENTITY_TYPES } from "@/modules/audit/contract";
import { RESIDENT_REGISTRY_FLAG } from "@/modules/residents/capability";
import { permissionsForRole } from "@/lib/authorization/role-matrix";

/**
 * Ticket #106 (PRD §46, §21.3, §22.1, §73): an entry whose record the reader
 * may reach links to it, and one whose subject is gone or out of reach offers
 * no link.
 *
 * This is the *decision*, tested where it is made — on the server, at
 * serialisation. `auditSubjectPayload` is pure and takes the reader's context
 * and the name the repository resolved, so what a given role is offered is a
 * unit test with no database and no environment (CODING_STANDARDS 8.1).
 *
 * What is deliberately *not* here is enforcement. Every surface named below
 * refuses the caller independently, on its own checks (§63,
 * CODING_STANDARDS 1.6); withholding the link is the UX half, and its job is
 * that a reader is never taught the trail's links are broken.
 *
 * The three roles below are §21.3's, read from the matrix rather than listed,
 * so a grant moved there moves the expectations here rather than leaving a
 * fixture claiming something the instance no longer does.
 */

const MUNICIPALITY_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const BARANGAY_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000b1";
const RESIDENT_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000a1";

const MUNICIPALITY_WIDE: MaybeScope = { kind: "MUNICIPALITY" };
const OWN_BARANGAY: MaybeScope = { kind: "BARANGAY", barangayId: BARANGAY_ID };

/**
 * A reader holding exactly what §21.3 gives the role, the scope it implies,
 * and — unless a test says otherwise — a municipality with §33's registry.
 */
function reader(
  role: "org:municipal_admin" | "org:municipal_employee" | "org:barangay_admin",
  // The registry's own key type, so a misspelling is a compile error rather
  // than a case that passes by landing in the "capability absent" branch.
  capabilities: readonly FeatureFlagKey[] = [RESIDENT_REGISTRY_FLAG],
): AuditReader {
  const context: RequestContext = {
    municipalityId: MUNICIPALITY_ID,
    clerkUserId: "user_2reader",
    organizationId: "org_2sanroque",
    actorId: "0192f0e1-4c2a-7f3b-8a11-0000000000f1",
    actorRole: role,
    permissions: [...permissionsForRole(role)],
    scope: role === "org:barangay_admin" ? OWN_BARANGAY : MUNICIPALITY_WIDE,
    correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
    ipAddress: null,
    userAgent: null,
  };

  return { context, capabilities: new Set(capabilities) };
}

const entry = (entityType: string, entityId: string | null = null) => ({
  entityType,
  entityId,
});

describe("what an entry says it is about", () => {
  it("names the kind in the reader's words, never the stored entity type", () => {
    const subject = auditSubjectPayload(
      entry("classification_thresholds"),
      reader("org:municipal_admin"),
      null,
    );

    expect(subject.kind).toBe("Resident classification thresholds");
    expect(subject.kind).not.toContain("_");
  });

  it("carries the name the repository resolved, when there is one", () => {
    const subject = auditSubjectPayload(
      entry("barangay", BARANGAY_ID),
      reader("org:municipal_admin"),
      "San Isidro",
    );

    expect(subject.name).toBe("San Isidro");
  });

  it("falls back to the stored value for an entity type this build has never heard of", () => {
    // `entity_type` is a text column, so a row written by a newer deployment
    // can name one. It is not corruption and must not be a failed read.
    const subject = auditSubjectPayload(
      entry("procurement", RESIDENT_ID),
      reader("org:municipal_admin"),
      null,
    );

    expect(subject.kind).toBe("procurement");
    expect(subject.href).toBeNull();
  });
});

describe("the link an entry offers", () => {
  it("takes a resident's entry to that resident's own page", () => {
    const subject = auditSubjectPayload(
      entry("resident", RESIDENT_ID),
      reader("org:municipal_employee"),
      "Ana Dela Cruz",
    );

    expect(subject.href).toBe(`/residents/${RESIDENT_ID}`);
  });

  it("offers none where the subject no longer resolves", () => {
    // The registry's read is narrowed by `actorScoped`, so an unresolved name
    // is "archived away, another tenant's, or outside this reader's barangay"
    // — one answer, because they are one answer (§15, §79).
    const subject = auditSubjectPayload(
      entry("resident", RESIDENT_ID),
      reader("org:municipal_admin"),
      null,
    );

    expect(subject.href).toBeNull();
    expect(subject.name).toBeNull();
  });

  it("offers none where the row carries no id to spell an address with", () => {
    // `user_invitation` is the real case: an organization invitation is
    // Clerk's and has no MICS uuid, so both writers file `entityId: null`.
    const subject = auditSubjectPayload(
      entry("user_invitation"),
      reader("org:municipal_admin"),
      null,
    );

    expect(subject.href).toBeNull();
  });

  it("offers none for a subject this application has no surface for", () => {
    for (const entityType of [
      "municipality_domain",
      "feature_flag",
      "duplicate_candidate",
      "duplicate_scoring",
      "municipality",
    ]) {
      const subject = auditSubjectPayload(
        entry(entityType, RESIDENT_ID),
        reader("org:municipal_admin"),
        "something",
      );

      expect(subject.href, entityType).toBeNull();
    }
  });
});

describe("the same entry, two readers", () => {
  /**
   * §21.3's own split, and this ticket's example: a municipal employee holds
   * `org:audit:read` and reads the entry, and does not hold `org:user:read`.
   */
  it("links a staff change for an administrator and not for an employee", () => {
    const forAdmin = auditSubjectPayload(
      entry("user", RESIDENT_ID),
      reader("org:municipal_admin"),
      "user_2clerk",
    );
    const forEmployee = auditSubjectPayload(
      entry("user", RESIDENT_ID),
      reader("org:municipal_employee"),
      "user_2clerk",
    );

    expect(forAdmin.href).toBe("/settings/users");
    expect(forEmployee.href).toBeNull();
    // Both are told *what* the entry concerned. The link is the only thing
    // that differs — the subject is not a secret, the surface is.
    expect(forEmployee.name).toBe("user_2clerk");
  });

  it("links §40's thresholds for a municipal reader and not for a barangay administrator", () => {
    // The entry this viewer exists to make findable, and the one a barangay
    // administrator may read without being able to open the policy behind it:
    // §21.3 gives them no `org:setting:read` at all (#76, ADR-0021).
    const forEmployee = auditSubjectPayload(
      entry("classification_thresholds"),
      reader("org:municipal_employee"),
      null,
    );
    const forBarangayAdmin = auditSubjectPayload(
      entry("classification_thresholds"),
      reader("org:barangay_admin"),
      null,
    );

    expect(forEmployee.href).toBe("/settings/thresholds");
    expect(forBarangayAdmin.href).toBeNull();
  });

  it("links a barangay's own entry only for a municipality-wide reader", () => {
    // §55's roster requires `org:barangay:read` *and* a municipality-wide
    // scope, and a barangay administrator holds neither half.
    const forAdmin = auditSubjectPayload(
      entry("barangay", BARANGAY_ID),
      reader("org:municipal_admin"),
      "San Isidro",
    );
    const forBarangayAdmin = auditSubjectPayload(
      entry("barangay", BARANGAY_ID),
      reader("org:barangay_admin"),
      "San Isidro",
    );

    expect(forAdmin.href).toBe("/settings/barangays");
    expect(forBarangayAdmin.href).toBeNull();
  });

  it("links branding only to somebody who may edit it", () => {
    const forAdmin = auditSubjectPayload(
      entry("branding", RESIDENT_ID),
      reader("org:municipal_admin"),
      null,
    );
    const forEmployee = auditSubjectPayload(
      entry("branding", RESIDENT_ID),
      reader("org:municipal_employee"),
      null,
    );

    // Singular per municipality, so it needs no resolved name to be reachable.
    expect(forAdmin.href).toBe("/settings/branding");
    expect(forEmployee.href).toBeNull();
  });

  it("offers no resident link at all where the municipality has no registry", () => {
    // §33's gate, which is a different question from §21.3's grant
    // (CODING_STANDARDS 1.5): a tenant without `resident_registry` has no
    // `/residents/[id]` for anybody, and the trail still holds the entries
    // written while it did. A page of links that all 404 is what this avoids.
    const subject = auditSubjectPayload(
      entry("resident", RESIDENT_ID),
      reader("org:municipal_admin", []),
      "Ana Dela Cruz",
    );

    expect(subject.href).toBeNull();
    expect(subject.name).toBe("Ana Dela Cruz");
  });

  it("still links the ungated settings screens where the registry is off", () => {
    // A flag grants nothing and withholds nothing beyond its own capability:
    // §40's thresholds are core and are reached either way (ADR-0013).
    const subject = auditSubjectPayload(
      entry("classification_thresholds"),
      reader("org:municipal_admin", []),
      null,
    );

    expect(subject.href).toBe("/settings/thresholds");
  });

  it("never offers a barangay-scoped reader a resident outside their barangay", () => {
    // Not because of a check here: `resolveAuditSubjects` narrows residents by
    // `actorScoped`, so such a resident has no name — and no name is no link.
    const subject = auditSubjectPayload(
      entry("resident", RESIDENT_ID),
      reader("org:barangay_admin"),
      null,
    );

    expect(subject.href).toBeNull();
  });
});

describe("the link map", () => {
  it("answers for every entity type §46's writers file against", () => {
    // The map is total over `AUDIT_ENTITY_TYPES` at compile time; this is the
    // runtime half — every one of them serialises, and none of them throws.
    for (const entityType of AUDIT_ENTITY_TYPES) {
      const subject = auditSubjectPayload(
        entry(entityType, RESIDENT_ID),
        reader("org:municipal_admin"),
        "a name",
      );

      expect(subject.kind, entityType).toBeTruthy();
    }
  });
});
