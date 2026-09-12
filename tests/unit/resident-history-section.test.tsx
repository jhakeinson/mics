import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { AuditEntryPayload } from "@/app/api/audit-logs/payload";
import type { ResidentHistoryPayload } from "@/app/api/residents/[id]/history/payload";
import { ResidentHistory } from "@/app/residents/[id]/resident-history";

/**
 * What §46's history says on a resident's page (PRD §46, §73, §82; ticket 105).
 *
 * The section's *contents*, rendered straight from a payload — a pure
 * component with no lookups, so every case here is a fixture rather than a
 * database (CODING_STANDARDS 8.1). Whether the section is offered at all is
 * `tests/unit/resident-page.test.tsx`; who the endpoint answers is
 * `tests/integration/resident-history.test.ts`.
 *
 * The fixtures are the payloads the route publishes, which is what makes this
 * worth asserting: `renderAuditChanges` has already labelled the keys and
 * already dropped what this reader may not see, so a field appearing here at
 * all is one the server was willing to send.
 */

const HREF = "/residents/0192f0e1-4c2a-7f3b-8a11-0000000000a1";

function entry(overrides: Partial<AuditEntryPayload> = {}): AuditEntryPayload {
  return {
    id: "0192f0e1-4c2a-7f3b-8a11-0000000000e1",
    entityType: "resident",
    entityId: "0192f0e1-4c2a-7f3b-8a11-0000000000a1",
    action: "resident.updated",
    actor: { kind: "USER", clerkUserId: "user_2clerk", status: "ACTIVE" },
    actorRole: "org:barangay_admin",
    barangayId: "0192f0e1-4c2a-7f3b-8a11-0000000000b1",
    correlationId: null,
    createdAt: "2026-02-02T03:04:05.000Z",
    changes: { hasPrevious: true, fields: [] },
    ...overrides,
  } as AuditEntryPayload;
}

function section(
  entries: readonly AuditEntryPayload[],
  page: Partial<ResidentHistoryPayload> = {},
  query: Record<string, string | string[] | undefined> = {},
): string {
  return renderToStaticMarkup(
    ResidentHistory({
      history: {
        entries,
        total: page.total ?? entries.length,
        limit: page.limit ?? 20,
        offset: page.offset ?? 0,
      },
      href: HREF,
      query,
    }) as ReactElement,
  );
}

describe("one entry (§46)", () => {
  it("names the action, the actor, the role held at the time and the instant", () => {
    const rendered = section([entry()]);

    // The action in the reader's words, never the column's vocabulary.
    expect(rendered).toContain("Details corrected");
    expect(rendered).not.toContain("resident.updated");
    // The mirror holds no name, so the Clerk id is the identifier (§16.2).
    expect(rendered).toContain("user_2clerk");
    expect(rendered).toContain("Barangay Admin");
    // The exact instant survives in the markup for anybody reading it, whatever
    // the browser's locale renders above it.
    expect(rendered).toContain("2026-02-02T03:04:05.000Z");
  });

  it("reports the role the row recorded, not one this build knows", () => {
    // §21.2's role set is Clerk's and instance-wide, and an entry outlives a
    // role being retired from it. The stored key is more use to an auditor
    // than a blank.
    const rendered = section([entry({ actorRole: "org:records_officer" })]);

    expect(rendered).toContain("org:records_officer");
  });

  it("says so rather than naming nobody when the actor cannot be resolved", () => {
    const rendered = section([entry({ actor: { kind: "ROLE_ONLY" } })]);

    expect(rendered).toContain("can no longer identify");
    // The capacity is still stated: it is the whole of what can honestly be
    // said about the entry.
    expect(rendered).toContain("Barangay Admin");
  });

  it("says the system acted only when the row attributed nothing", () => {
    const rendered = section([
      entry({ actor: { kind: "SYSTEM" }, actorRole: null }),
    ]);

    expect(rendered).toContain("The system, with no user behind it");
  });

  it("marks an account that has since been deactivated (§56.2)", () => {
    const rendered = section([
      entry({ actor: { kind: "USER", clerkUserId: "user_2gone", status: "INACTIVE" } }),
    ]);

    expect(rendered).toContain("no longer active");
  });
});

