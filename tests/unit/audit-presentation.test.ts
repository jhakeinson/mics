import { describe, expect, it } from "vitest";

import {
  auditActionLabel,
  auditActionSummary,
  auditEntityLabel,
  renderAuditChanges,
  type AuditAudience,
  type AuditChangeSource,
} from "@/modules/audit/contract";
import { buildAuditDiff } from "@/modules/audit/diff";

/**
 * Ticket #104 (PRD §46, §73): an audit entry says which fields changed, in the
 * reader's vocabulary.
 *
 * Pure, and tested directly (CODING_STANDARDS 8.1): the presentation layer
 * takes three jsonb values and a reader's grants and returns plain data, so
 * every case below is a fact about the rendering rather than about a route.
 * `tests/unit/audit-diff.test.ts` is the half below this one —
 * `buildAuditDiff`'s nulls, additions and unchanged keys — and the two are
 * deliberately separate files, because the rule that an unchanged field is
 * never reported is enforced *there*, before the row is written, and the tests
 * here only prove that nothing above it puts one back.
 *
 * `tests/unit/audit-presentation-coverage.test.ts` is the third piece: it
 * checks the map against the entity types and actions the modules actually
 * declare.
 */

/**
 * `WITHHELD_MARKER` as `@/modules/residents/auditable` writes it, spelled
 * out rather than imported: that module reaches the audit barrel and so the
 * database client, which a unit test has no environment for. Spelling it costs
 * nothing here, because the rendering deliberately does not read it — the
 * field's kind decides, not the value (see the merge case below).
 */
const WITHHELD_MARKER = "[withheld]";

/** A reader holding nothing but the grant that got them onto the trail. */
const AUDIT_READER: AuditAudience = {
  holds: (permission) => permission === "org:audit:read",
};

/** A municipal administrator, who holds every §21.3 grant. */
const ADMINISTRATOR: AuditAudience = { holds: () => true };

function render(
  entry: Partial<AuditChangeSource> & Pick<AuditChangeSource, "entityType" | "action">,
  audience: AuditAudience = AUDIT_READER,
) {
  return renderAuditChanges(
    {
      previousValues: {},
      newValues: {},
      changedFields: [],
      ...entry,
    },
    audience,
  );
}

describe("the entity's and the action's own words", () => {
  it("names an entity type in the reader's vocabulary", () => {
    expect(auditEntityLabel("classification_thresholds")).toBe(
      "Resident classification thresholds",
    );
    expect(auditEntityLabel("municipality_domain")).toBe("Domain");
  });

  it("gives §40's thresholds a phrase that answers why a classification moved", () => {
    // The entry #106 leans on: a municipality-wide settings change with no
    // resident behind it (ADR-0020, ADR-0021).
    expect(auditActionLabel("classification_thresholds.updated")).toBe("Thresholds changed");
    expect(auditActionSummary("classification_thresholds.updated")).toContain(
      "without anybody editing their records",
    );
  });

  it("falls back to the stored value for a type this build has never heard of", () => {
    // `entity_type` and `action` are text columns, so a newer deployment's row
    // is readable rather than a 500 on a read surface.
    expect(auditEntityLabel("household")).toBe("household");
    expect(auditActionLabel("household.created")).toBe("household.created");
    expect(auditActionSummary("household.created")).toBeNull();
  });
});

describe("which fields reach the reader", () => {
  it("labels every changed field and shows no column name", () => {
    const rendered = render({
      entityType: "resident",
      action: "resident.updated",
      previousValues: { dateOfBirth: "1990-04-02", purokSitio: "Purok 1" },
      newValues: { dateOfBirth: "1990-04-20", purokSitio: "Purok 3" },
      changedFields: ["dateOfBirth", "purokSitio"],
    });

    expect(rendered.fields.map((field) => field.label)).toEqual([
      "Date of birth",
      "Purok / Sitio",
    ]);
  });

  it("carries only the keys changed_fields names, never the rest of the record", () => {
    const rendered = render({
      entityType: "barangay",
      action: "barangay.updated",
      previousValues: { name: "Poblacion", psgcCode: "012345678" },
      // A value column that carries a key the row did not report as changed is
      // not something `buildAuditDiff` writes; the renderer works from
      // `changed_fields` so it could not disclose one if it were.
      newValues: { name: "Poblacion Uno", psgcCode: "012345678" },
      changedFields: ["name"],
    });

    expect(rendered.fields.map((field) => field.field)).toEqual(["name"]);
  });

  it("drops a field the presentation map has no words for", () => {
    const rendered = render({
      entityType: "barangay",
      action: "barangay.updated",
      previousValues: { councilSize: 7 },
      newValues: { councilSize: 9 },
      changedFields: ["councilSize"],
    });

    // Shown as `councilSize` it would be the column name #104 forbids, so it
    // is not shown. Nothing catches an unlabelled *field* — see
    // `renderAuditChanges`'s own note — so this is the degradation, not a
    // guarantee that it cannot happen.
    expect(rendered.fields).toEqual([]);
  });

  it("reports no fields for an event that changed none", () => {
    // `writeAuditLog` accepts a null diff: §46 records that an actor invoked a
    // mutation even when the mutation moved nothing.
    expect(render({ entityType: "branding", action: "branding.updated", changedFields: null }))
      .toEqual({ hasPrevious: true, fields: [] });
  });
});

