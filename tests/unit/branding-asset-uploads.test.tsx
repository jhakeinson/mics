import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { BrandingAssetUploads } from "@/app/settings/branding/assets";
import {
  BRANDING_ASSET_KINDS,
  BRANDING_ASSET_SPECS,
  brandAssetRequirement,
} from "@/modules/branding/asset";

/**
 * Ticket #41 (stories 2, 3, 17): what the branding editor offers an
 * administrator who wants to change the seal or the tab icon.
 *
 * Static markup, because the unit project runs in Node and has no DOM — so
 * this asserts the shape of the surface rather than the upload, which the
 * route-handler suite exercises end to end. The shape is worth pinning on its
 * own: the acceptance criterion that no free-text URL may be stored is only
 * half true if the editor still offers a box to type one into.
 */

const PUBLISHED_LOGO = "https://blob.example/branding/tenant/logo-1.png";

function markup(assets = { logo: null, favicon: null } as {
  logo: string | null;
  favicon: string | null;
}): string {
  return renderToStaticMarkup(
    <BrandingAssetUploads assets={assets} onPublished={() => undefined} />,
  );
}

describe("the upload fields", () => {
  it.each(BRANDING_ASSET_KINDS)("offers a file input for the %s", (kind) => {
    expect(markup()).toContain(`id="branding-asset-${kind}"`);
  });

  it("offers no text input, so no URL can be typed instead of uploaded", () => {
    const inputs = [...markup().matchAll(/<input[^>]*>/g)].map(([tag]) => tag);

    expect(inputs.length).toBeGreaterThan(0);
    for (const input of inputs) {
      expect(input).toContain('type="file"');
    }
  });

  it.each(BRANDING_ASSET_KINDS)("limits the %s picker to the types it accepts", (kind) => {
    expect(markup()).toContain(`accept="${BRANDING_ASSET_SPECS[kind].mediaTypes.join(",")}"`);
  });

  /**
   * Story 17 read forwards rather than backwards: the limit is on the page
   * before a file is chosen, not only in the refusal afterwards.
   */
  it.each(BRANDING_ASSET_KINDS)("states the %s limit before anything is chosen", (kind) => {
    expect(markup()).toContain(brandAssetRequirement(kind));
  });
});

describe("what is already published", () => {
  it("shows the seal the tenant has", () => {
    expect(markup({ logo: PUBLISHED_LOGO, favicon: null })).toContain(`src="${PUBLISHED_LOGO}"`);
  });

  it("shows no image for an asset the tenant has never set", () => {
    expect(markup()).not.toContain("<img");
  });
});
