import { describe, expect, it } from "vitest";

import { z } from "zod";

import {
  MEMBERSHIP_EVENT_TYPES,
  readWebhookEvent,
  statusAfter,
} from "@/modules/users/membership-event";

/**
 * Ticket #58 (PRD §16.2, §16.3): turning a verified Clerk payload into the four
 * facts the mirror records.
 *
 * Pure, so it is a unit test (CODING_STANDARDS 8.1). What the facts then *do*
 * to rows — the ledger, the ordering guard, the transaction they share — is
 * `tests/integration/clerk-membership-webhook.test.ts`, at the route seam
 * (CODING_STANDARDS 8.2's companion, 8.2 itself being the refusals there).
 */

const MEMBERSHIP_PAYLOAD = {
  object: "event",
  type: "organizationMembership.created",
  data: {
    id: "orgmem_2xN9",
    object: "organization_membership",
    organization: { id: "org_2sanroque", name: "San Roque" },
    public_user_data: { user_id: "user_2ana", first_name: "Ana" },
    role: "org:barangay_employee",
    created_at: 1_780_000_000_000,
    updated_at: 1_780_000_005_000,
  },
};

describe("reading a verified payload", () => {
  it("takes the organization, the user, the role and Clerk's own last-modified stamp", () => {
    const { eventType, membership } = readWebhookEvent(MEMBERSHIP_PAYLOAD);

    expect(eventType).toBe("organizationMembership.created");
    expect(membership).toEqual({
      type: "organizationMembership.created",
      clerkOrgId: "org_2sanroque",
      clerkUserId: "user_2ana",
      role: "org:barangay_employee",
      eventAt: new Date(1_780_000_005_000),
    });
  });

  it.each(MEMBERSHIP_EVENT_TYPES)("mirrors %s", (type) => {
    const { membership } = readWebhookEvent({ ...MEMBERSHIP_PAYLOAD, type });

    expect(membership?.type).toBe(type);
  });

  it("orders by the event's updated_at rather than by arrival", () => {
    const older = readWebhookEvent({
      ...MEMBERSHIP_PAYLOAD,
      data: { ...MEMBERSHIP_PAYLOAD.data, updated_at: 1 },
    });
    const newer = readWebhookEvent({
      ...MEMBERSHIP_PAYLOAD,
      data: { ...MEMBERSHIP_PAYLOAD.data, updated_at: 2 },
    });

    expect(older.membership!.eventAt.getTime()).toBeLessThan(
      newer.membership!.eventAt.getTime(),
    );
  });
});

describe("an event the mirror does not record", () => {
  it.each(["user.created", "organization.updated", "session.ended"])(
    "reports %s as itself with no membership",
    (type) => {
      // No `data` at all: an event this phase ignores must be recognised
      // without its payload having to satisfy a membership shape.
      expect(readWebhookEvent({ object: "event", type })).toEqual({
        eventType: type,
        membership: null,
      });
    },
  );
});

describe("a payload that claims to be a membership event and is not one", () => {
  it.each([
    ["no organization", { ...MEMBERSHIP_PAYLOAD.data, organization: undefined }],
    ["no user", { ...MEMBERSHIP_PAYLOAD.data, public_user_data: {} }],
    ["no role", { ...MEMBERSHIP_PAYLOAD.data, role: "" }],
    ["no timestamp", { ...MEMBERSHIP_PAYLOAD.data, updated_at: undefined }],
    ["a timestamp that is not a number", { ...MEMBERSHIP_PAYLOAD.data, updated_at: "yesterday" }],
  ])("refuses one with %s rather than mirroring a guess", (_label, data) => {
    // Loud on purpose: the signature proved Clerk sent it, so a shape we cannot
    // read is a contract change rather than untrusted input.
    expect(() => readWebhookEvent({ ...MEMBERSHIP_PAYLOAD, data })).toThrow(z.ZodError);
  });

  it("refuses a payload with no event type at all", () => {
    expect(() => readWebhookEvent({ data: MEMBERSHIP_PAYLOAD.data })).toThrow(z.ZodError);
  });
});

describe("the status a membership event leaves behind", () => {
  it("closes the membership out on a removal rather than deleting the row", () => {
    expect(statusAfter("organizationMembership.deleted")).toBe("INACTIVE");
  });

  it.each(["organizationMembership.created", "organizationMembership.updated"] as const)(
    "leaves %s active",
    (type) => {
      expect(statusAfter(type)).toBe("ACTIVE");
    },
  );
});
