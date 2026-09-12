import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { AuditEntryPayload } from "@/app/api/audit-logs/payload";
import { RecentActivity } from "@/app/reports/recent-activity";

/**
 * Ticket #104: a reader is never shown a column name.
 *
 * §32's activity panel is the one live surface an audit entry reaches today —
 * #105–#108 build the history view itself — so it is where that requirement is
 * either true or not. It used to print `entry.action` and `entry.entityType`
 * straight through, which put `user_invitation` and `resident.created` in front
 * of a municipal administrator.
 *
 * `renderToStaticMarkup` rather than a DOM: the unit project runs in Node, the
 * panel's only interactive part is a collapse, and what is pinned here is the
 * words (`tests/unit/duplicate-dialog.test.tsx`'s reason).
 */

function entry(overrides: Partial<AuditEntryPayload>): AuditEntryPayload {
  return {
    id: "0192f0e1-4c2a-7f3b-8a11-0000000000a1",
    entityType: "resident",
    entityId: "0192f0e1-4c2a-7f3b-8a11-0000000000c1",
    action: "resident.created",
    actor: { kind: "ROLE_ONLY" },
    actorRole: "org:barangay_employee",
    barangayId: null,
    correlationId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    changes: { hasPrevious: false, fields: [] },
    // #106's subject: what the entry is about, and whether this reader was
    // served a link to it. The panel shows neither today.
    subject: { kind: "Resident", name: "Ana Dela Cruz", href: null },
    ...overrides,
  };
}

describe("§32's recent activity panel", () => {
  it("names the event and the entity in the reader's words", () => {
    const markup = renderToStaticMarkup(
      <RecentActivity entries={[entry({})]} limit={5} />,
    );

    expect(markup).toContain("Registered");
    expect(markup).toContain("Resident");
    expect(markup).not.toContain("resident.created");
  });

  it("shows no column name for an entity whose type reads like one", () => {
    const markup = renderToStaticMarkup(
      <RecentActivity
        entries={[entry({ entityType: "user_invitation", action: "user.invited" })]}
        limit={5}
      />,
    );

    expect(markup).toContain("Invitation");
    expect(markup).not.toContain("user_invitation");
    expect(markup).not.toContain("user.invited");
  });

  it("carries the action's phrase, so an unfamiliar label can be read in full", () => {
    const markup = renderToStaticMarkup(
      <RecentActivity
        entries={[
          entry({
            entityType: "classification_thresholds",
            action: "classification_thresholds.updated",
          }),
        ]}
        limit={5}
      />,
    );

    expect(markup).toContain("Thresholds changed");
    expect(markup).toContain("without anybody editing their records");
  });

  it("falls back to the stored value for an action this build has no words for", () => {
    // `action` is a text column: a row from a newer deployment is readable
    // rather than blank (CODING_STANDARDS 2.1).
    const markup = renderToStaticMarkup(
      <RecentActivity
        entries={[entry({ entityType: "household", action: "household.created" })]}
        limit={5}
      />,
    );

    expect(markup).toContain("household.created");
  });
});
