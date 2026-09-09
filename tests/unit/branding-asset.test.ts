import { describe, expect, it } from "vitest";

import {
  BRANDING_ASSET_KINDS,
  BRANDING_ASSET_SPECS,
  brandAssetAccept,
  brandAssetContentRefusal,
  brandAssetRefusal,
  brandAssetRequirement,
  brandingAssetExtension,
  sniffImageMediaType,
  type BrandingAssetKind,
} from "@/modules/branding/asset";

/**
 * Ticket #41 (PRD §17, story 17): what may be published as a municipality's
 * seal or tab icon.
 *
 * The rule is arithmetic over a media type and a byte count, so it is tested
 * here rather than through a route (CODING_STANDARDS 8.1) — and the route's
 * own suite then only has to prove that it asks.
 */

const png = () => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const jpeg = () => Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

const riff = (fourCC: string) =>
  Uint8Array.from([
    ...[0x52, 0x49, 0x46, 0x46],
    ...[0x24, 0x00, 0x00, 0x00],
    ...[...fourCC].map((character) => character.charCodeAt(0)),
  ]);

const webp = () => riff("WEBP");

const ico = () => Uint8Array.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]);

describe("what each kind accepts", () => {
  it.each(BRANDING_ASSET_KINDS)("gives %s a media-type allow-list and a size limit", (kind) => {
    const spec = BRANDING_ASSET_SPECS[kind];

    expect(spec.mediaTypes.length).toBeGreaterThan(0);
    expect(spec.maximumBytes).toBeGreaterThan(0);
  });

  /**
   * SVG is not on any list, and that is the decision rather than an omission.
   * An SVG is a document with a scripting context, and a municipality's seal
   * has no need to be one (CODING_STANDARDS 2.3).
   */
  it.each(BRANDING_ASSET_KINDS)("never accepts SVG for %s", (kind) => {
    expect(BRANDING_ASSET_SPECS[kind].mediaTypes).not.toContain("image/svg+xml");
  });

  it("holds a favicon to a tighter size limit than a logo", () => {
    expect(BRANDING_ASSET_SPECS.favicon.maximumBytes).toBeLessThan(
      BRANDING_ASSET_SPECS.logo.maximumBytes,
    );
  });
});

describe("refusing a declared file", () => {
  const withinLimit = (kind: BrandingAssetKind) => BRANDING_ASSET_SPECS[kind].maximumBytes - 1;

  it.each(BRANDING_ASSET_KINDS)("accepts an allowed type inside the limit for %s", (kind) => {
    for (const type of BRANDING_ASSET_SPECS[kind].mediaTypes) {
      expect(brandAssetRefusal(kind, { type, size: withinLimit(kind) })).toBeNull();
    }
  });

  it.each(["image/svg+xml", "application/pdf", "text/html", ""])(
    "refuses %s as a logo, naming the types it would take",
    (type) => {
      const refusal = brandAssetRefusal("logo", { type, size: 1024 });

      expect(refusal?.reason).toBe("MEDIA_TYPE_NOT_ALLOWED");
      expect(refusal?.message).toContain("PNG");
    },
  );

  it("reads a parameterised media type as the type it names", () => {
    expect(brandAssetRefusal("logo", { type: "image/png; charset=binary", size: 1024 })).toBeNull();
  });

  it("ignores the case a browser reports the media type in", () => {
    expect(brandAssetRefusal("logo", { type: "IMAGE/PNG", size: 1024 })).toBeNull();
  });

  /**
   * Browsers do not agree on how to spell an icon or a JPEG, and refusing a
   * genuine favicon over the spelling would be the check working against the
   * administrator.
   */
  it.each([
    ["favicon", "image/vnd.microsoft.icon"],
    ["favicon", "image/ico"],
    ["logo", "image/jpg"],
    ["logo", "image/x-png"],
  ] as const)("accepts a %s declared as %s", (kind, type) => {
    expect(brandAssetRefusal(kind, { type, size: 1024 })).toBeNull();
  });

  it.each(BRANDING_ASSET_KINDS)("refuses an oversized %s and names the limit", (kind) => {
    const spec = BRANDING_ASSET_SPECS[kind];
    const refusal = brandAssetRefusal(kind, {
      type: spec.mediaTypes[0]!,
      size: spec.maximumBytes + 1,
    });

    expect(refusal?.reason).toBe("TOO_LARGE");
    // The administrator is told what the ceiling is, not merely that they hit
    // one (story 17).
    expect(refusal?.message).toMatch(/\d/);
    expect(refusal?.message).toMatch(/KB|MB/);
  });

  it("accepts a file exactly on the limit", () => {
    const spec = BRANDING_ASSET_SPECS.logo;

    expect(
      brandAssetRefusal("logo", { type: spec.mediaTypes[0]!, size: spec.maximumBytes }),
    ).toBeNull();
  });

  it("refuses an empty file rather than publishing nothing", () => {
    expect(brandAssetRefusal("logo", { type: "image/png", size: 0 })?.reason).toBe("EMPTY");
  });

  it("reports the type before the size when a file breaks both", () => {
    const refusal = brandAssetRefusal("logo", {
      type: "image/svg+xml",
      size: BRANDING_ASSET_SPECS.logo.maximumBytes + 1,
    });

    expect(refusal?.reason).toBe("MEDIA_TYPE_NOT_ALLOWED");
  });
});