describe("a creation, a clearing and an absence", () => {
  it("renders a creation with no before side", () => {
    const diff = buildAuditDiff(null, { name: "Poblacion", psgcCode: "012345678" });

    const rendered = render({
      entityType: "barangay",
      action: "barangay.created",
      ...diff!,
    });

    expect(rendered.hasPrevious).toBe(false);
    expect(rendered.fields.map((field) => field.previous)).toEqual([null, null]);
    expect(rendered.fields[0]?.next).toEqual({ kind: "TEXT", text: "Poblacion" });
  });

  it("renders a cleared value as cleared rather than as blank", () => {
    const rendered = render({
      entityType: "barangay",
      action: "barangay.updated",
      previousValues: { address: "Rizal Street" },
      newValues: { address: null },
      changedFields: ["address"],
    });

    expect(rendered.hasPrevious).toBe(true);
    expect(rendered.fields[0]).toEqual({
      field: "address",
      label: "Address",
      previous: { kind: "TEXT", text: "Rizal Street" },
      // A case of its own rather than the empty string, so a surface has to
      // give it a word instead of rendering an empty cell.
      next: { kind: "NONE" },
    });
  });

  it("renders an addition — a field the record did not have — with an empty before side", () => {
    const rendered = render({
      entityType: "barangay",
      action: "barangay.updated",
      previousValues: { contactInformation: null },
      newValues: { contactInformation: "0917 000 0000" },
      changedFields: ["contactInformation"],
    });

    expect(rendered.fields[0]?.previous).toEqual({ kind: "NONE" });
  });
});

