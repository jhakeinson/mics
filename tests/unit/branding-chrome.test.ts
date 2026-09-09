import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";


import {
  PLATFORM_APPLICATION_NAME,
  PLATFORM_FAVICON_URL,
  brandAssetUrl,
  platformChrome,
  tenantChrome,
} from "@/modules/branding/chrome";
import type { TenantBranding } from "@/modules/tenants/resolution";

import { BRANDED_DEMO_MUNICIPALITIES } from "../../src/db/seed";

/**
 * The chrome a tenant is shown in: its name, its seal, its tab icon and the
 * two lines an administrator controls (PRD §17, §18, §19, stories 1, 2, 3, 5,
 * 11).
 *
 * Pure, so every fallback is a branch of a function rather than a browser run.
 * The browser suite asserts the one thing this cannot — that two hostnames
 * really are shown two identities — and this asserts what each of them should
 * be, including the cases the seed has no row for.
 */

const SAN_ROQUE = "Municipality of San Roque";

/** A fully-filled branding row, as §19 stores one. */
const FULL: TenantBranding = {
  appName: "San Roque Municipal Information System",
  logoUrl: "/brand/san-roque-logo.svg",
  faviconUrl: "/brand/san-roque-favicon.svg",
  headerText: "Serving the people of San Roque",
  footerText: "Local Government Unit of San Roque",
  primaryColor: null,
  secondaryColor: null,
  accentColor: null,
};

/** The row a municipality starts with: present, and empty (story 12). */
const EMPTY: TenantBranding = {
  appName: null,
  logoUrl: null,
  faviconUrl: null,
  headerText: null,
  footerText: null,
  primaryColor: null,
  secondaryColor: null,
  accentColor: null,
};

describe("a tenant's chrome", () => {
  it("is the branding row when the row is filled in", () => {
    expect(tenantChrome(SAN_ROQUE, FULL)).toEqual({
      applicationName: "San Roque Municipal Information System",
      logoUrl: "/brand/san-roque-logo.svg",
      faviconUrl: "/brand/san-roque-favicon.svg",
      headerText: "Serving the people of San Roque",
      footerText: "Local Government Unit of San Roque",
    });
  });

  // Story 1's fallback: a municipality that has not named its system is still
  // its own municipality, never the vendor's product name.
  it("names the municipality when no application name is stored", () => {
    expect(tenantChrome(SAN_ROQUE, EMPTY).applicationName).toBe(SAN_ROQUE);
    expect(tenantChrome(SAN_ROQUE, null).applicationName).toBe(SAN_ROQUE);
  });

  it("has no logo rather than a broken one when none is stored", () => {
    expect(tenantChrome(SAN_ROQUE, EMPTY).logoUrl).toBeNull();
    expect(tenantChrome(SAN_ROQUE, null).logoUrl).toBeNull();
  });

  it("falls back to the platform's favicon when the tenant has none", () => {
    expect(tenantChrome(SAN_ROQUE, EMPTY).faviconUrl).toBe(PLATFORM_FAVICON_URL);
    expect(tenantChrome(SAN_ROQUE, null).faviconUrl).toBe(PLATFORM_FAVICON_URL);
  });

  // "Leaves no empty chrome": the header and footer lines are absent, not
  // blank, so the components have something to decide against.
  it("has no header or footer line when none is stored", () => {
    expect(tenantChrome(SAN_ROQUE, EMPTY).headerText).toBeNull();
    expect(tenantChrome(SAN_ROQUE, EMPTY).footerText).toBeNull();
  });

  // A row written before the contract normalized `""` to `null`, or by hand,
  // or by a migration. Whitespace is not a notice.
  it("reads a blank stored value as absent", () => {
    const blank = tenantChrome(SAN_ROQUE, {
      ...EMPTY,
      appName: "   ",
      headerText: "\n",
      footerText: " ",
    });

    expect(blank.applicationName).toBe(SAN_ROQUE);
    expect(blank.headerText).toBeNull();
    expect(blank.footerText).toBeNull();
  });

  it("trims a stored value it does keep", () => {
    expect(tenantChrome(SAN_ROQUE, { ...EMPTY, appName: "  San Roque MIS  " })).toMatchObject({
      applicationName: "San Roque MIS",
    });
  });
});

