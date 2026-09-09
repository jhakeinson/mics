import { describe, expect, it } from "vitest";

import { updateBrandingInput } from "@/modules/branding/contract";

/**
 * Ticket #39 (PRD §17.2, §19, story 7): what an administrator may send to
 * change their municipality's branding, and what comes back when they send
 * something a tenant cannot be published with.
 *
 * The contract is the boundary (CODING_STANDARDS 2.4) and it is pure, so the
 * whole of story 7 — an unreadable colour is refused with an explanation
 * against the field it belongs to — is arithmetic here rather than a
 * screenshot. The route parses this same schema, and so does the editor
 * (#40): one contract, so the browser's message and the server's refusal
 * cannot disagree.
 */

/** The one issue reported against a field, or nothing. */
function issueFor(patch: unknown, field: string): { path: string; message: string } | null {
  const parsed = updateBrandingInput.safeParse(patch);

  if (parsed.success) {
    return null;
  }

  const issue = parsed.error.issues.find((candidate) => candidate.path[0] === field);

  return issue === undefined ? null : { path: issue.path.join("."), message: issue.message };
}

describe("a branding colour", () => {
  it("is accepted as hex and reaches the module typed", () => {
    const parsed = updateBrandingInput.parse({ primaryColor: "#1d4ed8" });

    expect(parsed).toEqual({ primaryColor: "#1d4ed8" });
  });

  it.each([
    ["not hex at all", "cornflowerblue"],
    ["a colour function", "oklch(0.5 0.2 250)"],
    // The four values CODING_STANDARDS 2.3 exists for: a style declaration
    // cannot be closed, reopened or given a URL to fetch by a branding field.
    ["a closed declaration", "#1d4ed8; background: url(https://evil.example/x)"],
    ["a comment escape", "#1d4ed8 */"],
    ["a url", "url(https://evil.example/x)"],
    ["an expression", "expression(alert(1))"],
    // Alpha makes the contrast arithmetic depend on what is painted beneath,
    // so a translucent colour could never be shown to be readable.
    ["eight-digit hex", "#1d4ed880"],
  ])("is refused when it is %s", (_case, value) => {
    expect(issueFor({ primaryColor: value }, "primaryColor")).toMatchObject({
      path: "primaryColor",
    });
  });

  it("is refused when neither the light nor the dark text colour is readable on it", () => {
    // Mid-grey: 4.5:1 against neither of the two theme text colours.
    const issue = issueFor({ secondaryColor: "#767676" }, "secondaryColor");

    expect(issue?.path).toBe("secondaryColor");
    expect(issue?.message).toContain("readable text");
  });

  it.each([
    ["an explicit null", null],
    // What a form sends when the administrator empties the input; refusing it
    // would leave a colour unclearable through the editor (#40).
    ["an emptied input", ""],
  ])("is cleared back to the platform theme by %s", (_case, value) => {
    expect(updateBrandingInput.parse({ accentColor: value })).toEqual({ accentColor: null });
  });

  it("names every unusable colour, not only the first", () => {
    const parsed = updateBrandingInput.safeParse({
      primaryColor: "chartreuse",
      secondaryColor: "#767676",
      accentColor: "#0e7490",
    });

    expect(parsed.success).toBe(false);
    expect(
      parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join(".")),
    ).toEqual(["primaryColor", "secondaryColor"]);
  });
});
