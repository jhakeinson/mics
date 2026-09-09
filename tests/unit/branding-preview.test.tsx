import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { BrandingPreview } from "@/components/branding/branding-preview";
import { EMPTY_BRANDING_VALUES } from "@/app/settings/branding/form";
import { brandingTokenDeclarations } from "@/modules/branding/token-declarations";
import { DESIGN_TOKEN_NAMES } from "@/modules/branding/tokens";

/**
 * Ticket #40 (PRD §17.2, §64.1, story 6): the preview an administrator judges
 * a palette by before publishing it.
 *
 * The point of the ticket is that the preview is not an approximation. It
 * renders #38's chrome from the values in the form and paints it with the
 * declarations `brandingTokenDeclarations` emits — the same function the
 * layout root goes through — so what is judged here is what the layout will
 * publish. That is asserted two ways below: the whole token contract is
 * declared, and the values are the emitter's own.
 *
 * On a wrapper element rather than `:root`, which is the other half of story
 * 6: an unsaved palette must colour the sample and nothing else on the page.
 */

const SAN_ROQUE = "Municipality of San Roque";

const TYPED = {
  ...EMPTY_BRANDING_VALUES,
  appName: "San Roque Municipal Information System",
  headerText: "Serving the people of San Roque",
  footerText: "Local Government Unit of San Roque",
  primaryColor: "#1d4ed8",
  secondaryColor: "#0e7490",
  accentColor: "#b45309",
};

function markup(values: typeof TYPED): string {
  return renderToStaticMarkup(
    <BrandingPreview municipalityName={SAN_ROQUE} branding={values} />,
  );
}

/** The declarations the layout would publish for the same three colours. */
function published(values: typeof TYPED): Record<string, string> {
  const emitted = brandingTokenDeclarations(values);

  if (!emitted.ok) {
    throw new Error(`the emitter refuses this palette: ${JSON.stringify(emitted.refusals)}`);
  }

  return { ...emitted.declarations };
}

describe("the preview", () => {
  it("shows the chrome the form's text would publish", () => {
    const rendered = markup(TYPED);

    expect(rendered).toContain("San Roque Municipal Information System");
    expect(rendered).toContain("Serving the people of San Roque");
    expect(rendered).toContain("Local Government Unit of San Roque");
  });

  it("names the municipality where the administrator has cleared the application name", () => {
    // The same fallback the layout applies (§19): an unbranded tenant is still
    // recognisably itself, and the preview must not promise otherwise.
    expect(markup({ ...TYPED, appName: "" })).toContain(SAN_ROQUE);
  });

  it("declares every token in the contract, so nothing in it stays on the platform theme", () => {
    const rendered = markup(TYPED);

    for (const token of DESIGN_TOKEN_NAMES) {
      expect(rendered).toContain(`--${token}:`);
    }
  });

  it("paints them with the values the layout root would publish", () => {
    const rendered = markup(TYPED);
    const declarations = published(TYPED);

    for (const [token, value] of Object.entries(declarations)) {
      expect(rendered).toContain(`${token}:${value}`);
    }
  });

  it("falls back to the platform theme while the palette is incomplete", () => {
    // Two colours chosen and one still blank is what mid-edit looks like. The
    // layout declares nothing for a palette it cannot emit in full (§64.1), and
    // an approximation here would be a preview of something that cannot be
    // published.
    expect(markup({ ...TYPED, accentColor: "" })).not.toContain("--primary:");
  });

  it("declares nothing at all for an unreadable colour", () => {
    // Mid-grey: 4.5:1 against neither of the two theme text colours.
    expect(markup({ ...TYPED, primaryColor: "#767676" })).not.toContain("--primary:");
  });

  it("keeps its palette inside itself, so nothing is changed until save", () => {
    const rendered = markup(TYPED);

    // A `<style>` element or an `:root` rule would reach the whole document;
    // the declarations belong on the preview's own wrapper.
    expect(rendered).not.toContain("<style");
    expect(rendered).not.toContain(":root");
    expect(rendered.indexOf("--primary:")).toBeLessThan(rendered.indexOf("San Roque"));
  });
});
