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

type Previewed = typeof TYPED & { logoUrl?: string | null };

function markup(values: Previewed): string {
  return renderToStaticMarkup(
    <BrandingPreview municipalityName={SAN_ROQUE} branding={values} />,
  );
}

/** The declarations the layout would publish for the same three colours. */
function published(values: Previewed): Record<string, string> {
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

    // On the preview's own outermost element and nowhere else: a `<style>`
    // element or an `:root` rule would repaint the page the editor is on, which
    // is the opposite of a preview.
    expect(rendered).toMatch(/^<div [^>]*style="[^"]*--primary:/);
    expect(rendered).not.toContain("<style");
    expect(rendered).not.toContain(":root");
  });

  it("shows the seal the tenant already has, which is not one of the inputs", () => {
    // The chrome that will be published includes the stored logo (#41 owns the
    // upload), so a preview without it would differ from the published header.
    expect(markup({ ...TYPED, logoUrl: "/brand/san-roque-logo.svg" })).toContain(
      'src="/brand/san-roque-logo.svg"',
    );
  });

  it("promises no chart colour, because the emitter delivers none (ADR-0025)", () => {
    const rendered = markup(TYPED);

    // Both halves matter: the preview must not declare a token the layout
    // will not, and must not tell the administrator in words that it will.
    for (const series of [1, 2, 3, 4, 5]) {
      expect(rendered).not.toContain(`--chart-${series}:`);
    }
    expect(rendered).toContain("they keep the platform");
  });

  it("says the same thing about charts while the palette is refused", () => {
    // The sentence describes what the three colours paint, not what the sample
    // is currently painted in, so it has to stay true in the state where the
    // sample is entirely on the platform theme — otherwise the two notes
    // contradict each other.
    const refused = markup({ ...TYPED, accentColor: "" });

    expect(refused).toContain("they keep the platform");
    expect(refused).toContain("Showing the platform");
  });

  it("says why it is showing the platform's colours instead of the municipality's", () => {
    // Silently painting the platform theme would read as the editor ignoring
    // what was typed (stories 6, 7).
    expect(markup({ ...TYPED, accentColor: "" })).toContain("Showing the platform");
    expect(markup(TYPED)).not.toContain("Showing the platform");
  });

  it("previews the navigation rail using the --sidebar-* tokens (#45)", () => {
    const rendered = markup(TYPED);

    expect(rendered).toContain("bg-sidebar");
    expect(rendered).toContain("bg-sidebar-primary");
    expect(rendered).toContain("border-sidebar-border");
    expect(rendered).toContain("navigation");
    expect(rendered).toContain("--sidebar-primary:");
  });
});