describe("sniffing what the bytes actually are", () => {
  it.each([
    ["image/png", png()],
    ["image/jpeg", jpeg()],
    ["image/webp", webp()],
    ["image/x-icon", ico()],
  ])("recognises %s", (expected, bytes) => {
    expect(sniffImageMediaType(bytes)).toBe(expected);
  });

  it.each([
    ["an SVG document", new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>")],
    ["HTML", new TextEncoder().encode("<!doctype html><script>alert(1)</script>")],
    ["a RIFF container that is not WebP", riff("WAVE")],
  ])("does not recognise %s", (_label, bytes) => {
    expect(sniffImageMediaType(bytes)).toBeNull();
  });

  it("does not read past the end of a short file", () => {
    expect(sniffImageMediaType(Uint8Array.from([0x89, 0x50]))).toBeNull();
    expect(sniffImageMediaType(new Uint8Array())).toBeNull();
  });
});

describe("refusing the bytes a file actually holds", () => {
  /**
   * The declared type is the client's word for it, so it is not the gate: a
   * PNG-labelled SVG is refused on what it is (CODING_STANDARDS 1.6, §63).
   */
  it("refuses content that is not the image it claims to be", () => {
    const refusal = brandAssetContentRefusal(
      "logo",
      new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"),
    );

    expect(refusal?.reason).toBe("CONTENT_NOT_ALLOWED");
    expect(refusal?.message).toContain("PNG");
  });

  it("refuses an image whose real type this kind does not take", () => {
    expect(brandAssetContentRefusal("logo", ico())?.reason).toBe("CONTENT_NOT_ALLOWED");
  });

  it.each(BRANDING_ASSET_KINDS)("accepts a real PNG as a %s", (kind) => {
    expect(brandAssetContentRefusal(kind, png())).toBeNull();
  });
});

describe("the extension the stored object gets", () => {
  it.each([
    ["image/png", "png"],
    ["image/jpeg", "jpg"],
    ["image/webp", "webp"],
    ["image/x-icon", "ico"],
  ] as const)("names %s as .%s", (mediaType, extension) => {
    expect(brandingAssetExtension(mediaType)).toBe(extension);
  });
});

describe("what an administrator is told before they choose a file", () => {
  it.each(BRANDING_ASSET_KINDS)("names the formats and the limit for a %s", (kind) => {
    const requirement = brandAssetRequirement(kind);

    expect(requirement).toContain(BRANDING_ASSET_SPECS[kind].label);
    expect(requirement).toContain("PNG");
    expect(requirement).toMatch(/KB|MB/);
  });

  it.each(BRANDING_ASSET_KINDS)("offers the file picker every type %s accepts", (kind) => {
    const offered = brandAssetAccept(kind).split(",");

    for (const mediaType of BRANDING_ASSET_SPECS[kind].mediaTypes) {
      expect(offered).toContain(mediaType);
      expect(offered).toContain(`.${brandingAssetExtension(mediaType)}`);
    }
  });

  it("offers the picker the alias spellings too, so an .ico is not greyed out", () => {
    expect(brandAssetAccept("favicon").split(",")).toContain("image/vnd.microsoft.icon");
  });

  it("offers no alias of a type the kind does not take", () => {
    expect(brandAssetAccept("logo")).not.toContain("icon");
  });
});