describe("what an entry says changed (§46, §73)", () => {
  it("shows each field's before and after in the reader's words", () => {
    const rendered = section([
      entry({
        changes: {
          hasPrevious: true,
          fields: [
            {
              field: "dateOfBirth",
              label: "Date of birth",
              previous: { kind: "TEXT", text: "15 January 1990" },
              next: { kind: "TEXT", text: "16 January 1990" },
            },
          ],
        },
      }),
    ]);

    expect(rendered).toContain("Date of birth");
    expect(rendered).toContain("15 January 1990");
    expect(rendered).toContain("16 January 1990");
    // The direction is spoken as well as drawn, for a reader who cannot see
    // the arrow.
    expect(rendered).toContain("changed to");
  });

  it("renders a cleared value as cleared rather than as blank (ticket 104)", () => {
    const rendered = section([
      entry({
        changes: {
          hasPrevious: true,
          fields: [
            {
              field: "email",
              label: "Email address",
              previous: { kind: "TEXT", text: "juan@example.com" },
              next: { kind: "NONE" },
            },
          ],
        },
      }),
    ]);

    expect(rendered).toContain("Cleared");
  });

  it("draws no before side on a registration, where there was none", () => {
    const rendered = section([
      entry({
        action: "resident.created",
        changes: {
          hasPrevious: false,
          fields: [
            {
              field: "firstName",
              label: "First name",
              previous: null,
              next: { kind: "TEXT", text: "Juan" },
            },
          ],
        },
      }),
    ]);

    expect(rendered).toContain("Registered");
    expect(rendered).toContain("Juan");
    // "Nothing → Juan" would report a change that did not happen.
    expect(rendered).not.toContain("changed to");
  });

  it("says a value is withheld without saying what it is (§73)", () => {
    const rendered = section([
      entry({
        changes: {
          hasPrevious: true,
          fields: [
            {
              field: "mobileNumberRecorded",
              label: "Mobile number",
              previous: { kind: "NONE" },
              next: { kind: "WITHHELD" },
            },
          ],
        },
      }),
    ]);

    expect(rendered).toContain("Not shown to you");
  });

  it("is honest about an entry that recorded no field values", () => {
    const rendered = section([entry({ changes: { hasPrevious: true, fields: [] } })]);

    expect(rendered).toContain("No field values were recorded");
  });
});

describe("the window over a long history (§82, CODING_STANDARDS 4.7, 6.5)", () => {
  it("says what it is showing of what there is", () => {
    const rendered = section([entry(), entry({ id: "b" })], {
      total: 57,
      limit: 2,
      offset: 20,
    });

    expect(rendered).toContain("Showing 21–22 of 57 changes");
  });

  it("moves the window by link, with the offset in the address", () => {
    const rendered = section([entry()], { total: 57, limit: 1, offset: 20 });

    expect(rendered).toContain(`href="${HREF}?historyOffset=19"`);
    expect(rendered).toContain(`href="${HREF}?historyOffset=21"`);
  });

  it("links back to the bare record rather than to an offset of zero", () => {
    const rendered = section([entry()], { total: 57, limit: 20, offset: 20 });

    expect(rendered).toContain(`href="${HREF}"`);
  });

  it("keeps the rest of the address on its own links", () => {
    /*
      The record's page carries no other parameter today, so this is about the
      first one it grows: paging the history must not be a way to lose it.
    */
    const rendered = section([entry()], { total: 57, limit: 1, offset: 20 }, {
      tab: "history",
      historyOffset: "20",
    });

    expect(rendered).toContain("tab=history");
    // And the window it was reached at is replaced rather than repeated.
    expect(rendered).not.toContain("historyOffset=20&");
  });

  it("offers no navigation when the whole history is on the page", () => {
    const rendered = section([entry()], { total: 1 });

    expect(rendered).not.toContain("Older changes");
    expect(rendered).not.toContain("Newer changes");
  });

  it("says nothing is recorded rather than rendering an empty list", () => {
    const rendered = section([]);

    expect(rendered).toContain("Nothing has been recorded for this record");
  });
});
