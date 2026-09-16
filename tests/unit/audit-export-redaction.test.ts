import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import {
  auditChangesText,
  auditExportCells,
  AUDIT_EXPORT_HEADER,
} from "@/app/api/audit-logs/export/payload";
import { auditEntryPayload } from "@/app/api/audit-logs/payload";
import type { AuditReader } from "@/app/api/audit-logs/subject";
import type { RequestContext } from "@/lib/auth/request-context";
import type { AuditEntry } from "@/modules/audit";
import { auditActionLabel } from "@/modules/audit/contract";

/**
 * **§54's file of the trail is written through the viewer's own redaction, and
 * a later change that reaches past it fails here** (PRD §46, §54, §64, §73;
 * ticket 133).
 *
 * This is the ticket's load-bearing test and it is deliberately written to
 * fail *forwards*. The obvious way to build a CSV of audit entries is to
 * select `previous_value` and `new_value` off the row and write them into
 * cells — and that would put in a file precisely what the screen is careful
 * not to show: §53's merge stores the survivor's whole §39 record, mobile
 * number included (ticket 96), and §46's invitation entries store an invitee's
 * email address that §21.3 serves only to a holder of `org:user:invite`.
 *
 * So there are two guards here and they catch different mistakes:
 *
 * 1. **A behavioural one.** Entries are built holding a real mobile number and
 *    a real email address in their raw columns, serialised for readers who may
 *    and may not see each, and the assertion is on the *text of the row*: the
 *    number and the address must not appear anywhere in it. A projection that
 *    read the raw columns would fail this whatever else it did.
 * 2. **A structural one.** The export folder's source is scanned for the three
 *    raw column names. They are not merely unused there — they are *not
 *    reachable*, because every row is projected from `AuditEntryPayload`, which
 *    is `Omit<AuditEntry, "previousValues" | "newValues" | "changedFields">`.
 *    The scan is what notices somebody widening that type or reaching around
 *    it, on the day they do it rather than when a municipality reads its own
 *    export months later.
 *
 * The last block is the ticket's fourth criterion: the words in the cells are
 * the presentation map's and never the column's.
 */

/* -------------------------------------------------------------------------
 * Fixtures
 * ---------------------------------------------------------------------- */

/** A real §51 contact detail, distinctive enough that a substring search for
 * it cannot match anything incidental. */
const MOBILE_NUMBER = "+639171234567";

/** Likewise an invitee's address — §46's one `restrictedTo` field. */
const EMAIL_ADDRESS = "invitee.7f3b@example.test";

const RESIDENT_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000a1";

const AUDIT_READ = "org:audit:read";

function entry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id: "0192f0e1-4c2a-7f3b-8a11-0000000000e1",
    entityType: "resident",
    entityId: RESIDENT_ID,
    action: "resident.updated",
    actor: { kind: "USER", clerkUserId: "user_2clerk", status: "ACTIVE" },
    actorRole: "org:barangay_employee",
    barangayId: "0192f0e1-4c2a-7f3b-8a11-0000000000b1",
    correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
    createdAt: new Date("2026-01-02T03:04:05.000Z"),
    previousValues: null,
    newValues: null,
    changedFields: null,
    ...overrides,
  };
}

/**
 * A reader holding exactly these grants.
 *
 * The capabilities are empty, which decides only whether a subject is a link —
 * and a file has no links, so nothing here turns on them.
 */
function reader(permissions: readonly string[]): AuditReader {
  return {
    context: {
      municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
      clerkUserId: "user_2reader",
      organizationId: "org_2sanroque",
      actorId: null,
      actorRole: "org:municipal_employee",
      permissions: [...permissions],
      scope: { kind: "MUNICIPALITY" },
      correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
      ipAddress: null,
      userAgent: null,
    } as RequestContext,
    capabilities: new Set(),
  };
}

/** The row this reader would receive for this entry, as one string — which is
 * what a search for a value that must not have left the database looks at. */
function row(entryValue: AuditEntry, audience: AuditReader): string {
  return auditExportCells(auditEntryPayload(entryValue, audience, null)).join(" | ");
}

/* -------------------------------------------------------------------------
 * 1. The values that must not reach a cell
 * ---------------------------------------------------------------------- */

