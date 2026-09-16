import { randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The per-domain secret a municipality publishes in DNS to prove the zone is
 * theirs (PRD §8.3, §12; ticket #137).
 *
 * Minted once per `CUSTOM_DOMAIN` row at registration and never for a
 * `PLATFORM_SUBDOMAIN`, which has nothing to prove. It is the *whole* proof:
 * whoever can publish a TXT record under the hostname controls the zone, which
 * is the only claim DNS can settle — so the token has to be unguessable, or a
 * second municipality could publish the record in a zone they do not own and be
 * handed the hostname.
 */

/**
 * 32 bytes, which is 256 bits of entropy from the platform's CSPRNG.
 *
 * Not a UUID: `randomUUID` spends six of its bits on version and variant and
 * reads as an identifier, which invites somebody to key something by it. This
 * is a secret and is named like one.
 */
const TOKEN_BYTES = 32;

/**
 * `base64url`, because the value lands in a DNS TXT record and in an
 * instruction a person copies by hand. Its alphabet is `A-Za-z0-9_-`: no
 * padding, no `+` or `/`, nothing a DNS provider's form will quote, escape or
 * split on.
 */
export const VERIFICATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * A fresh verification token.
 *
 * `randomBytes` rather than `Math.random`: the token is a credential — §12
 * makes publishing it the whole proof of ownership — and `Math.random` is not a
 * CSPRNG, so its output is predictable from enough observed values and two
 * domains registered in the same tick can share one.
 */
export function generateVerificationToken(): string {
  return randomBytes(TOKEN_BYTES).toString("base64url");
}

/**
 * Whether a published TXT value is the token, compared in a way that does not
 * leak where it stopped matching.
 *
 * Here rather than in #138's DNS check because it belongs beside the generator:
 * the thing that mints a secret and the thing that compares it have to agree on
 * its encoding, and they are one file's worth of decision. The comparison is
 * length-then-constant-time over the raw bytes — a DNS answer is attacker-chosen
 * input, and `===` on a secret is a timing oracle.
 */
export function verificationTokenMatches(published: string, expected: string): boolean {
  const a = Buffer.from(published, "utf8");
  const b = Buffer.from(expected, "utf8");

  // `timingSafeEqual` throws on unequal lengths, so the length is compared
  // first and unavoidably leaks — which discloses nothing, because every token
  // this module mints is the same length.
  if (a.length !== b.length) {
    return false;
  }

  return timingSafeEqual(a, b);
}