describe("the platform's own chrome", () => {
  // Story 11: the generic entry point is coherent rather than a tenant's
  // leftovers, and it names no municipality.
  it("is the platform's name and favicon, with no logo and no notices", () => {
    expect(platformChrome()).toEqual({
      applicationName: PLATFORM_APPLICATION_NAME,
      logoUrl: null,
      faviconUrl: PLATFORM_FAVICON_URL,
      headerText: null,
      footerText: null,
    });
  });
});

/**
 * CODING_STANDARDS 2.3: a branding value reaching an `src` attribute is the
 * same class of thing as one reaching a stylesheet. The stored URL is what an
 * upload returned (#41), but this path cannot assume the row was ever written
 * by that upload.
 */
describe("a stored asset URL", () => {
  it.each(["/brand/seal.svg", "/brand/seal.png?v=2", "https://blob.example.com/seal.png"])(
    "accepts %s",
    (value) => {
      expect(brandAssetUrl(value)).toBe(value);
    },
  );

  it.each([
    ["javascript:alert(1)", "a script URL"],
    ["data:image/svg+xml,<svg onload=alert(1)>", "a data URL"],
    ["//evil.example.com/seal.png", "a protocol-relative URL"],
    // A browser normalizes the backslash away and fetches the host: one slash
    // in the text, another origin on the wire.
    ["/\\evil.example.com/seal.png", "a backslashed authority"],
    ["/\\\\evil.example.com/seal.png", "a doubly backslashed authority"],
    ["http://blob.example.com/seal.png", "an insecure absolute URL"],
    ["brand/seal.svg", "a relative path with no root"],
    ["", "an empty string"],
    ["   ", "blank text"],
  ])("refuses %s (%s)", (value) => {
    expect(brandAssetUrl(value)).toBeNull();
  });

  it("refuses nothing at all", () => {
    expect(brandAssetUrl(null)).toBeNull();
    expect(brandAssetUrl(undefined)).toBeNull();
  });

  // The refusal has to reach the chrome, not only the validator: an
  // administrator cannot point the header at a script URL by writing one into
  // the row.
  it("keeps a refused logo out of the chrome entirely", () => {
    expect(
      tenantChrome(SAN_ROQUE, { ...EMPTY, logoUrl: "javascript:alert(1)" }).logoUrl,
    ).toBeNull();
  });

  it("keeps a refused favicon out of the chrome, leaving the platform's", () => {
    expect(
      tenantChrome(SAN_ROQUE, { ...EMPTY, faviconUrl: "javascript:alert(1)" }).faviconUrl,
    ).toBe(PLATFORM_FAVICON_URL);
  });
});

/**
 * The seed's own assets (#41 is the upload; this is what makes the render
 * demoable before it exists).
 *
 * A path that no file answers is a broken image on every page of a demo
 * tenant, and the browser suite would assert the attribute rather than the
 * picture — so the file is checked here, where a rename is caught by the
 * project that runs on every pull request.
 */
describe("the demo municipalities' branding assets", () => {
  const publicDirectory = fileURLToPath(new URL("../../public", import.meta.url));

  const assets = BRANDED_DEMO_MUNICIPALITIES.flatMap((demo) => [
    demo.branding?.logoUrl,
    demo.branding?.faviconUrl,
  ]);

  it("are two per branded municipality", () => {
    expect(assets).toHaveLength(BRANDED_DEMO_MUNICIPALITIES.length * 2);
  });

  it.each(assets)("%s is a URL the chrome accepts", (url) => {
    expect(brandAssetUrl(url)).toBe(url);
  });

  it.each(assets)("%s is a file this application serves", (url) => {
    expect(existsSync(`${publicDirectory}${url}`)).toBe(true);
  });
});