describe("values render as themselves, not as storage", () => {
  it("renders a date as a date", () => {
    const rendered = render({
      entityType: "resident",
      action: "resident.updated",
      previousValues: { dateOfBirth: "1990-04-02" },
      newValues: { dateOfBirth: "1990-04-20" },
      changedFields: ["dateOfBirth"],
    });

    expect(rendered.fields[0]?.previous).toEqual({ kind: "TEXT", text: "April 2, 1990" });
    expect(rendered.fields[0]?.next).toEqual({ kind: "TEXT", text: "April 20, 1990" });
  });

  it("renders a boolean as the words each side of it means", () => {
    const rendered = render({
      entityType: "resident",
      action: "resident.updated",
      previousValues: { mobileNumberRecorded: false },
      newValues: { mobileNumberRecorded: true },
      changedFields: ["mobileNumberRecorded"],
    });

    expect(rendered.fields[0]?.label).toBe("Mobile number on file");
    expect(rendered.fields[0]?.previous).toEqual({ kind: "TEXT", text: "None on file" });
    expect(rendered.fields[0]?.next).toEqual({ kind: "TEXT", text: "On file" });
  });

  it("renders an enumeration in the domain's vocabulary", () => {
    const rendered = render({
      entityType: "resident",
      action: "resident.updated",
      previousValues: { civilStatus: "SINGLE", sex: "FEMALE" },
      newValues: { civilStatus: "MARRIED", sex: "MALE" },
      changedFields: ["civilStatus", "sex"],
    });

    expect(rendered.fields.map((field) => field.next)).toEqual([
      { kind: "TEXT", text: "Married" },
      { kind: "TEXT", text: "Male" },
    ]);
  });

  it("renders a number as itself", () => {
    const rendered = render({
      entityType: "classification_thresholds",
      action: "classification_thresholds.updated",
      previousValues: { seniorMinAge: 60 },
      newValues: { seniorMinAge: 65 },
      changedFields: ["seniorMinAge"],
    });

    expect(rendered.fields[0]?.label).toBe("Youngest age classified a senior citizen");
    expect(rendered.fields[0]?.next).toEqual({ kind: "TEXT", text: "65" });
  });

  it("renders an identifier as one, so a surface can set it apart from prose", () => {
    const rendered = render({
      entityType: "user",
      action: "user.assigned",
      previousValues: { barangayId: null },
      newValues: { barangayId: "0192f0e1-4c2a-7f3b-8a11-000000000009" },
      changedFields: ["barangayId"],
    });

    expect(rendered.fields[0]?.label).toBe("Barangay");
    expect(rendered.fields[0]?.next).toEqual({
      kind: "IDENTIFIER",
      text: "0192f0e1-4c2a-7f3b-8a11-000000000009",
    });
  });

  it("renders an empty list as none rather than as an empty row", () => {
    // §53's merge writes both of these on purpose, so a reader can tell "none"
    // from "this build did not record it".
    const rendered = render({
      entityType: "resident",
      action: "resident.merged",
      previousValues: { agreedFields: null, resolvedCandidateIds: null },
      newValues: { agreedFields: [], resolvedCandidateIds: [] },
      changedFields: ["agreedFields", "resolvedCandidateIds"],
    });

    expect(rendered.fields.map((field) => field.next)).toEqual([
      { kind: "NONE" },
      { kind: "NONE" },
    ]);
  });

  it("renders an empty object as none rather than as the literal braces", () => {
    // `chosenFrom` is `{}` when the two records agreed about every field, and
    // `{}` on a screen is the raw storage #104 keeps off it.
    const rendered = render({
      entityType: "resident",
      action: "resident.merged",
      previousValues: { chosenFrom: null },
      newValues: { chosenFrom: {} },
      changedFields: ["chosenFrom"],
    });

    expect(rendered.fields[0]?.next).toEqual({ kind: "NONE" });
  });

  it("labels a merge's field-by-field choices in §39's own words", () => {
    const rendered = render({
      entityType: "resident",
      action: "resident.merged",
      previousValues: { chosenFrom: null },
      newValues: { chosenFrom: { purokSitio: "0192f0e1-4c2a-7f3b-8a11-00000000000f" } },
      changedFields: ["chosenFrom"],
    });

    expect(rendered.fields[0]?.next).toEqual({
      kind: "DETAILS",
      entries: [
        { label: "Purok / Sitio", text: "0192f0e1-4c2a-7f3b-8a11-00000000000f" },
      ],
    });
  });

  it("labels a merge's agreed fields in §39's own words", () => {
    const rendered = render({
      entityType: "resident",
      action: "resident.merged",
      previousValues: { agreedFields: null },
      newValues: { agreedFields: ["lastName", "dateOfBirth"] },
      changedFields: ["agreedFields"],
    });

    expect(rendered.fields[0]?.next).toEqual({
      kind: "LIST",
      items: ["Last name", "Date of birth"],
    });
  });

  it("leaves an unparseable date as it was stored rather than guessing", () => {
    const rendered = render({
      entityType: "resident",
      action: "resident.updated",
      previousValues: { dateOfBirth: null },
      newValues: { dateOfBirth: "not a day" },
      changedFields: ["dateOfBirth"],
    });

    expect(rendered.fields[0]?.next).toEqual({ kind: "TEXT", text: "not a day" });
  });
});

describe("a changed field that names a dimension rather than a column", () => {
  it("renders a flag's role targeting as what the administrator changed", () => {
    // ADR-0009 and ADR-0011: `config` and `roles` share one jsonb column, and
    // the flag's writer diffs over the three dimensions a super administrator
    // writes — so `changed_fields` says `roles` and the renderer works from
    // that rather than mapping it back onto a column.
    const rendered = render({
      entityType: "feature_flag",
      action: "feature_flag.updated",
      previousValues: { roles: ["org:municipal_admin"] },
      newValues: { roles: ["org:municipal_admin", "org:barangay_admin"] },
      changedFields: ["roles"],
    });

    expect(rendered.fields[0]?.label).toBe("Role targeting");
    expect(rendered.fields[0]?.next).toEqual({
      kind: "LIST",
      items: ["Municipal Admin", "Barangay Admin"],
    });
  });

  it("renders a flag's parameters as their own labelled entries", () => {
    const rendered = render({
      entityType: "feature_flag",
      action: "feature_flag.updated",
      previousValues: { config: null },
      newValues: { config: { rolloutPercentage: 25 } },
      changedFields: ["config"],
    });

    expect(rendered.fields[0]?.next).toEqual({
      kind: "DETAILS",
      entries: [{ label: "rolloutPercentage", text: "25" }],
    });
  });
});

