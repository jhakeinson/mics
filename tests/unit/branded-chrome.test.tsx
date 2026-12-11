import Link from "next/link";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { BrandFooter } from "@/components/chrome/brand-footer";
import { BrandHeader } from "@/components/chrome/brand-header";
import { platformChrome, tenantChrome } from "@/modules/branding/chrome";

/**
 * The chrome an already-decided identity is rendered as (PRD §18, stories 2,
 * 5, 11).
 *
 * `chrome.ts` decides *what* to show and this decides *whether there is
 * anything to show it in* — which is the acceptance criterion about leaving no
 * empty chrome. Rendered to markup rather than driven in a browser: the
 * browser suite proves two hostnames really are two identities, and these
 * cover the absences no seeded tenant has a row for.
 */

const SAN_ROQUE = "Municipality of San Roque";

const FULL = tenantChrome(SAN_ROQUE, {
  appName: "San Roque Municipal Information System",
  logoUrl: "/brand/san-roque-logo.svg",
  headerText: "Serving the people of San Roque",
  footerText: "Local Government Unit of San Roque",
});

const BARE = tenantChrome(SAN_ROQUE, null);

describe("the header", () => {
  it("shows the application name and the tenant's seal", () => {
    const markup = renderToStaticMarkup(<BrandHeader chrome={FULL} />);

    expect(markup).toContain("San Roque Municipal Information System");
    expect(markup).toContain('src="/brand/san-roque-logo.svg"');
  });

  it("shows the administrator's header text when there is some", () => {
    expect(renderToStaticMarkup(<BrandHeader chrome={FULL} />)).toContain(
      "Serving the people of San Roque",
    );
  });

  // "No broken image": an `<img>` with no source is a broken image, not an
  // absence, so the element is not rendered at all.
  it("renders no image at all for a tenant with no logo", () => {
    const markup = renderToStaticMarkup(<BrandHeader chrome={BARE} />);

    expect(markup).not.toContain("<img");
    expect(markup).toContain(SAN_ROQUE);
  });

  it("renders no second line for a tenant with no header text", () => {
    // One line of text in the header, which is the name. A second, empty one
    // would be a band of blank chrome on every page.
    expect(renderToStaticMarkup(<BrandHeader chrome={BARE} />).match(/<p/g)).toHaveLength(1);
  });

  it("names the platform, not a municipality, on the platform's hostname", () => {
    const markup = renderToStaticMarkup(<BrandHeader chrome={platformChrome()} />);

    expect(markup).toContain("Municipal Information &amp; Consolidation System");
    expect(markup).not.toContain("<img");
  });

  it("omits any action slot by default so previews stay non-interactive", () => {
    const markup = renderToStaticMarkup(<BrandHeader chrome={FULL} />);

    expect(markup).not.toContain("<a");
    expect(markup).not.toContain("<button");
  });

  it("renders the action slot when provided", () => {
    const markup = renderToStaticMarkup(
      <BrandHeader chrome={FULL} action={<Link href="/sign-in">Sign in</Link>} />,
    );

    expect(markup).toContain('href="/sign-in"');
    expect(markup).toContain("Sign in");
  });
});

describe("the footer", () => {
  it("shows the administrator's footer text when there is some", () => {
    expect(renderToStaticMarkup(<BrandFooter chrome={FULL} />)).toContain(
      "Local Government Unit of San Roque",
    );
  });

  // The whole element, not merely its text: an empty bordered strip at the
  // bottom of every page is what "no empty chrome" rules out.
  it("renders nothing at all when there is no footer text", () => {
    expect(renderToStaticMarkup(<BrandFooter chrome={BARE} />)).toBe("");
    expect(renderToStaticMarkup(<BrandFooter chrome={platformChrome()} />)).toBe("");
  });
});
