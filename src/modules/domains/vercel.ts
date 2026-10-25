import {
  isApexHostname,
  relativeToZoneOf,
  VERIFICATION_RECORD_PREFIX,
  zoneRelativeName,
} from "./dns-instructions";
import type { DnsRecord } from "./dns-instructions";
import type {
  DomainRegistrar,
  DomainReleaser,
  ProviderRegistration,
  ProviderRelease,
} from "./provider";

/**
 * The hosting provider, spelled Vercel (PRD §8.3, §12, §87; ticket #139).
 *
 * **The only file in this application that knows Vercel's API exists.**
 * Everything else — the decision, the row it writes, the screen it feeds — is
 * written against `DomainRegistrar`/`DomainReleaser` and their outcome types in
 * `./provider.ts`, so replacing the host is replacing this file. `tests/unit/domain-provider-boundary.test.ts`
 * scans the tree to keep that true.
 *
 * **The shapes below were read off Vercel's current documentation while this
 * was written, not recalled** — #139 asks for this explicitly, for the reason
 * #137 was asked the same thing about the DNS targets: a remembered response
 * field is an activation path that silently never fires.
 *
 * - https://vercel.com/docs/rest-api/projects/add-a-domain-to-a-project —
 *   `POST /v10/projects/{idOrName}/domains`, body `{ name }`, `teamId` as a
 *   *query* parameter. The 200 body requires `apexName`, `name`, `projectId`
 *   and `verified`; `verification` is "a list of verification challenges, one
 *   of which must be completed to verify the domain for use on the project …
 *   If `verification.type = TXT` the `verification.domain` will be checked for
 *   a TXT record matching `verification.value`", each challenge carrying
 *   `domain`, `reason`, `type` and `value`. `verified` is "`true` if the domain
 *   is verified for use with the project. If `false` it will not be used as an
 *   alias on this project until the challenge in `verification` is completed."
 *   Documented failures: `400` ("The domain is not valid", "If the domain
 *   already exists on the project, the request will fail with a `400` status
 *   code"), `401`, `402` ("The account is missing a payment"), `403` ("You
 *   don't have access to the domain you are adding") and `409` ("The domain is
 *   already assigned to another Vercel project", "Cannot create project domain
 *   since owner already has `domain` on their account, but it's not verified
 *   yet").
 * - https://vercel.com/docs/rest-api/projects/get-a-project-domain —
 *   `GET /v9/projects/{idOrName}/domains/{domain}`, the same body. This is how
 *   a retry reads the state of a domain the project already holds, which is
 *   what a `400` from the add above means.
 * - https://vercel.com/docs/rest-api/domains/get-a-domain-s-configuration —
 *   `GET /v6/domains/{domain}/config`, whose `misconfigured` is "Whether or not
 *   the domain is configured AND we can automatically generate a TLS
 *   certificate", `configuredBy` is "`CNAME`: Domain has a CNAME pointing to
 *   Vercel. - `A`: Domain's A record is resolving to Vercel. … - `null`: Domain
 *   is not resolving to Vercel", and `recommendedIPv4` / `recommendedCNAME`
 *   carry `{ rank, value }` with "rank=1 is the preferred value to use".
 * - https://vercel.com/docs/rest-api/projects/remove-a-domain-from-a-project —
 *   `DELETE /v9/projects/{idOrName}/domains/{domain}`, `teamId` again a *query*
 *   parameter, and the body optional (`removeRedirects`, which we do not send:
 *   removing one address must not silently take down others that point at it).
 *   Documented responses are `200` ("The domain was succesfully removed from
 *   the project"), `400`, `401`, `403`, `404`, `409` ("The project is currently
 *   being transferred") and `410`. This is #141's detach.
 *
 * The two `GET`s are why an activation is not one request. Adding the domain
 * tells us whether the *project* may serve it; only the configuration endpoint
 * knows whether the hostname actually resolves to Vercel, which is criterion
 * 7's "misconfigured DNS" and is a different refusal from criterion 7's "a
 * demand for the host's own record".
 */

const API_ORIGIN = "https://api.vercel.com";

/**
 * Bounded, for the reason `./dns.ts`'s resolver is: this runs inside a
 * municipal administrator's own request, and a hosting API that has stopped
 * answering must read as "not yet" rather than as a hung page. Three attempts
 * at ten seconds would be the same `UNAVAILABLE` a minute later.
 */
const REQUEST_TIMEOUT_MS = 8_000;

export type VercelCredentials = {
  readonly apiToken: string;
  readonly projectId: string;
  /** Absent for a personal-account project; omitted from the query when it is. */
  readonly teamId: string | undefined;
};

/** One of the `verification` challenges the project-domain endpoints return. */
type VercelChallenge = {
  domain?: unknown;
  reason?: unknown;
  type?: unknown;
  value?: unknown;
};

