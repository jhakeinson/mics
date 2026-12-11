import { BrandFooter } from "@/components/chrome/brand-footer";
import { BrandHeader } from "@/components/chrome/brand-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { tenantChrome, type BrandChromeSource } from "@/modules/branding/chrome";
import { tenantThemeStyle } from "@/modules/branding/theme";
import type { BrandPalette } from "@/modules/branding/token-declarations";

/**
 * A municipality's branding as it would be published, before it is (PRD §17.2,
 * §64.1, §18; story 6).
 *
 * The point of the ticket #40 names: this is not a mock-up of the chrome, it
 * *is* the chrome — `BrandHeader` and `BrandFooter` (#38) over the tokens
 * `tenantThemeStyle` emits (#37), which is the function the layout root goes
 * through. An administrator therefore judges what will be published rather
 * than a hand-built approximation, and a change to either the chrome or the
 * emitter cannot leave the preview describing the old one.
 *
 * The declarations go on this component's own wrapper rather than on `:root`,
 * which is what makes it a preview: an unsaved palette colours the sample and
 * nothing else on the page, so nothing is changed until save.
 *
 * A palette the emitter refuses gets no style attribute, exactly as the layout
 * gives none: the surrounding page's tokens are then inherited, which is the
 * platform theme on an unbranded tenant (§64.1, story 12). Half-emitting a
 * palette would preview a page that cannot exist.
 *
 * Stateless and free of any lookup, so it renders on the server for the editor
 * and re-renders in the browser as the form changes.
 */
export function BrandingPreview({
  /** The fallback the layout applies where no application name is set (§19). */
  municipalityName,
  branding,
}: {
  municipalityName: string;
  branding: BrandChromeSource & BrandPalette;
}) {
  const chrome = tenantChrome(municipalityName, branding);
  const palette = tenantThemeStyle(branding);

  return (
    <div
      // `bg-background text-foreground`, because the tokens declared here are
      // inherited and the surrounding page is already painted in its own: an
      // unpainted wrapper would show the preview's chrome over the platform
      // theme's page colour.
      className="overflow-hidden rounded-lg border border-border bg-background text-foreground"
      style={palette}
    >
      <BrandHeader chrome={chrome} />
      <div className="flex flex-col sm:flex-row">
        {/*
          * Compact sample of the navigation rail painted with the `--sidebar-*`
          * tokens (#45): neither a `<nav>` landmark nor interactive links, so
          * it does not compete with the editor's own shell landmark or tab
          * order.
          */}
        <div
          aria-hidden="true"
          className="flex shrink-0 flex-row gap-1 border-b border-sidebar-border bg-sidebar p-3 text-xs text-sidebar-foreground sm:w-40 sm:flex-col sm:border-r sm:border-b-0"
        >
          <span className="rounded-md bg-sidebar-primary px-2.5 py-1.5 font-semibold text-sidebar-primary-foreground">
            Residents
          </span>
          <span className="rounded-md px-2.5 py-1.5 text-sidebar-foreground">Reports</span>
          <span className="rounded-md px-2.5 py-1.5 text-sidebar-foreground">Branding</span>
        </div>
        <div className="flex flex-1 flex-col gap-4 px-6 py-6">
          {/*
            * Not an `<h2>`: this is a sample of a page rather than a section of
            * the editor, and a heading here would join the editor's own outline.
            */}
          <p className="text-lg font-semibold">Residents</p>
          {/*
            * Names the exception rather than claiming every surface, because the
            * emitter does not keep that promise: `--chart-*` is outside the token
            * contract by decision (ADR-0025), so a chart on this municipality's
            * dashboard is in the platform's series colours. An administrator who
            * reads "every surface" here reports that as a bug later.
            *
            * Phrased as what the three colours paint rather than what this sample
            * is currently painted in, so it stays true in the refused-palette
            * state below, where nothing here is in the municipality's colours.
            */}
          <p className="text-sm text-muted-foreground">
            Pages, navigation, panels, buttons and links are what these three colours paint.
            Charts are not: they keep the platform&rsquo;s own series colours, so the
            categories in one stay distinguishable from each other.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" disabled>
              Add a resident
            </Button>
            <Button type="button" variant="secondary" disabled>
              Export
            </Button>
            <Badge>Active</Badge>
          </div>
          <div className="rounded-md bg-muted px-4 py-3 text-sm text-muted-foreground">
            A recessed surface, for the panels a dashboard is made of.
          </div>
        </div>
      </div>
      {palette === undefined ? (
        /*
         * Why the sample above is not in the municipality's colours. The
         * emitter declares the token contract in full or not at all (§64.1),
         * so a palette missing a colour — or holding one that cannot carry
         * readable text — renders as the platform theme; without saying so the
         * preview would look like the editor was ignoring what was typed
         * (stories 6, 7).
         */
        <p className="border-t border-border px-6 py-3 text-sm text-muted-foreground">
          Showing the platform&rsquo;s own colours. Yours appear here once all three are set
          to a shade that can carry readable text.
        </p>
      ) : null}
      <BrandFooter chrome={chrome} />
    </div>
  );
}
