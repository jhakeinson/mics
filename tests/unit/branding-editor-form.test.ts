import { describe, expect, it } from "vitest";

import {
  BRANDING_FORM_FIELDS,
  brandingFormValues,
  brandingSubmission,
  EMPTY_BRANDING_VALUES,
} from "@/app/settings/branding/form";

/**
 * Ticket #40 (PRD §17, §19, stories 1, 4, 5, 7): the editor's own logic,
 * without the editor.
 *
 * A form has two jobs a browser is a poor place to test: turning a stored row
 * into what the inputs show, and turning what the inputs hold back into the
 * patch #39 accepts — including the field-level refusal story 7 asks for. Both
 * are pure here, so the whole of that behaviour is arithmetic rather than a
 * click.
 *
 * The refusal messages are not restated: they come from the shared contract,
 * which `tests/unit/branding-contract.test.ts` pins. What is asserted here is
 * that the message lands *against the field it came from*, which is the half
 * the form owns.
 */

const SEEDED = {
  appName: "San Roque Municipal Information System",
  logoUrl: "/brand/san-roque-logo.svg",
  faviconUrl: "/brand/san-roque-favicon.svg",
  primaryColor: "#1d4ed8",
  secondaryColor: "#0e7490",
  accentColor: "#b45309",
  headerText: "Serving the people of San Roque",
  footerText: "Local Government Unit of San Roque",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("the values the inputs start with", () => {
  it("are the stored branding, field for field", () => {
    expect(brandingFormValues(SEEDED)).toEqual({
      appName: SEEDED.appName,
      headerText: SEEDED.headerText,
      footerText: SEEDED.footerText,
      primaryColor: SEEDED.primaryColor,
      secondaryColor: SEEDED.secondaryColor,
      accentColor: SEEDED.accentColor,
    });
  });

  // A municipality that has never been branded is the ordinary state before an
  // administrator configures one (§64.1, story 12), and an input cannot hold
  // null.
  it("are empty for a tenant with no branding row at all", () => {
    expect(brandingFormValues(null)).toEqual(EMPTY_BRANDING_VALUES);
  });

  it("are empty for the fields a half-configured row leaves unset", () => {
    expect(brandingFormValues({ ...SEEDED, headerText: null, accentColor: null })).toMatchObject({
      headerText: "",
      accentColor: "",
      appName: SEEDED.appName,
    });
  });

  it("covers every field the editor shows and nothing else", () => {
    expect(Object.keys(EMPTY_BRANDING_VALUES).sort()).toEqual([...BRANDING_FORM_FIELDS].sort());
  });
});

describe("submitting the form", () => {
  it("sends every field, so a cleared one is cleared rather than left alone", () => {
    // §46's patch reading: a key that is not sent is *not supplied*. The editor
    // shows the whole row, so it sends the whole row — otherwise emptying an
    // input would silently leave the stored value in place.
    const submission = brandingSubmission({ ...brandingFormValues(SEEDED), headerText: "" });

    expect(submission).toEqual({
      ok: true,
      patch: {
        appName: SEEDED.appName,
        headerText: null,
        footerText: SEEDED.footerText,
        primaryColor: SEEDED.primaryColor,
        secondaryColor: SEEDED.secondaryColor,
        accentColor: SEEDED.accentColor,
      },
    });
  });

  it("clears the whole row when every input is empty", () => {
    expect(brandingSubmission(EMPTY_BRANDING_VALUES)).toEqual({
      ok: true,
      patch: {
        appName: null,
        headerText: null,
        footerText: null,
        primaryColor: null,
        secondaryColor: null,
        accentColor: null,
      },
    });
  });

  it("trims what the administrator typed rather than storing the whitespace", () => {
    expect(brandingSubmission({ ...EMPTY_BRANDING_VALUES, appName: "  San Roque  " })).toEqual({
      ok: true,
      patch: expect.objectContaining({ appName: "San Roque" }),
    });
  });

  it("refuses an unreadable colour against the field it came from (story 7)", () => {
    const submission = brandingSubmission({
      ...brandingFormValues(SEEDED),
      // Mid-grey: 4.5:1 against neither of the two theme text colours.
      secondaryColor: "#767676",
    });

    expect(submission.ok).toBe(false);
    expect(submission.ok ? null : Object.keys(submission.errors)).toEqual(["secondaryColor"]);
    expect(submission.ok ? null : submission.errors.secondaryColor).toContain("secondary colour");
  });

  it("names every unusable field at once rather than the first", () => {
    const submission = brandingSubmission({
      ...brandingFormValues(SEEDED),
      primaryColor: "cornflowerblue",
      accentColor: "#767676",
    });

    expect(submission.ok ? [] : Object.keys(submission.errors).sort()).toEqual([
      "accentColor",
      "primaryColor",
    ]);
  });

  it("refuses an application name longer than the column holds", () => {
    const submission = brandingSubmission({
      ...EMPTY_BRANDING_VALUES,
      appName: "a".repeat(121),
    });

    expect(submission.ok ? [] : Object.keys(submission.errors)).toEqual(["appName"]);
  });
});
