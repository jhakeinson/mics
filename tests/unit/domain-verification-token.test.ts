import { describe, expect, it } from "vitest";

import {
  generateVerificationToken,
  verificationTokenMatches,
  VERIFICATION_TOKEN_PATTERN,
} from "@/modules/domains/verification-token";

/**
 * Ticket #137 (PRD §8.3, §12): the per-domain verification token.
 *
 * It is a credential — whoever publishes it in a zone's DNS is handed the
 * hostname — so the properties asserted here are the ones that make guessing it
 * useless, not merely the ones that make it look like a token.
 */

describe("minting a verification token", () => {
  it("mints a different token every time", () => {
    // A thousand rather than two: a collision from a mis-seeded generator shows
    // up as a repeat within a run, and two calls would not see it.
    const tokens = new Set(Array.from({ length: 1000 }, generateVerificationToken));

    expect(tokens.size).toBe(1000);
  });

  it("carries at least 256 bits of entropy", () => {
    // base64url packs 6 bits per character, so 32 random bytes is 43 characters
    // with no padding. Asserted as a floor on the length rather than on the
    // exact value, because the property that matters is the entropy.
    expect(generateVerificationToken().length).toBeGreaterThanOrEqual(43);
  });

  it("uses only characters a DNS provider's form will not mangle", () => {
    // No padding, no `+` or `/`: the value is typed into a TXT record by hand.
    for (const token of Array.from({ length: 100 }, generateVerificationToken)) {
      expect(token).toMatch(VERIFICATION_TOKEN_PATTERN);
      expect(token).not.toContain("=");
    }
  });
});

describe("comparing a published value against the token", () => {
  it("accepts the token itself", () => {
    const token = generateVerificationToken();

    expect(verificationTokenMatches(token, token)).toBe(true);
  });

  it("refuses a different token of the same length", () => {
    expect(
      verificationTokenMatches(generateVerificationToken(), generateVerificationToken()),
    ).toBe(false);
  });

  it("refuses a prefix of the token rather than throwing", () => {
    // `timingSafeEqual` throws on unequal lengths; a DNS answer is
    // attacker-chosen input, so an exception here would be a crash on demand.
    const token = generateVerificationToken();

    expect(verificationTokenMatches(token.slice(0, 10), token)).toBe(false);
  });

  it("refuses an empty published value", () => {
    expect(verificationTokenMatches("", generateVerificationToken())).toBe(false);
  });

  it("is case sensitive, because base64url is", () => {
    const token = generateVerificationToken();

    expect(verificationTokenMatches(token.toUpperCase(), token)).toBe(
      token === token.toUpperCase(),
    );
  });
});
