import { describe, expect, it } from "vitest";

import { platformAuditEntryPayload } from "@/app/api/platform/audit/payload";
import { PLATFORM_PERMISSIONS } from "@/lib/auth/platform";
import type { AuditEntry } from "@/modules/audit";

/**
 * Ticket #108's serialisation seam: a platform entry is the same payload a
 * tenant entry is, built for a reader who holds §21.4's grant and none of
 * §21.3's.
 *
 * Pure, and deliberately so (CODING_STANDARDS 8.1): what the *route* answers
 * with is `tests/integration/platform-audit-viewer.test.ts`, and what the
 * predicate does to real rows is there too. This file is about the mapper —
 * the payload's shape, the audience it renders the diff for, and which links
 * it is willing to spell.
 */

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";
const MUNICIPALITY_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const FLAG_ID = "0192f0e1-4c2a-7f3b-8a11-000000000002";

/**
 * A platform-scoped entry as `platformAuditContext` writes one: no actor id,
 * because a request on the platform's own hostname resolves to no mirror row
 * (§20.2), and `super_admin` as the capacity the row recorded (§21.1).
 */
function entry(over: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id: "0192f0e1-4c2a-7f3b-8a11-0000000000a1",
    entityType: "municipality",
    entityId: MUNICIPALITY_ID,
    action: "municipality.updated",
    actor: { kind: "ROLE_ONLY" },
    actorRole: "super_admin",
    barangayId: null,
    correlationId: CORRELATION_ID,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    previousValues: { name: "San Roque", province: "Batangas" },
    newValues: { name: "San Roque de Ayala", province: "Batangas" },
    changedFields: ["name"],
    ...over,
  };
}

describe("platformAuditEntryPayload", () => {
  it("answers in the tenant trail's own payload shape, so one component renders both", () => {
    const payload = platformAuditEntryPayload(entry(), "San Roque de Ayala");

    // The three raw diff columns do not travel — the property #104 made
    // structural, and a second mapper is a second chance to lose it.
    expect(payload).not.toHaveProperty("previousValues");
    expect(payload).not.toHaveProperty("newValues");
    expect(payload).not.toHaveProperty("changedFields");
    expect(payload.createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(payload.actorRole).toBe("super_admin");
    expect(payload.actor).toEqual({ kind: "ROLE_ONLY" });
  });

  it("labels the diff exactly as a tenant entry's is (the fifth criterion)", () => {
    const payload = platformAuditEntryPayload(entry(), "San Roque de Ayala");

    expect(payload.changes.hasPrevious).toBe(true);
    expect(payload.changes.fields).toEqual([
      {
        field: "name",
        label: "Name",
        previous: { kind: "TEXT", text: "San Roque" },
        next: { kind: "TEXT", text: "San Roque de Ayala" },
      },
    ]);
  });

  it("renders a creation with no before side, as the tenant trail does", () => {
    const payload = platformAuditEntryPayload(
      entry({
        action: "municipality.created",
        previousValues: { name: null },
        newValues: { name: "San Roque", province: "Batangas" },
        changedFields: ["name", "province"],
      }),
      "San Roque",
    );

    expect(payload.changes.hasPrevious).toBe(false);
    expect(payload.changes.fields.map((field) => field.previous)).toEqual([null, null]);
  });

  it("holds no organization permission, so a restricted field is withheld (§21.4, §73)", () => {
    /*
      A shape no writer produces today — every `user_invitation` write carries
      the municipality somebody was invited into, so no such entry is on this
      trail — and the assertion is about the *direction the mapper fails in* if
      one ever arrives. `emailAddress` is restricted to `org:user:invite`, a
      permission a platform context has no field to carry, so the honest answer
      is that it is not served.
    */
    const payload = platformAuditEntryPayload(
      entry({
        entityType: "user_invitation",
        entityId: null,
        action: "user.invited",
        previousValues: { emailAddress: null, role: null },
        newValues: { emailAddress: "clerk@example.gov.ph", role: "org:barangay_employee" },
        changedFields: ["emailAddress", "role"],
      }),
      null,
    );

    expect(payload.changes.fields.map((field) => field.field)).toEqual(["role"]);
  });
});

describe("the subject a platform entry offers", () => {
  it("names the municipality and links to the register", () => {
    const payload = platformAuditEntryPayload(entry(), "San Roque");

    expect(payload.subject).toEqual({
      kind: "Municipality",
      name: "San Roque",
      href: "/platform/municipalities",
    });
  });

  it("names the flag by its key and links to that key's rollout page", () => {
    const payload = platformAuditEntryPayload(
      entry({ entityType: "feature_flag", entityId: FLAG_ID, action: "feature_flag.enabled" }),
      "advanced_reports",
    );

    expect(payload.subject).toEqual({
      kind: "Feature flag",
      name: "advanced_reports",
      href: "/platform/feature-flags/advanced_reports",
    });
  });

  it("offers no link to a key the registry no longer declares", () => {
    // That page `notFound()`s for an undeclared key, and the entries written
    // while it was declared outlive it. A link known to answer 404 is how a
    // reader learns the trail's links are broken.
    const payload = platformAuditEntryPayload(
      entry({ entityType: "feature_flag", entityId: FLAG_ID, action: "feature_flag.disabled" }),
      "a_capability_since_withdrawn",
    );

    expect(payload.subject.name).toBe("a_capability_since_withdrawn");
    expect(payload.subject.href).toBeNull();
  });

  it("offers no link when the subject did not resolve, and still says what kind it was", () => {
    const payload = platformAuditEntryPayload(entry(), null);

    expect(payload.subject).toEqual({ kind: "Municipality", name: null, href: null });
  });

  it("offers no link for an entity type that has no platform surface", () => {
    /*
      `municipality_domain.assigned` is the one worth pinning: it is a platform
      administrator's write, and it belongs to the municipality it was made for
      (#29), so it never reaches this trail. Were one ever to arrive, it is
      linkless rather than pointed at a console page that does not show it.
    */
    const payload = platformAuditEntryPayload(
      entry({
        entityType: "municipality_domain",
        entityId: "0192f0e1-4c2a-7f3b-8a11-000000000003",
        action: "municipality_domain.assigned",
      }),
      "sanroque.localhost",
    );

    expect(payload.subject.href).toBeNull();
  });

  it("names an entity type this build has never heard of without spelling a link", () => {
    // `entity_type` is a text column: a row written by a newer deployment is
    // not corruption and must not be a failed read.
    const payload = platformAuditEntryPayload(
      entry({ entityType: "something_later", action: "something_later.happened" }),
      null,
    );

    expect(payload.subject).toEqual({ kind: "something_later", name: null, href: null });
    expect(payload.changes.fields).toEqual([]);
  });
});

describe("the surface's own grant", () => {
  it("is one §21.4 declares, and is not an organization permission", () => {
    // The route declares `platform.audit.read`; §21.3's `org:audit:read` is a
    // different namespace and a member's grant over their own tenant's trail.
    expect([...PLATFORM_PERMISSIONS]).toContain("platform.audit.read");
    expect(PLATFORM_PERMISSIONS.some((permission) => permission.startsWith("org:"))).toBe(false);
  });
});
