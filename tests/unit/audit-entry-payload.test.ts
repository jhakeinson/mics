import { describe, expect, it } from "vitest";

import type { RequestContext } from "@/lib/auth/request-context";
import { auditEntryPayload } from "@/app/api/audit-logs/payload";
import type { AuditReader } from "@/app/api/audit-logs/subject";
import type { AuditEntry } from "@/modules/audit";

/**
 * Ticket #104: the restriction is applied when the entry is serialised, never
 * by hiding a value in a component.
 *
 * `tests/unit/audit-presentation.test.ts` proves the rendering; this proves the
 * seam. What matters here is the *shape of the payload*: `previous_values`,
 * `new_values` and `changed_fields` do not travel at all, so there is no
 * arrangement of client code in which a field a reader may not see reaches
 * their browser and then gets hidden (CODING_STANDARDS 1.6).
 */

const MUNICIPALITY_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";

/**
 * A reader as the routes build one: the request's context, plus the §33
 * capabilities #106's links turn on. None of the entries here link anywhere,
 * so the set is empty and the file stays about #104's restriction.
 */
function reader(permissions: readonly string[]): AuditReader {
  return { context: context(permissions), capabilities: new Set() };
}

function context(permissions: readonly string[]): RequestContext {
  return {
    municipalityId: MUNICIPALITY_ID,
    clerkUserId: "user_2abc",
    organizationId: "org_2abc",
    actorId: "0192f0e1-4c2a-7f3b-8a11-0000000000b1",
    actorRole: "org:municipal_employee",
    permissions,
    scope: { kind: "MUNICIPALITY" },
    correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
    ipAddress: null,
    userAgent: null,
  };
}

/** An accepted invitation's entry: the one carrying a restricted field. */
const INVITATION: AuditEntry = {
  id: "0192f0e1-4c2a-7f3b-8a11-0000000000a1",
  entityType: "user_invitation",
  entityId: null,
  action: "user.invited",
  actor: { kind: "ROLE_ONLY" },
  actorRole: "org:municipal_admin",
  barangayId: null,
  correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  previousValues: { emailAddress: null, role: null },
  newValues: {
    emailAddress: "clerk@example.gov.ph",
    role: "org:barangay_employee",
  },
  changedFields: ["emailAddress", "role"],
};

describe("auditEntryPayload", () => {
  it("puts no raw diff column on the wire", () => {
    const payload = auditEntryPayload(INVITATION, reader(["org:audit:read", "org:user:invite"]), null);

    expect(payload).not.toHaveProperty("previousValues");
    expect(payload).not.toHaveProperty("newValues");
    expect(payload).not.toHaveProperty("changedFields");
    expect(payload.changes.fields.map((field) => field.label)).toEqual([
      "Email address",
      "Role",
    ]);
  });

  it("serializes the timestamp, so the payload type is what a caller parses", () => {
    const payload = auditEntryPayload(INVITATION, reader(["org:audit:read"]), null);

    expect(payload.createdAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("omits a restricted field from the entry a reader without the grant is served", () => {
    // A municipal employee: `org:audit:read` and not `org:user:invite`, which
    // is the only grant the application puts an invitee's address behind.
    const payload = auditEntryPayload(INVITATION, reader(["org:audit:read"]), null);

    expect(payload.changes.fields.map((field) => field.field)).toEqual(["role"]);
    expect(JSON.stringify(payload)).not.toContain("example.gov.ph");
  });

  it("serves it to a reader who holds the grant", () => {
    const payload = auditEntryPayload(INVITATION, reader(["org:audit:read", "org:user:invite"]), null);

    expect(JSON.stringify(payload)).toContain("clerk@example.gov.ph");
  });

  it("decides it per reader rather than once, so two readers get two answers", () => {
    const restricted = auditEntryPayload(INVITATION, reader(["org:audit:read"]), null);
    const full = auditEntryPayload(INVITATION, reader(["org:audit:read", "org:user:invite"]), null);

    expect(restricted.changes.fields).toHaveLength(1);
    expect(full.changes.fields).toHaveLength(2);
  });

  it("keeps the actor resolution #103 put on the entry", () => {
    const payload = auditEntryPayload(INVITATION, reader(["org:audit:read"]), null);

    expect(payload.actor).toEqual({ kind: "ROLE_ONLY" });
    expect(payload.actorRole).toBe("org:municipal_admin");
  });
});