describe("a value the screen withholds is withheld in the file (§73)", () => {
  /**
   * §53's merge, which is the case that makes this more than theory: it writes
   * the survivor's whole §39 record into `new_value`, mobile number and all
   * (ticket 96), and `AUDIT_ENTITIES` declares that field `WITHHELD` — so the
   * row holds a real number and every audit reader is refused it.
   */
  const MERGED = entry({
    action: "resident.merged",
    changedFields: ["mobileNumber", "lastName"],
    previousValues: { mobileNumber: null, lastName: "Cruz" },
    newValues: { mobileNumber: MOBILE_NUMBER, lastName: "Dela Cruz" },
  });

  it("keeps a WITHHELD number out of the row for every audit reader", () => {
    // Both a reader with §51's contact grant and one without: `WITHHELD` is
    // unconditional, which is stronger than `restrictedTo` and is what
    // `renderValue` tests before anything else.
    for (const grants of [[AUDIT_READ], [AUDIT_READ, "org:resident:update"]]) {
      const rendered = row(MERGED, reader(grants));

      expect(rendered).not.toContain(MOBILE_NUMBER);
      // The *fact* of the change still travels, which is the convention §73
      // settled: the field is named and the value is not.
      expect(rendered).toContain("Mobile number: None → Not shown");
    }
  });

  it("still renders the fields beside it, so nothing is lost by withholding", () => {
    expect(row(MERGED, reader([AUDIT_READ]))).toContain("Last name: Cruz → Dela Cruz");
  });

  /**
   * §46's one `restrictedTo` field, which is the other half of the rule: the
   * field is not blanked, it is **absent**, so a reader who may not see it is
   * not told there is something not to see.
   */
  const INVITED = entry({
    entityType: "user_invitation",
    entityId: "0192f0e1-4c2a-7f3b-8a11-0000000000f1",
    action: "user.invited",
    changedFields: ["emailAddress", "role"],
    previousValues: null,
    newValues: { emailAddress: EMAIL_ADDRESS, role: "org:barangay_employee" },
  });

  it("keeps a restricted address out of the row for a reader without the grant", () => {
    const rendered = row(INVITED, reader([AUDIT_READ]));

    expect(rendered).not.toContain(EMAIL_ADDRESS);
    // Absent, not blanked: no label either (`renderAuditChanges` drops it).
    expect(rendered).not.toContain("Email address");
    // And the rest of the entry is still there, so the row is still a row.
    expect(rendered).toContain("Role: Barangay Employee");
  });

  it("serves it to the reader §21.3 does entitle to it", () => {
    // The mirror image, so the assertion above cannot pass merely because the
    // rendering is broken for everybody.
    expect(row(INVITED, reader([AUDIT_READ, "org:user:invite"]))).toContain(EMAIL_ADDRESS);
  });
});

/* -------------------------------------------------------------------------
 * 2. The shortcut, refused structurally
 * ---------------------------------------------------------------------- */