type VercelProjectDomain = {
  verified?: unknown;
  verification?: unknown;
};

type VercelDomainConfig = {
  misconfigured?: unknown;
  configuredBy?: unknown;
  recommendedIPv4?: unknown;
  recommendedCNAME?: unknown;
};

/** A body that did not answer the one question asked of it is not an answer. */
function asObject(body: unknown): Record<string, unknown> | null {
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * Vercel's own words for a failure, dug out of the error envelope its API uses
 * (`{ error: { code, message } }`), falling back to the status line.
 *
 * This string reaches the administrator, so it is taken from the provider
 * rather than written here: the whole value of criterion 7 is that they are
 * told what the *host* said, in the host's terms, rather than a code of ours
 * standing in front of it.
 */
function providerMessage(body: unknown, status: number): string {
  const error = asObject(asObject(body)?.error);
  const message = asString(error?.message);

  return message ?? `The hosting provider answered ${status}`;
}

/**
 * The provider's challenges as records a person can type (#139, criterion 7's
 * "any further record required").
 *
 * Translated into `DnsRecord` rather than passed through raw so the screen
 * renders them with the component it already has for the verification record,
 * and so the administrator is not handed two different-looking lists of DNS
 * instructions for one hostname.
 */
function challengeRecords(
  verification: unknown,
  hostname: string,
): readonly DnsRecord[] {
  if (!Array.isArray(verification)) {
    return [];
  }

  return verification.flatMap((entry): DnsRecord[] => {
    const challenge = asObject(entry) as VercelChallenge | null;
    const type = asString(challenge?.type)?.toUpperCase();
    const domain = asString(challenge?.domain);
    const value = asString(challenge?.value);

    // Only the record types a person can be asked to create. Vercel documents
    // TXT as the challenge shape; anything else is skipped rather than rendered
    // as an instruction nobody can follow.
    if (domain === null || value === null || (type !== "TXT" && type !== "CNAME")) {
      return [];
    }

    return [
      {
        type,
        name: relativeToZoneOf(domain, hostname),
        value,
        // Spelled as an *additional* value at a name that already carries one.
        // `VERIFICATION_RECORD_PREFIX`'s docblock names this as the one human
        // hazard of sharing the record name with the provider's own challenge:
        // several DNS consoles edit one row per name in place, so an IT team
        // handed a second value may replace ours with it. The instruction is
        // the mitigation #139 chose over moving our token to a prefix of its
        // own — that would cost every municipality a record to protect the few
        // that ever meet a challenge.
        purpose: `Proves to the hosting provider that this domain may be served here, because another account already holds it. Add it alongside the existing ${VERIFICATION_RECORD_PREFIX} value — do not replace it.`,
      },
    ];
  });
}

/**
 * The `A` or `CNAME` the provider recommends when the hostname does not resolve
 * to it — criterion 7's further record for the misconfigured case.
 *
 * `rank=1 is the preferred value to use` (the configuration endpoint's own
 * words), so the lowest rank wins and only one record is offered: a list of
 * four addresses is not an instruction.
 */
function recommendedRecord(
  config: VercelDomainConfig,
  hostname: string,
  isApex: boolean,
): readonly DnsRecord[] {
  const ranked = isApex ? config.recommendedIPv4 : config.recommendedCNAME;

  if (!Array.isArray(ranked) || ranked.length === 0) {
    return [];
  }

  const best = [...ranked]
    .map((entry) => asObject(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== null)
    .sort((a, b) => Number(a.rank ?? 0) - Number(b.rank ?? 0))[0];

  // `recommendedIPv4` carries an array of addresses per rank and
  // `recommendedCNAME` a single string; "only using 1 ip value is acceptable".
  const value = Array.isArray(best?.value)
    ? asString(best.value[0])
    : asString(best?.value);

  return value === null
    ? []
    : [
        {
          type: isApex ? "A" : "CNAME",
          // The zone-relative spelling `buildDnsInstructions` already uses, so
          // one hostname is never described by two different names in one list.
          name: zoneRelativeName(hostname),
          value,
          purpose: "Points the hostname at the hosting provider so it can serve it.",
        },
      ];
}

/**
 * One call to Vercel, reduced to a status and a parsed body, and it does not
 * throw.
 *
 * Every way of not getting an answer — a timeout, a refused connection, a body
 * that is not JSON — collapses to `status: null`, which every caller reads as
 * `UNAVAILABLE`. That is the translation `ProviderRegistration` exists to do
 * once (see its docblock), and doing it here rather than in the three call
 * sites is what stops one of them growing a different opinion about what a
 * socket error means.
 */
async function call(
  path: string,
  init: { method: "GET" | "POST" | "DELETE"; body?: unknown },
  credentials: VercelCredentials,
): Promise<{ status: number; body: unknown } | { status: null; detail: string }> {
  const url = new URL(path, API_ORIGIN);

  if (credentials.teamId !== undefined) {
    url.searchParams.set("teamId", credentials.teamId);
  }

  try {
    const response = await fetch(url, {
      method: init.method,
      headers: {
        authorization: `Bearer ${credentials.apiToken}`,
        "content-type": "application/json",
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      // Never a cached answer: this asks whether a hostname is serving *now*,
      // and Next caches `fetch` in a server runtime by default.
      cache: "no-store",
    });

    // A 5xx is the provider being unavailable rather than the provider
    // refusing, and is read that way before the body is even looked at: an
    // outage's HTML error page is not an opinion about this domain.
    if (response.status >= 500) {
      return { status: null, detail: `The hosting provider answered ${response.status}` };
    }

    return { status: response.status, body: await response.json().catch(() => null) };
  } catch (cause) {
    return {
      status: null,
      detail: cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause),
    };
  }
}

/** Vercel's `409`s, which are all one fact: somebody else holds this name. */
function ownedElsewhere(status: number): boolean {
  return status === 409;
}

/**
 * Turns an add-or-read of the project domain into an outcome.
 *
 * `verified: false` is not an error status — the domain was added, and the
 * project may not serve it until the challenge in `verification` is published.
 * That is precisely criterion 7's "a demand for the host's own record", and it
 * arrives as a 200.
 */
function fromProjectDomain(
  body: unknown,
  hostname: string,
): ProviderRegistration | null {
  const domain = asObject(body) as VercelProjectDomain | null;

  if (domain === null || typeof domain.verified !== "boolean") {
    return null;
  }

  if (domain.verified) {
    return { kind: "REGISTERED" };
  }

  const records = challengeRecords(domain.verification, hostname);
  const challenge = Array.isArray(domain.verification)
    ? asObject(domain.verification[0])
    : null;

  return {
    kind: "REJECTED",
    reason: "OWNED_ELSEWHERE",
    detail:
      asString(challenge?.reason) ??
      `The hosting provider will not serve this hostname until a ${VERIFICATION_RECORD_PREFIX} record it named is published.`,
    records,
  };
}

/**
 * The production registrar (#139, criterion 1).
 *
 * Three steps, and each exists because the one before it cannot answer the
 * question:
 *
 * 1. `POST .../domains` adds the hostname to the project. A `400` here is the
 *    documented "the domain already exists on the project" — the ordinary shape
 *    of a *retry*, and of #140's scheduled re-attempt — so it falls through to
 *    a `GET` of the same domain rather than being reported as a refusal.
 * 2. The project-domain body's `verified` says whether the project may serve
 *    the name at all. `false` carries the `_vercel` challenge, which is
 *    criterion 7's second rejection.
 * 3. `GET /v6/domains/{domain}/config` is the only thing that knows whether the
 *    hostname *resolves* to Vercel. A project can hold a verified domain whose
 *    `A` record still points at the municipality's old host, and that domain
 *    serves nobody — so activating on step 2 alone would write `is_active` for
 *    a hostname that 404s, which is the one thing this phase's central rule
 *    cannot afford.
 */
export function vercelDomainRegistrar(credentials: VercelCredentials): DomainRegistrar {
  const project = encodeURIComponent(credentials.projectId);

  return async (hostname) => {
    const name = encodeURIComponent(hostname);
    const added = await call(
      `/v10/projects/${project}/domains`,
      { method: "POST", body: { name: hostname } },
      credentials,
    );

    if (added.status === null) {
      return { kind: "UNAVAILABLE", detail: added.detail };
    }

    if (ownedElsewhere(added.status)) {
      return {
        kind: "REJECTED",
        reason: "OWNED_ELSEWHERE",
        detail: providerMessage(added.body, added.status),
        // A 409 carries no challenge of its own. The record to publish is the
        // one the municipality already has — `_vercel.<hostname>` with this
        // domain's token — which `GET /api/domains` renders from the row, so
        // repeating it here would be the same instruction twice.
        records: [],
      };
    }

    // Anything other than a success or the documented "already on this project"
    // 400 is the provider having refused for a reason of its own: an invalid
    // name, a token without access, an account needing a payment method.
    const registered =
      added.status < 300
        ? fromProjectDomain(added.body, hostname)
        : await readProjectDomain(project, name, hostname, credentials);

    if (registered === null) {
      return {
        kind: "REJECTED",
        reason: "PROVIDER_REFUSED",
        detail: providerMessage(added.body, added.status),
        records: [],
      };
    }

    if (registered.kind !== "REGISTERED") {
      return registered;
    }

    return configured(hostname, credentials);
  };
}

/**
 * The retry's read: the project already holds this domain, so ask what state it
 * is in.
 *
 * `null` means the read did not answer either — the domain is genuinely not on
 * the project, or the token may not see it — and the caller reports the
 * *original* refusal, which is the one that names what went wrong.
 */
async function readProjectDomain(
  project: string,
  name: string,
  hostname: string,
  credentials: VercelCredentials,
): Promise<ProviderRegistration | null> {
  const read = await call(
    `/v9/projects/${project}/domains/${name}`,
    { method: "GET" },
    credentials,
  );

  if (read.status === null) {
    return { kind: "UNAVAILABLE", detail: read.detail };
  }

  return read.status < 300 ? fromProjectDomain(read.body, hostname) : null;
}

/**
 * Step 3: does the hostname actually resolve to the provider (criterion 7's
 * "misconfigured DNS")?
 *
 * An unreadable configuration is `UNAVAILABLE` rather than an activation. The
 * safe direction is not to serve: a domain left verified and dark is retried by
 * the next caller, and a domain marked active that resolves nowhere is a
 * municipality told their portal is live when it answers nothing.
 */
async function configured(
  hostname: string,
  credentials: VercelCredentials,
): Promise<ProviderRegistration> {
  const read = await call(
    `/v6/domains/${encodeURIComponent(hostname)}/config`,
    { method: "GET" },
    credentials,
  );

  if (read.status === null) {
    return { kind: "UNAVAILABLE", detail: read.detail };
  }

  const config = asObject(read.body) as VercelDomainConfig | null;

  if (read.status >= 300 || config === null || typeof config.misconfigured !== "boolean") {
    return { kind: "UNAVAILABLE", detail: `Domain configuration answered ${read.status}` };
  }

  if (!config.misconfigured) {
    return { kind: "REGISTERED" };
  }

  // Apex or subdomain decides which record the provider recommends, and is
  // asked with the same helper `buildDnsInstructions` uses — `example.gov.ph`
  // is an apex and needs an `A`, which counting labels would get wrong.
  const isApex = isApexHostname(hostname);

  return {
    kind: "REJECTED",
    reason: "MISCONFIGURED_DNS",
    detail:
      config.configuredBy === null || config.configuredBy === undefined
        ? "The hostname does not resolve to the hosting provider yet, so no certificate can be issued."
        : `The hostname resolves to the hosting provider by ${String(config.configuredBy)}, but no certificate can be issued for it yet.`,
    records: recommendedRecord(config, hostname, isApex),
  };
}

/**
 * The production releaser: detaching a removed hostname from the project
 * (#141, criterion 9).
 *
 * One request where an activation takes three, and the asymmetry is real rather
 * than an omission. An activation has to establish two separate facts — that
 * the project may serve the name, and that the name resolves to the provider —
 * because getting either wrong marks a hostname active that answers nothing. A
 * release establishes one, and MICS has already stopped serving the hostname
 * before this is called, so there is nothing to confirm afterwards: whatever
 * the provider does, the row is deactivated and the address is dark.
 *
 * **A `404` or a `410` is success.** Both are the endpoint saying the project
 * does not hold this domain, which is exactly the state being asked for — a
 * domain that never reached the provider because its activation failed, or one
 * a previous release already detached. Reporting either as a failure would log
 * `error` with a remediation instruction at an operator who has nothing to
 * reconcile, burying the lines that do need them.
 *
 * Every other status, and every way of not getting an answer, is
 * `NOT_RELEASED` with the provider's own words for the log. The caller does not
 * branch on which: the removal has committed either way, and what an operator
 * needs is the hostname and a reason, not a taxonomy. `409` — the project is
 * being transferred — is the one worth naming as a genuine "try again later",
 * and it reaches the log with Vercel's own message.
 */
export function vercelDomainReleaser(credentials: VercelCredentials): DomainReleaser {
  const project = encodeURIComponent(credentials.projectId);

  return async (hostname): Promise<ProviderRelease> => {
    const removed = await call(
      `/v9/projects/${project}/domains/${encodeURIComponent(hostname)}`,
      // No `removeRedirects`. The endpoint offers to remove every other domain
      // on the project that redirects to this one, which would let removing one
      // municipality's address take down another's — the body is omitted rather
      // than sent false, so a default changing on Vercel's side is a request we
      // never made rather than one we made wrongly.
      { method: "DELETE" },
      credentials,
    );

    if (removed.status === null) {
      return { kind: "NOT_RELEASED", detail: removed.detail };
    }

    // `404` and `410` are the domain not being on the project, which is the
    // state asked for. See the docblock: an activation that never succeeded,
    // and a release that already did, both land here.
    if (removed.status < 300 || removed.status === 404 || removed.status === 410) {
      return { kind: "RELEASED" };
    }

    return {
      kind: "NOT_RELEASED",
      detail: providerMessage(removed.body, removed.status),
    };
  };
}
