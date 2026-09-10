import { describe, expect, it } from "vitest";

import { z } from "zod";

import {
  INVITATION_EVENT_TYPE,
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
    public_user_data: {
      user_id: "user_2ana",
      first_name: "Ana",
      identifier: "Ana.Reyes@SanRoque.gov.ph",
    },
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
      // Lowercased, which is what makes the pending invitation's address match
      // whatever spelling the member's own identifier has (#66).
      emailAddress: "ana.reyes@sanroque.gov.ph",
      eventAt: new Date(1_780_000_005_000),
    });
  });

  /**
   * The one optional field on the membership payload, and the reason it is
   * optional: an instance signing people in by username has no address to send,
   * and the correct behaviour is a member who matches no invitation and arrives
   * unscoped (§56.1) rather than a delivery refused for a field the mirror does
   * not even store (#66).
   */
  it("reads a membership with no identifier as one with no address", () => {
    const { membership } = readWebhookEvent({
      ...MEMBERSHIP_PAYLOAD,
      data: { ...MEMBERSHIP_PAYLOAD.data, public_user_data: { user_id: "user_2ana" } },
    });

    expect(membership).toMatchObject({ clerkUserId: "user_2ana", emailAddress: null });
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
        invitation: null,
      });
    },
  );
});

/**
 * The one invitation event this handler acts on (#66, ADR-0017): a revoked
 * invitation retires the pending scope recorded with it.
 */
describe("a revoked invitation", () => {
  const REVOKED_PAYLOAD = {
    object: "event",
    type: INVITATION_EVENT_TYPE,
    data: {
      id: "orginv_2xN9",
      object: "organization_invitation",
      email_address: "ana.reyes@sanroque.gov.ph",
      role: "org:barangay_employee",
      status: "revoked",
      updated_at: 1_780_000_005_000,
    },
  };

  it("names the invitation and no membership", () => {
    expect(readWebhookEvent(REVOKED_PAYLOAD)).toEqual({
      eventType: INVITATION_EVENT_TYPE,
      membership: null,
      invitation: { clerkInvitationId: "orginv_2xN9" },
    });
  });

  /**
   * The id alone, and nothing else off the payload: it is the pending row's
   * primary key, and the address, the role and the organization on the row were
   * written from a request whose tenant the hostname resolved (§14).
   */
  it("refuses one with no id rather than retiring a guess", () => {
    expect(() =>
      readWebhookEvent({ ...REVOKED_PAYLOAD, data: { ...REVOKED_PAYLOAD.data, id: "" } }),
    ).toThrow(z.ZodError);
  });

  /**
   * `organizationInvitation.accepted` is deliberately not acted on: it names
   * the invitation without naming the user who accepted it, so an acceptance is
   * recognised by the *membership* arriving (ADR-0017).
   */
  it("ignores the other invitation events", () => {
    expect(
      readWebhookEvent({ ...REVOKED_PAYLOAD, type: "organizationInvitation.accepted" }),
    ).toEqual({
      eventType: "organizationInvitation.accepted",
      membership: null,
      invitation: null,
    });
  });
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
