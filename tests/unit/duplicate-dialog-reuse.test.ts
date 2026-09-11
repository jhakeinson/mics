import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * §43's dialog is **one** dialog, on both of the forms that can raise it (PRD
 * §42, §43, §45; #93, #94).
 *
 * #94's instruction was reuse rather than reimplementation, and two of its
 * acceptance criteria are properties of *where the component is rendered*
 * rather than of what any function returns: the edit form reuses the
 * registration form's dialog, and cancelling preserves the edited values. Both
 * are structural, and both regress silently — a second copy of the markup, or a
 * dialog rendered in place of the inputs, would look right in every unit and
 * integration test there is and would cost a clerk their whole correction.
 *
 * Asserted against the source for the reason
 * `tests/unit/duplicate-dialog.test.tsx` gives for testing `DuplicateComparison`
 * rather than `DuplicateDialog`: the unit project runs in Node with no DOM, and
 * Radix renders a dialog's content through a portal that is `null` on the
 * server. `tests/e2e/duplicate-dialog.spec.ts` is the browser half for the
 * registration form, and it is where the cancel is exercised on the inputs
 * themselves; that spec's own note explains why the cases needing a second
 * fixture account live in the other two suites instead, and #94's edit form is
 * one of them until an authenticated edit fixture exists.
 */

const source = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../src/${path}`, import.meta.url)), "utf8");

const FORMS = [
  ["the registration form", "app/residents/new/register-form.tsx"],
  ["the edit form", "app/residents/[id]/edit/edit-form.tsx"],
] as const;

describe("both resident forms raise the same §43 dialog", () => {
  it.each(FORMS)("%s imports it rather than drawing one", (_name, path) => {
    const text = source(path);

    // `[^}]` already spans newlines, so the multi-line import needs no `s`
    // flag — which `next build`'s own TypeScript target would refuse anyway.
    expect(text).toMatch(
      /import \{[^}]*\bDuplicateDialog\b[^}]*\} from "[^"]*duplicate-dialog"/,
    );
    expect(text).toContain("<DuplicateDialog");
    // §43's title is the dialog's own words and must appear nowhere else: a
    // form spelling it again is a form that has grown its own copy.
    expect(text).not.toContain("Possible duplicate resident");
  });

  /**
   * The dialog renders **after** the `</form>`, which is what makes *Cancel*
   * free: the inputs are still mounted behind it, holding everything that was
   * typed (§7's story 6). Rendered in their place, a cancel would be a form
   * remounted from its initial values — the correction lost, with nothing
   * failing.
   */
  it.each(FORMS)("%s renders it beside the inputs, not in place of them", (_name, path) => {
    const text = source(path);

    expect(text.indexOf("<DuplicateDialog")).toBeGreaterThan(text.indexOf("</form>"));
  });

  /**
   * Cancelling closes the warning and does nothing else. A `setValues` on that
   * path — a reset, or a re-read of the record — is the one thing that would
   * turn §43's third choice into lost work.
   */
  it.each(FORMS)("%s cancels by closing the warning and nothing more", (_name, path) => {
    expect(source(path)).toContain("onCancel={() => setWarning(null)}");
  });

  /**
   * The proceed sends the ids of the candidates the clerk was actually shown,
   * on both forms, which is what closes the window between the two submissions
   * (`duplicateConfirmation`). A blanket confirmation would save past a warning
   * nobody read.
   */
  it.each(FORMS)("%s acknowledges the candidates by id", (_name, path) => {
    expect(source(path)).toContain(
      "warning.candidates.map((candidate) => candidate.resident.id)",
    );
  });
});
