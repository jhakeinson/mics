/**
 * The DNS records a municipality's IT team has to create, built from the
 * hostname and its verification token (PRD §8.3, §12; ticket #137, story 2).
 *
 * Pure: a hostname, a token and the deployment's provider targets in, a list of
 * records out. Nothing here looks anything up — the point of story 2 is that
 * the administrator is handed the exact records without a support call, and the
 * exactness is a property of a function that can be read and tested rather than
 * of a page's copy.
 *
 * **The values below were read off Vercel's current documentation while this
 * was written, not recalled** (#137 asks for this explicitly, because a
 * remembered DNS target is a support call with extra steps):
 *
 * - https://vercel.com/docs/domains/working-with-domains/add-a-domain — an apex
 *   domain is configured with an `A` record, a subdomain with a `CNAME`, and
 *   "Each project has a unique CNAME record e.g.
 *   `d1d4fc829fe7bc7c.vercel-dns-017.com`".
 * - https://vercel.com/docs/domains/working-with-dns — the worked example
 *   values, "for example, `76.76.21.21` or `cname.vercel-dns-0.com`".
 * - https://vercel.com/kb/guide/a-record-and-caa-with-vercel — "for most
 *   projects that value is `76.76.21.21`", and: "Always use the value shown in
 *   your project's domain card. Newer projects draw a value from a pool of
 *   anycast IPs … so your card may show a different address such as
 *   `216.198.79.1`."
 * - https://vercel.com/docs/platforms/multi-tenant-platforms/reference — the
 *   verification TXT record's name, in the troubleshooting step "Verify TXT
 *   record is set correctly: `dig TXT _vercel.tenant1.com`".
 *
 * That last documented fact — **the targets are per project, not universal** —
 * is why `DnsTargets` is a parameter rather than a pair of constants here. The
 * defaults are the documented "most projects" values so a development
 * deployment has something to render; a real one sets them from its own domain
 * card, which is the only source the docs call authoritative.
 */

/** A record as a person types it into a DNS provider's form. */
export type DnsRecord = {
  readonly type: "TXT" | "A" | "CNAME";
  /**
   * The **name** field, which is the prefix within the zone rather than the
   * whole hostname — "For `www.example.com`, the name argument would be `www`"
   * (Vercel's troubleshooting page, "Using the domain as part of the Name
   * argument"). `@` is the zone apex, which is the spelling almost every
   * provider's form accepts for "no prefix".
   */
  readonly name: string;
  readonly value: string;
  /** What the record is for, in the administrator's language (story 2). */
  readonly purpose: string;
};

/** Where this deployment's project tells hostnames to point (read above). */
export type DnsTargets = {
  /** The `A` record value an apex domain points at. */
  readonly apexIpv4: string;
  /** The `CNAME` value a subdomain points at. */
  readonly cnameTarget: string;
};

/**
 * The documented worked-example values, and the default when a deployment has
 * not been given its project's own.
 *
 * Wrong-by-default is a real risk and an accepted one: the records are
 * *instructions*, not a security boundary — a municipality that publishes the
 * wrong A record simply does not resolve, and #138's verification proves
 * ownership from the TXT record regardless. A refusal to render any
 * instructions until an environment variable existed would fail the story for
 * every deployment that has not set one, which is worse.
 */
export const DEFAULT_DNS_TARGETS: DnsTargets = {
  apexIpv4: "76.76.21.21",
  cnameTarget: "cname.vercel-dns-0.com",
};

/**
 * The prefix the ownership TXT record is published under.
 *
 * Shared with Vercel's own domain-verification challenge deliberately. In DNS
 * the two do not collide — a TXT name holds many values and each checker looks
 * for its own among them — and asking an administrator for one record name
 * instead of two is the difference story 2 is about. Our token proves the zone
 * to *us* (§12: "a DNS TXT record containing a per-domain token, checked
 * server-side"); the provider's challenge, when it issues one, lands at the
 * same name.
 *
 * **The risk is the human step, not the protocol** (#139 owns it). Several DNS
 * provider consoles present one row per record *name* and edit it in place, so
 * an IT team handed a second `_vercel` value may replace ours with the
 * provider's, or the reverse — and the symptom is one of the two verifications
 * silently never passing. #139 adds the provider's challenge and is where this
 * has to be handled: either by instructing both values as one record
 * explicitly, or by moving our own token to a prefix of its own. The cost of
 * moving it is one more record for every municipality, which is why it is not
 * done pre-emptively here.
 *
 * **#139 took the first option.** Our token stays at this prefix, and the
 * provider's challenge — which only appears when another account already holds
 * the domain, so most municipalities never meet one — is rendered with a
 * `purpose` that says in words that it is an *additional* value at a name that
 * already has one (`challengeRecords` in `./vercel.ts`). The second option was
 * refused because it costs every municipality a record to protect the few that
 * meet a challenge, and because moving the prefix would strand the token every
 * already-registered domain has published.
 */
export const VERIFICATION_RECORD_PREFIX = "_vercel";

/**
 * Multi-label public suffixes this builder recognizes, so the apex of a
 * Philippine government domain is read correctly.
 *
 * `example.gov.ph` is an apex and `portal.example.gov.ph` is a subdomain of it;
 * counting labels alone would call the first a subdomain and hand a
 * municipality a `CNAME` where its registrar needs an `A` (RFC 1034 §3.6.2 —
 * a CNAME at a zone apex is not allowed, which is the whole reason the two
 * cases differ). The full Public Suffix List is not vendored for this: the
 * tenants are Philippine municipalities and cities (CONTEXT.md), `gov.ph` is
 * the case that matters, and the failure mode of a suffix this list misses is a
 * wrong *instruction* that verification then refuses to confirm — not a wrong
 * tenant.
 */
