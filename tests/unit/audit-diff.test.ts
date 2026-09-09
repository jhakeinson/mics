import { describe, expect, it } from "vitest";

import { buildAuditDiff } from "@/modules/audit/diff";

describe("buildAuditDiff", () => {
  it("produces no diff at all for an unchanged record (§46)", () => {
    const record = { name: "San Roque", province: "Northern Samar" };

    expect(buildAuditDiff(record, { ...record })).toBeNull();
  });

  it("omits the keys that did not change", () => {
    const diff = buildAuditDiff(
      { name: "San Roque", province: "Northern Samar" },
      { name: "City of San Roque", province: "Northern Samar" },
    );

    expect(diff).toEqual({
      previousValues: { name: "San Roque" },
      newValues: { name: "City of San Roque" },
      changedFields: ["name"],
    });
  });

  it("puts a changed key in previousValues, newValues and changedFields", () => {
    const diff = buildAuditDiff({ status: "ACTIVE" }, { status: "ARCHIVED" });

    expect(diff?.previousValues).toEqual({ status: "ACTIVE" });
    expect(diff?.newValues).toEqual({ status: "ARCHIVED" });
    expect(diff?.changedFields).toEqual(["status"]);
  });

  it("lists every changed key, in the order the after record states them", () => {
    const diff = buildAuditDiff(
      { a: 1, b: 2, c: 3 },
      { c: 30, b: 2, a: 10 },
    );

    expect(diff?.changedFields).toEqual(["c", "a"]);
  });

  it("ignores an absent key in the after record, so a partial update audits only its patch", () => {
    const diff = buildAuditDiff(
      { name: "San Roque", province: "Northern Samar" },
      { name: "City of San Roque" },
    );

    expect(diff).toEqual({
      previousValues: { name: "San Roque" },
      newValues: { name: "City of San Roque" },
      changedFields: ["name"],
    });
  });

  it("ignores an explicitly undefined key, which Drizzle also reads as 'not supplied'", () => {
    expect(buildAuditDiff({ name: "San Roque" }, { name: undefined })).toBeNull();
  });

  it("records a key the before record did not have as a null previous value", () => {
    const diff = buildAuditDiff({}, { name: "San Roque" });

    expect(diff).toEqual({
      previousValues: { name: null },
      newValues: { name: "San Roque" },
      changedFields: ["name"],
    });
  });

  it("never names a changed field that previousValues does not carry a value for", () => {
    const diff = buildAuditDiff({ name: undefined }, { name: "San Roque" });

    expect(diff?.changedFields).toEqual(["name"]);
    expect(Object.keys(diff!.previousValues)).toEqual(["name"]);
    // `undefined` would vanish on the way into jsonb, leaving a row whose
    // changed_fields names a key previous_values does not have.
    expect(JSON.parse(JSON.stringify(diff!.previousValues))).toEqual({ name: null });
  });

  it("treats a create — no before record — as every supplied key changing", () => {
    const diff = buildAuditDiff(null, { name: "San Roque", province: "Northern Samar" });

    expect(diff).toEqual({
      previousValues: { name: null, province: null },
      newValues: { name: "San Roque", province: "Northern Samar" },
      changedFields: ["name", "province"],
    });
  });

  it("distinguishes null from the empty string, which a form submits interchangeably", () => {
    const diff = buildAuditDiff({ note: null }, { note: "" });

    expect(diff?.changedFields).toEqual(["note"]);
  });

  it("compares dates by instant, not by identity", () => {
    const at = "2026-09-09T00:00:00.000Z";

    expect(buildAuditDiff({ at: new Date(at) }, { at: new Date(at) })).toBeNull();
    expect(
      buildAuditDiff({ at: new Date(at) }, { at: new Date("2026-09-10T00:00:00.000Z") })
        ?.changedFields,
    ).toEqual(["at"]);
  });

  it("compares arrays and nested objects by value, so a re-read row is not a change", () => {
    const before = { tokens: { primary: "#123456" }, roles: ["staff"] };

    expect(
      buildAuditDiff(before, { tokens: { primary: "#123456" }, roles: ["staff"] }),
    ).toBeNull();
    expect(
      buildAuditDiff(before, { tokens: { primary: "#654321" }, roles: ["staff"] })
        ?.changedFields,
    ).toEqual(["tokens"]);
    expect(
      buildAuditDiff(before, { tokens: { primary: "#123456" }, roles: ["staff", "admin"] })
        ?.changedFields,
    ).toEqual(["roles"]);
  });

  it("does not alias the caller's records into the diff it returns", () => {
    const next = { tokens: { primary: "#123456" } };
    const diff = buildAuditDiff({ tokens: { primary: "#654321" } }, next);

    next.tokens.primary = "#000000";

    expect(diff?.newValues.tokens).toEqual({ primary: "#123456" });
  });

  it("is pure: it does not touch either record it was given", () => {
    const before = { name: "San Roque" };
    const after = { name: "City of San Roque" };

    buildAuditDiff(before, after);

    expect(before).toEqual({ name: "San Roque" });
    expect(after).toEqual({ name: "City of San Roque" });
  });
});
