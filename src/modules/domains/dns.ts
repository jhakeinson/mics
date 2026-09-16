import { Resolver } from "node:dns/promises";

/**
 * The one place this application asks the outside world a question about DNS
 * (PRD §8.3, §12, §87; ticket #138, criterion 2).
 *
 * A boundary in the sense ADR-0002 uses the word: a narrow function type, taken
 * as an argument by whoever needs an answer, with the production
 * implementation resolved at the route — never a module-level singleton reached
 * for from inside the decision. That is what lets
 * `tests/integration/domain-verification.test.ts` drive every DNS outcome
 * without a resolver, and what lets a test prove the *absence* of a call, which
 * is how #138's minimum interval is asserted at all.
 *
 * **Nothing else in the module may perform a lookup**, and
 * `tests/unit/domain-dns-boundary.test.ts` scans the tree for a second one. The
 * reason is not tidiness: verification is the whole proof that a hostname
 * belongs to the municipality claiming it (#12's further notes), so a second
 * lookup written somewhere else would be a second, untested answer to the only
 * question standing between a claimed hostname and a tenant's data.
 *
 * It answers about TXT records only. `A` and `CNAME` are *instructions* this
 * platform hands out (`./dns-instructions.ts`) and never checks — a hostname
 * pointed somewhere else simply does not reach us, and Vercel is what reports
 * that (#139). The TXT record is the only proof.
 */

/**
 * What a TXT lookup came back with — one closed union rather than an array and
 * a thrown error, because the three ways to have no answer are three different
 * facts and an operator reading story 16's log needs to tell them apart.
 *
 * "No such name" is the municipality's IT team not having created the record
 * yet; "the name exists with no TXT" is usually a record created at the wrong
 * name, or a provider that appended the zone to a fully-qualified name; and a
 * resolver error is *ours*, not theirs, and is the one an operator acts on
 * rather than passes back to the municipality.
 */
export type TxtAnswer =
  /** The name resolved and carries these TXT values, one string per record. */
  | { readonly kind: "RECORDS"; readonly values: readonly string[] }
  /** NXDOMAIN: nothing is published at that name at all. */
  | { readonly kind: "NO_DOMAIN" }
  /** The name exists but publishes no TXT record (`ENODATA`, or an empty answer). */
  | { readonly kind: "NO_RECORDS" }
  /** The resolver could not answer: a timeout, a SERVFAIL, an unreachable server. */
  | { readonly kind: "LOOKUP_FAILED"; readonly detail: string };

/**
 * The boundary itself: a fully-qualified name in, an answer out, and it does
 * not throw.
 *
 * Not throwing is part of the contract rather than an implementation detail. A
 * failed lookup is an *outcome* of a verification — the row stays pending with
 * a reason recorded (#138, criterion 4) — and an implementation that threw
 * would make the caller responsible for turning an exception back into one of
 * the cases above, which is precisely the translation this type exists to do
 * once.
 */
export type TxtLookup = (name: string) => Promise<TxtAnswer>;

/**
 * Node's DNS error codes for the three answers that are not records.
 *
 * `ENOTFOUND` is what `resolveTxt` rejects with for NXDOMAIN and `ENODATA` for
 * a name that exists without the record type asked for; everything else — a
 * `SERVFAIL`, a refusal, a timeout — is a resolver failure and is reported as
 * ours.
 */
const NO_DOMAIN_CODES = new Set(["ENOTFOUND", "NXDOMAIN", "EBADNAME"]);
const NO_RECORDS_CODES = new Set(["ENODATA"]);

/**
 * Bounded, because this runs inside a municipal administrator's own request.
 *
 * Node's default resolver retries four times at five seconds, so a zone whose
 * nameservers are black-holing queries would hold a request open for the better
 * part of half a minute and read to the administrator as a hung page. Two tries
 * at three seconds is the same answer sooner: a DNS record that cannot be read
 * in six seconds is not one this check is going to confirm, and the row stays
 * pending either way.
 */
const RESOLVER_TIMEOUT_MS = 3_000;
const RESOLVER_TRIES = 2;

function errorCode(cause: unknown): string {
  return typeof cause === "object" && cause !== null && "code" in cause
    ? String((cause as { code: unknown }).code)
    : "";
}

/**
 * The production lookup, over the system resolver.
 *
 * A fresh `Resolver` per call rather than the module-level `resolveTxt`, so the
 * timeout above applies: the exported functions on `node:dns/promises` use a
 * shared default resolver whose options are process-wide, and changing those
 * would change every other lookup in the process.
 *
 * `resolveTxt` answers `string[][]` — one array per record, because a TXT
 * record longer than 255 octets is published as several character strings that
 * a reader is required to concatenate (RFC 1035 §3.3.14, RFC 7208 §3.3). They
 * are joined with no separator, which is that concatenation: a token that
 * arrived split across two strings must compare equal to the one we minted, or
 * a municipality whose provider chunked the record could never verify.
 */
export const resolveTxtRecords: TxtLookup = async (name) => {
  const resolver = new Resolver({ timeout: RESOLVER_TIMEOUT_MS, tries: RESOLVER_TRIES });

  try {
    const records = await resolver.resolveTxt(name);
    const values = records.map((chunks) => chunks.join(""));

    // An empty answer is the same fact `ENODATA` reports, and some resolvers
    // return it that way rather than rejecting.
    return values.length === 0 ? { kind: "NO_RECORDS" } : { kind: "RECORDS", values };
  } catch (cause) {
    const code = errorCode(cause);

    if (NO_DOMAIN_CODES.has(code)) {
      return { kind: "NO_DOMAIN" };
    }

    if (NO_RECORDS_CODES.has(code)) {
      return { kind: "NO_RECORDS" };
    }

    // The detail is for the log, never for the caller (CODING_STANDARDS 7.1):
    // it names the resolver's own failure, which says nothing about a
    // municipality and everything about why an operator's onboarding is stuck.
    return {
      kind: "LOOKUP_FAILED",
      detail: code || (cause instanceof Error ? cause.message : String(cause)),
    };
  }
};