describe("the export cannot reach the raw value columns", () => {
  const EXPORT_DIRECTORY = join(process.cwd(), "src/app/api/audit-logs/export");

  /**
   * The source with its comments removed, because the prose is allowed to name
   * what the code may not.
   *
   * `./payload.ts` explains at length *why* `AuditEntryPayload` omits the three
   * raw columns, and naming them is the only way to explain it — a scan over
   * the raw text would therefore fail on the very docblock that states the
   * rule, and the obvious repair is to stop writing the rule down. So the
   * comments come off first and the assertion is about statements.
   *
   * Line comments are taken to the end of their line, which would truncate a
   * string literal containing `//`. That can only ever *hide* text from the
   * scan, so the guard below checks that the stripped source still holds the
   * statements this file asserts on — a stripper that ate the code cannot pass
   * silently.
   */
  const withoutComments = (source: string): string =>
    source.replaceAll(/\/\*[\s\S]*?\*\//g, " ").replaceAll(/\/\/[^\n]*/g, " ");

  const sources = readdirSync(EXPORT_DIRECTORY, { withFileTypes: true })
    .filter((file) => file.isFile() && file.name.endsWith(".ts"))
    .map((file) => {
      const path = join(EXPORT_DIRECTORY, file.name);

      return {
        path: relative(process.cwd(), path),
        source: readFileSync(path, "utf8"),
        statements: withoutComments(readFileSync(path, "utf8")),
      };
    });

  it("has the export's own source to scan", () => {
    // A scan over no files would make every assertion below vacuous.
    expect(sources.map(({ path }) => path).sort()).toEqual([
      "src/app/api/audit-logs/export/payload.ts",
      "src/app/api/audit-logs/export/route.ts",
    ]);
  });

  it("still has statements after the comments come off", () => {
    // The control on the stripper: if this is empty the scan below proves
    // nothing at all.
    const statements = sources.map(({ statements: text }) => text).join("\n");

    expect(statements).toContain("csvDocumentStream");
    expect(statements).toContain("openAuditTrailExport");
    expect(statements).toContain("recordReportExport");
  });

  it.each(["previousValues", "newValues", "changedFields", "previous_value", "new_value"])(
    "names %s nowhere in the export",
    (column) => {
      // Not a style rule: the rows are built from `AuditEntryPayload`, which
      // omits all three, so naming one here means somebody has widened that
      // type or gone around it. Either is the shortcut this ticket forbids.
      const offenders = sources
        .filter(({ statements }) => statements.includes(column))
        .map(({ path }) => path);

      expect(offenders).toEqual([]);
    },
  );

  it("builds every row through the viewer's own serialisation", () => {
    const payload = sources.find(({ path }) => path.endsWith("payload.ts"))!.statements;

    // The positive half of the rule: the rows come from `auditEntryPayload`,
    // which is where `renderAuditChanges` and §73's restriction are applied. A
    // second call to `renderAuditChanges` here would be a second audience to
    // get wrong, and there is deliberately none.
    expect(payload).toContain("auditEntryPayload(entry, reader");
    expect(payload).not.toContain("renderAuditChanges(");
  });

  it("serialises an entry into a payload that has no raw column to read", () => {
    // The type says so; this says so at runtime, for the reader who wonders
    // whether the `Omit` survives the spread inside `auditEntryPayload`.
    const payload = auditEntryPayload(
      entry({ changedFields: ["mobileNumber"], newValues: { mobileNumber: MOBILE_NUMBER } }),
      reader([AUDIT_READ]),
      null,
    );

    expect(Object.keys(payload)).not.toContain("previousValues");
    expect(Object.keys(payload)).not.toContain("newValues");
    expect(Object.keys(payload)).not.toContain("changedFields");
    expect(JSON.stringify(payload)).not.toContain(MOBILE_NUMBER);
  });
});

/* -------------------------------------------------------------------------
 * 3. The reader's vocabulary
 * ---------------------------------------------------------------------- */

describe("the file speaks the reader's language and not the column's", () => {
  it("labels the action, the subject and the field", () => {
    const cells = auditExportCells(
      auditEntryPayload(
        entry({
          entityType: "classification_thresholds",
          entityId: null,
          action: "classification_thresholds.updated",
          changedFields: ["seniorMinAge"],
          previousValues: { seniorMinAge: 60 },
          newValues: { seniorMinAge: 58 },
        }),
        reader([AUDIT_READ]),
        null,
      ),
    );

    // The whole row, so a column silently added or reordered fails here too.
    expect(cells).toEqual([
      "Jan 2, 2026, 11:04 AM",
      auditActionLabel("classification_thresholds.updated"),
      "Resident classification thresholds",
      "",
      "user_2clerk",
      "Barangay Employee",
      "Youngest age classified a senior citizen: 60 → 58",
    ]);
    // The stored keys are nowhere in it — ticket 104's rule, carried into the
    // file.
    expect(cells.join(" ")).not.toContain("classification_thresholds.updated");
    expect(cells.join(" ")).not.toContain("seniorMinAge");
  });

  it("has a cell for every heading, so a withheld field cannot shift a column", () => {
    const cells = auditExportCells(auditEntryPayload(entry(), reader([AUDIT_READ]), null));

    expect(cells).toHaveLength(AUDIT_EXPORT_HEADER.length);
  });

  it("names the three kinds of actor the way the viewer does", () => {
    const of = (overrides: Partial<AuditEntry>) =>
      auditExportCells(auditEntryPayload(entry(overrides), reader([AUDIT_READ]), null))[4];

    expect(of({})).toBe("user_2clerk");
    // Somebody acted and this tenant cannot say who. Saying the system did
    // would be a false statement in an audit trail rather than a missing one.
    expect(of({ actor: { kind: "ROLE_ONLY" } })).toBe("Not identified");
    expect(of({ actor: { kind: "SYSTEM" }, actorRole: null })).toBe("The system");
  });

  it("names an unlabelled action as itself rather than as nothing", () => {
    // `auditActionLabel` falls back to the stored value, which is more use to a
    // reader than an empty cell — the same degradation the screen has
    // (CODING_STANDARDS 2.1).
    expect(auditActionLabel("something.unheard_of")).toBe("something.unheard_of");
  });

  it("renders a creation with one side and an edit with two", () => {
    expect(
      auditChangesText({
        hasPrevious: false,
        fields: [
          {
            field: "lastName",
            label: "Last name",
            previous: null,
            next: { kind: "TEXT", text: "Cruz" },
          },
        ],
      }),
    ).toBe("Last name: Cruz");

    expect(
      auditChangesText({
        hasPrevious: true,
        fields: [
          {
            field: "lastName",
            label: "Last name",
            previous: { kind: "NONE" },
            next: { kind: "TEXT", text: "Cruz" },
          },
        ],
      }),
    ).toBe("Last name: None → Cruz");
  });

  it("puts one changed field per line, which the encoder quotes", () => {
    // The case `@/modules/reports/csv` exists for: a newline inside a field
    // shears the row when it is joined naively.
    expect(
      auditChangesText({
        hasPrevious: false,
        fields: [
          { field: "a", label: "First", previous: null, next: { kind: "TEXT", text: "1" } },
          {
            field: "b",
            label: "Second",
            previous: null,
            next: { kind: "LIST", items: ["x", "y"] },
          },
        ],
      }),
    ).toBe("First: 1\nSecond: x, y");
  });

  it("says nothing for an entry that moved no field", () => {
    // §46 records that an actor invoked a mutation even when it moved nothing,
    // and such an entry is served by its action and its subject alone.
    expect(auditChangesText({ hasPrevious: true, fields: [] })).toBe("");
  });
});