describe("a value the reader is not entitled to", () => {
  it("names a replaced contact number and withholds it on both sides", () => {
    // §73's convention, settled in Phase 6: the field name is not the secret,
    // the value is. `auditableEditDiff` writes the marker on both sides for
    // exactly this case.
    const rendered = render({
      entityType: "resident",
      action: "resident.updated",
      previousValues: { mobileNumber: WITHHELD_MARKER },
      newValues: { mobileNumber: WITHHELD_MARKER },
      changedFields: ["mobileNumber"],
    });

    expect(rendered.fields).toEqual([
      {
        field: "mobileNumber",
        label: "Mobile number",
        previous: { kind: "WITHHELD" },
        next: { kind: "WITHHELD" },
      },
    ]);
  });

  it("does not filter a replaced contact number out as unchanged", () => {
    // The two sides render identically, which is the whole risk: a renderer
    // that dropped fields whose sides looked alike would lose the one change
    // §73 went to the trouble of recording.
    const rendered = render({
      entityType: "resident",
      action: "resident.updated",
      previousValues: { mobileNumber: WITHHELD_MARKER },
      newValues: { mobileNumber: WITHHELD_MARKER },
      changedFields: ["mobileNumber"],
    });

    expect(rendered.fields).toHaveLength(1);
  });

  it("withholds a number even from a row that stored a real one", () => {
    // §53's merge records the survivor's whole §39 record, mobile number
    // included (#96). A reader holding `org:audit:read` is not entitled to it
    // whatever the row says, so the field's kind decides and the value never
    // does.
    const rendered = render(
      {
        entityType: "resident",
        action: "resident.merged",
        previousValues: { mobileNumber: "09170000001" },
        newValues: { mobileNumber: "09170000002" },
        changedFields: ["mobileNumber"],
      },
      ADMINISTRATOR,
    );

    expect(rendered.fields[0]?.previous).toEqual({ kind: "WITHHELD" });
    expect(rendered.fields[0]?.next).toEqual({ kind: "WITHHELD" });
    expect(JSON.stringify(rendered)).not.toContain("0917");
  });

  it("still reports that no number was on file, which is not a disclosure", () => {
    const rendered = render({
      entityType: "resident",
      action: "resident.updated",
      previousValues: { mobileNumber: null },
      newValues: { mobileNumber: WITHHELD_MARKER },
      changedFields: ["mobileNumber"],
    });

    expect(rendered.fields[0]?.previous).toEqual({ kind: "NONE" });
    expect(rendered.fields[0]?.next).toEqual({ kind: "WITHHELD" });
  });

  it("leaves a restricted field out of the entry a reader without the grant is served", () => {
    // The invitee's address is put on the wire by exactly one surface,
    // `POST /api/users/invitations`, which requires `org:user:invite`. A
    // municipal employee and a barangay administrator hold `org:audit:read`
    // and not that, so the trail must not be the side door.
    const rendered = render({
      entityType: "user_invitation",
      action: "user.invited",
      previousValues: { emailAddress: null, role: null },
      newValues: { emailAddress: "clerk@example.gov.ph", role: "org:barangay_employee" },
      changedFields: ["emailAddress", "role"],
    });

    expect(rendered.fields.map((field) => field.field)).toEqual(["role"]);
    // Absent, not blanked: the reader is not told there is something not to
    // see (§73).
    expect(JSON.stringify(rendered)).not.toContain("emailAddress");
    expect(JSON.stringify(rendered)).not.toContain("example.gov.ph");
  });

  it("serves the same field to a reader who does hold the grant", () => {
    const rendered = render(
      {
        entityType: "user_invitation",
        action: "user.invited",
        previousValues: { emailAddress: null },
        newValues: { emailAddress: "clerk@example.gov.ph" },
        changedFields: ["emailAddress"],
      },
      ADMINISTRATOR,
    );

    expect(rendered.fields[0]).toEqual({
      field: "emailAddress",
      label: "Email address",
      previous: null,
      next: { kind: "TEXT", text: "clerk@example.gov.ph" },
    });
  });
});

describe("the diff it renders is the diff that was written", () => {
  it("never reports a field that did not move", () => {
    // End to end over the two pure halves: the projection that was re-sent
    // unchanged is dropped by `buildAuditDiff` before the row exists, and
    // nothing in the rendering puts it back.
    const diff = buildAuditDiff(
      { name: "Poblacion", psgcCode: "012345678", address: "Rizal Street" },
      { name: "Poblacion Uno", psgcCode: "012345678", address: "Rizal Street" },
    );

    const rendered = render({
      entityType: "barangay",
      action: "barangay.updated",
      ...diff!,
    });

    expect(rendered.fields.map((field) => field.field)).toEqual(["name"]);
  });
});