const MULTI_LABEL_SUFFIXES = [
  "gov.ph",
  "com.ph",
  "net.ph",
  "org.ph",
  "edu.ph",
  "mil.ph",
  "ngo.ph",
  "i.ph",
] as const;

/**
 * The labels of `hostname` that sit below its registrable domain — empty at the
 * apex, `["portal"]` for `portal.example.gov.ph`.
 */
function labelsBelowApex(hostname: string): string[] {
  const suffix = MULTI_LABEL_SUFFIXES.find((candidate) =>
    hostname.endsWith(`.${candidate}`),
  );
  const labels = hostname.split(".");
  // The registrable domain is the suffix plus the one label to its left.
  const registrableLabels = (suffix?.split(".").length ?? 1) + 1;

  return labels.slice(0, Math.max(labels.length - registrableLabels, 0));
}

/** Whether the hostname *is* the registrable domain rather than a name under it. */
export function isApexHostname(hostname: string): boolean {
  return labelsBelowApex(hostname).length === 0;
}

/**
 * A fully-qualified name as a DNS provider's **name** field wants it, within
 * the zone `hostname` sits in — `@` at the apex, `portal` for
 * `portal.example.gov.ph`, `_vercel.portal` for `_vercel.portal.example.gov.ph`.
 *
 * Exported for #139, which renders two kinds of record the *hosting provider*
 * names: the TXT challenge it demands when another account holds the domain,
 * and the `A`/`CNAME` it recommends when the hostname resolves elsewhere. Both
 * arrive fully qualified and both must be spelled the way
 * `buildDnsInstructions` already spells its own, or an IT team is handed one
 * list containing two conventions.
 *
 * **The zone is the registrable domain, not the hostname.** Relative to
 * `mis.sanroque.gov.ph` the challenge `_vercel.mis.sanroque.gov.ph` is
 * `_vercel`; relative to the *zone* it is `_vercel.mis`, which is what the
 * registrar's form is asking for and what `buildDnsInstructions` produces for
 * the token record at the same name. Getting this wrong publishes the record a
 * label too high, where nothing looks for it.
 *
 * A name that is not under the zone at all is returned as it arrived: a person
 * can still create that record, and inventing a prefix that is wrong is worse
 * than a value that is merely verbose.
 */
export function relativeToZoneOf(name: string, hostname: string): string {
  const below = labelsBelowApex(hostname);
  const apex = below.length === 0 ? hostname : hostname.slice(below.join(".").length + 1);

  if (name === apex) {
    return "@";
  }

  return name.endsWith(`.${apex}`) ? name.slice(0, -(apex.length + 1)) : name;
}

/**
 * The hostname itself in that spelling — `relativeToZoneOf(hostname, hostname)`,
 * named because it is the common case and reads better at its two call sites.
 */
export function zoneRelativeName(hostname: string): string {
  return relativeToZoneOf(hostname, hostname);
}

/**
 * The fully-qualified name #138's TXT lookup asks about — the same record the
 * instruction above tells the municipality to create, spelled the way a
 * resolver wants it.
 *
 * The two spellings differ and both are right: a DNS provider's form takes the
 * name *within the zone* (`_vercel`, or `_vercel.portal`), and a resolver takes
 * the whole name (`_vercel.example.gov.ph`). Appending the prefix to the
 * hostname produces the second from the first for every case, apex and
 * subdomain alike, because the zone-relative name is exactly the hostname's own
 * labels below the apex with the prefix in front.
 *
 * **Here, beside the builder, on purpose.** If the check looked up a name the
 * instructions never asked for, every municipality would publish a correct
 * record and never verify — and nothing in either file would look wrong on its
 * own. `tests/unit/dns-instructions.test.ts` holds the two together by
 * expanding the instruction into the zone and asserting it is this.
 */
export function verificationRecordName(hostname: string): string {
  return `${VERIFICATION_RECORD_PREFIX}.${hostname}`;
}

/**
 * The records for one registered custom domain.
 *
 * Two, always: the TXT that proves the zone is the municipality's, and the one
 * record that points the hostname at the platform. The second is where the apex
 * and the subdomain cases part — an `A` at `@` versus a `CNAME` at the prefix —
 * and #137 asks for exactly that difference to be provable here, at the pure
 * seam, rather than inferred from a rendered page.
 *
 * A `PLATFORM_SUBDOMAIN` never reaches this: it mints no token, and the
 * platform already answers for its own root domain, so there is nothing for
 * anybody to create. The caller's type keeps it out — this takes the token, and
 * a platform subdomain has none.
 */
export function buildDnsInstructions(
  domain: { readonly hostname: string; readonly verificationToken: string },
  targets: DnsTargets = DEFAULT_DNS_TARGETS,
): readonly DnsRecord[] {
  const below = labelsBelowApex(domain.hostname);

  const ownership: DnsRecord = {
    type: "TXT",
    // The prefix within the zone, like every other name here: at the apex that
    // is `_vercel`, and under `portal.example.gov.ph` it is
    // `_vercel.portal` — the full name being `_vercel.portal.example.gov.ph`,
    // which is what the documented `dig` command looks up.
    name: [VERIFICATION_RECORD_PREFIX, ...below].join("."),
    value: domain.verificationToken,
    purpose: "Proves to us that this domain is yours. Keep it in place.",
  };

  if (below.length === 0) {
    return [
      ownership,
      {
        type: "A",
        name: "@",
        value: targets.apexIpv4,
        purpose: "Points the domain at the platform.",
      },
    ];
  }

  return [
    ownership,
    {
      type: "CNAME",
      name: below.join("."),
      value: targets.cnameTarget,
      purpose: "Points the subdomain at the platform.",
    },
  ];
}
