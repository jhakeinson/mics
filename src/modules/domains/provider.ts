import { AppError } from "@/lib/errors/app-error";
import { DOMAIN_ACTIVATION_FAILURE_VALUES } from "@/modules/audit";

import type { DnsRecord } from "./dns-instructions";
import { vercelDomainRegistrar, vercelDomainReleaser } from "./vercel";

/**
 * The one place this application asks the hosting provider to serve a hostname
 * (PRD §8.3, §12, §87; ticket #139, criterion 1).
 *
 * A boundary in exactly the sense `./dns.ts` is one, and for the same reasons:
 * a narrow function type, taken as an argument by whoever needs an answer, with
 * the implementation resolved at the route rather than reached for from inside
 * the decision (ADR-0002). That is what lets
 * `tests/integration/domain-activation.test.ts` drive an outage, a rejection
 * and a success without a Vercel account, and what lets a test prove the
 * *absence* of a call — which is how the retry floor is asserted at all.
 *
 * **Nothing else in the application may call the provider**, and
 * `tests/unit/domain-provider-boundary.test.ts` scans the tree for a second
 * caller. The reason is not tidiness: this is the step that makes a hostname
 * start serving a municipality's data, so "how many places can set that in
 * motion" is a number worth pinning at one (CODING_STANDARDS 8.5).
 *
 * The production implementation is `./vercel.ts`, which is the only file that
 * knows Vercel exists; this one knows a *provider* exists. `selectDomainRegistrar`
 * at the bottom is the choice between it, the no-op, and production's refusal.
 *
 * **Two operations, not one** (#141). `DomainRegistrar` asks the host to serve a
 * hostname and `DomainReleaser` asks it to let one go; both are declared here,
 * both are injected at the route, and neither is reachable from the module that
 * decides what an answer means. They are deliberately separate function types
 * rather than one object with two methods, so an operation is handed exactly
 * the half it needs — `removeDomain` cannot activate anything, and
 * `activateVerifiedDomain` cannot detach anything.
 */

/**
 * Why a hostname is not serving after the provider was asked — the codes
 * `municipality_domains.activation_failure_reason` stores, shown to the
 * administrator (story 3) and logged for the operator (story 16).
 *
 * Derived from the audit vocabulary rather than declared beside it, exactly as
 * `VerificationFailureReason` is and for the reason argued on
 * `DOMAIN_VERIFICATION_FAILURE_VALUES`: a fifth reason does not typecheck until
 * a reader has a label for it, and an unlabelled key is dropped from a rendered
 * audit entry silently.
 *
 * **Three outcomes, not two** (#139's third finding). The members partition
 * into one *outage* and the rejections:
 *
 * - `PROVIDER_UNAVAILABLE` — we could not get an answer: a timeout, a socket
 *   error, a 5xx, a body that did not parse. The provider has no opinion about
 *   this domain, nothing about the municipality's zone is wrong, and the next
 *   caller simply asks again.
 * - `OWNED_ELSEWHERE` — the provider answered and said another account holds
 *   this domain, so it demands its own record before it will serve it. Vercel
 *   reports this as a `409`, or as a `verified: false` response carrying a
 *   `verification` challenge to publish.
 * - `MISCONFIGURED_DNS` — the provider answered and said the hostname does not
 *   resolve to it, so it cannot issue a certificate. Distinct from #138's
 *   `NO_DNS_RECORD`: our TXT proof passed, which is a statement about the
 *   `_vercel` name, and this is a statement about the `A`/`CNAME` at the
 *   hostname itself.
 * - `PROVIDER_REFUSED` — the provider answered and said no for a reason that is
 *   none of the above: the name is not a valid domain, the token has no access
 *   to it, the account needs a payment method.
 */
export type ActivationFailureReason = keyof typeof DOMAIN_ACTIVATION_FAILURE_VALUES;

/**
 * The reasons that are the provider *having answered* rather than our not
 * having reached it (#139's seventh criterion, and what #142 renders
 * differently).
 *
 * Exported as the partition rather than left for a caller to spell out, because
 * the difference decides what an administrator is told: a rejection is
 * something they act on — usually by publishing the record the provider asked
 * for — and an outage is something they wait out. Two places spelling that
 * distinction differently is how a screen ends up telling a municipality to fix
 * a zone that is already correct.
 */
export const PROVIDER_REJECTION_REASONS = [
  "OWNED_ELSEWHERE",
  "MISCONFIGURED_DNS",
  "PROVIDER_REFUSED",
] as const satisfies readonly ActivationFailureReason[];

/**
 * Whether a stored `activation_failure_reason` is one the provider *answered*.
 *
 * Takes `string | null` rather than the union it was derived from, which looks
 * like throwing away the exhaustiveness the type bought and is deliberate: its
 * caller is a screen reading `DomainPayload.activationFailureReason`, and that
 * is a `text` column on the wire — nothing narrows it back to the union at the
 * boundary, so a signature demanding the union would only move the cast to the
 * call site. Widening here keeps the one unsafe step in the one place that
 * knows which strings are meant.
 *
 * It has no caller in `src` yet. #142 renders the three outcomes and is the
 * caller; this lives here rather than there so the partition is spelled beside
 * the union it partitions, which is the thing the docblock above argues for.
 */
export function isProviderRejection(reason: string | null): boolean {
  return (PROVIDER_REJECTION_REASONS as readonly string[]).includes(reason ?? "");
}

/**
 * What asking the provider to serve a hostname came back with — one closed
 * union, for the reason `TxtAnswer` is one: the three ways not to be serving
 * are three different facts and the row, the log and the administrator's screen
 * all need to tell them apart.
 */
export type ProviderRegistration =
  /** The provider holds the hostname and will serve it. The domain goes active. */
  | { readonly kind: "REGISTERED" }
  /**
   * The provider answered and refused. `detail` is its own words and is the
   * caller's to see — it is a fact about the municipality's own hostname, and
   * a code with no instruction is what leaves an administrator on the phone to
   * us. `records` is anything further it demands be published, in the shape
   * `GET /api/domains` already hands their IT team.
   */
  | {
      readonly kind: "REJECTED";
      readonly reason: Exclude<ActivationFailureReason, "PROVIDER_UNAVAILABLE">;
      readonly detail: string;
      readonly records: readonly DnsRecord[];
    }
  /**
   * We did not get an answer. `detail` is for the log and **never** for the
   * caller (CODING_STANDARDS 7.1): it names our own failure to reach a third
   * party, which says nothing a municipality can act on.
   */
  | { readonly kind: "UNAVAILABLE"; readonly detail: string };

/**
 * The boundary itself: a hostname in, an outcome out, and **it does not
 * throw**.
 *
 * Not throwing is part of the contract rather than an implementation detail,
 * exactly as it is for `TxtLookup`. A provider that cannot be reached is an
 * *outcome* of an activation — the row stays verified and dark with the reason
 * recorded (#139, criterion 6) — and an implementation that threw would make
 * every caller responsible for turning an exception back into one of the cases
 * above, which is the translation this type exists to do once.
 *
 * The one deliberate exception is production with no credentials, which is not
 * an outcome of an activation but a broken deployment; see
 * `selectDomainRegistrar`.
 */
export type DomainRegistrar = (hostname: string) => Promise<ProviderRegistration>;

/**
 * The provider for a deployment that has none: it activates the row and says
 * so (#139, criterion 3).
 *
 * **This is not `noProviderActivation`**, and the two must not be confused.
 * That one is `verification.ts`'s inert default — a verified domain stays
 * verified and *dark*, which is what a tree with no activation wired at all
 * does. This one is the opposite: it is the choice a configured-but-credentialless
 * deployment makes deliberately, and it turns the hostname **on** without
 * calling anybody.
 *
 * It exists so the whole path is exercisable where no secret can be held: a
 * worktree on `localhost`, and `.github/workflows/e2e.yml`, which builds the
 * production output and browses it with placeholder keys and reads no secret at
 * all (#142 depends on this). Without it, the one criterion that matters —
 * "after this ticket the hostname *is* the tenant" — would be unprovable
 * anywhere a human was not holding a Vercel token.
 *
 * It logs, at `warn` rather than `info`, on every call. A hostname that went
 * live without the host being told is a correct state in development and a
 * serious one anywhere else, so the line is at the level an operator's filter
 * already catches — and criterion 3 asks for exactly this record.
 */
export function noOpDomainRegistrar(logger: ProviderLogger): DomainRegistrar {
  return async (hostname) => {
    logger.warn("Activating a domain without registering it with a provider", {
      hostname,
      reason: "No provider credentials are configured outside production",
    });

    return { kind: "REGISTERED" };
  };
}

/**
 * The slice of the structured logger this module uses, taken as an argument for
 * the reason everything else here is: `requestLogger()` is async and
 * request-scoped, and a boundary that reached for it would be a boundary a test
 * cannot read the output of.
 */
export type ProviderLogger = {
  warn: (message: string, fields: Record<string, unknown>) => void;
};

/** What `selectDomainRegistrar` needs from the environment, and nothing more. */
export type ProviderConfiguration = {
  /**
   * Whether this deployment is production — `VERCEL_ENV === "production"`, read
   * at the route and passed in so this stays a pure function of its arguments.
   */
  readonly isProduction: boolean;
  readonly apiToken: string | undefined;
  readonly projectId: string | undefined;
  /** Absent for a personal-account project; never part of what production demands. */
  readonly teamId: string | undefined;
};

/**
 * Which provider this deployment activates through (#139, criteria 1–3).
 *
 * Three answers, and the middle one is the whole of the ticket's third
 * decision:
 *
 * - Credentials present: the real one, whatever the environment. A preview
 *   deployment given a token is meant to use it.
 * - Credentials absent, not production: `noOpDomainRegistrar` — the row goes
 *   active and the log says nobody was called.
 * - Credentials absent, **production**: a registrar that logs at `error` and
 *   throws. No domain is activated.
 *
 * **Why the refusal is a registrar that throws rather than a throw from here.**
 * Criterion 2 says the boundary fails loudly and activates nothing, and the
 * temptation is to make `serverEnv()` require the fields — but that throws for
 * the whole process, on paths that have nothing to do with domains, and takes a
 * production deployment down rather than the one operation it cannot perform.
 * Selecting eagerly and throwing *here* is the smaller version of the same
 * mistake: the verify route resolves its collaborators before it knows whether
 * this request will even reach an activation, so a misconfigured deployment
 * would fail every DNS check too — including the ones that legitimately fail,
 * which an administrator would then read as our being broken about *their*
 * zone.
 *
 * So the failure lands where the criterion puts it: at the boundary, when the
 * boundary is actually asked to register something. The operator gets the
 * reason in the log (§85, CODING_STANDARDS 7.1), the caller gets §85's generic
 * 500 with a correlation id, and the DNS proof — which committed before any
 * provider call (see `DomainActivator`) — is not lost.
 *
 * It throws rather than answering `UNAVAILABLE` deliberately. `UNAVAILABLE` is
 * "ask again later", and it would write a reason onto the row, leave a
 * plausible-looking failure state and let a misconfigured production deployment
 * look like an intermittent Vercel. Nothing about a missing credential is
 * retryable, and the loudness criterion 2 asks for is the point.
 */
export function selectDomainRegistrar(
  configuration: ProviderConfiguration,
  logger: ProviderLogger,
): DomainRegistrar {
  const { isProduction, apiToken, projectId, teamId } = configuration;

  if (apiToken !== undefined && projectId !== undefined) {
    return vercelDomainRegistrar({ apiToken, projectId, teamId });
  }

  if (isProduction) {
    return async (hostname) => {
      throw new AppError("INTERNAL_ERROR", {
        detail: "No hosting provider credentials; refusing to activate a domain",
        logFields: {
          hostname,
          // Which one is missing, because "the token is set and the project id
          // is not" is a different half-hour for an operator than "neither is".
          // Never the values themselves (CODING_STANDARDS 7.2).
          hasApiToken: apiToken !== undefined,
          hasProjectId: projectId !== undefined,
        },
      });
    };
  }

  return noOpDomainRegistrar(logger);
}

/**
 * What asking the provider to release a hostname came back with (#141,
 * criterion 9).
 *
 * Two cases and not three, which is the whole difference from
 * `ProviderRegistration` and is worth saying plainly. A registration has to
 * distinguish "the provider refused" from "we could not reach it", because a
 * refusal is an instruction the municipality acts on and an outage is one they
 * wait out — the row carries the reason and a screen renders it. A release
 * carries neither: the row is *already* deactivated by the time this is called,
 * the hostname has already stopped resolving, and nothing the provider says
 * changes what the municipality sees or has to do. So the only thing a caller
 * needs to know is whether the domain was let go, and every way of not letting
 * it go is one fact for the operator's log (story 16).
 *
 * `detail` is for that log and **never** for the caller (CODING_STANDARDS 7.1):
 * it names our own dealings with a third party, which says nothing a
 * municipality can act on and nothing they asked about.
 */
export type ProviderRelease =
  /**
   * The provider no longer holds the hostname for this project. Includes the
   * domain it had never heard of: "not on the project" is the state being asked
   * for, and reporting it as a failure would make every retry of an already
   * successful release look like an outage.
   */
  | { readonly kind: "RELEASED" }
  /** It was not let go — a refusal, an outage, an unparseable answer. */
  | { readonly kind: "NOT_RELEASED"; readonly detail: string };

/**
 * The second half of the boundary: a hostname in, an outcome out, and **it does
 * not throw**.
 *
 * Not throwing is the contract, as it is for `DomainRegistrar`, and here it
 * matters more rather than less. Criterion 9 says a provider failure is logged
 * and leaves the row deactivated — the removal has already committed when this
 * is called (criterion 8's ordering), so an exception travelling out of it
 * would turn a completed removal into §85's 500 and tell a municipality their
 * address is still there when it has stopped resolving.
 *
 * A separate type rather than a second method on `DomainRegistrar`, because the
 * two are reached from different operations and a caller should be able to hold
 * exactly the one it needs: `removeDomain` has no business being handed
 * something that can put a hostname *in front of* a tenant's data.
 */
export type DomainReleaser = (hostname: string) => Promise<ProviderRelease>;

/**
 * The releaser for a deployment that has no provider: it says so and answers
 * `RELEASED` (#139's third decision, read for #141).
 *
 * The counterpart of `noOpDomainRegistrar` and the same argument. A worktree on
 * `localhost` and `.github/workflows/e2e.yml` hold no Vercel credentials, and
 * removal has to be exercisable there or criterion 9's ordering is unprovable
 * anywhere a human is not holding a token. Answering `RELEASED` is honest for a
 * deployment that never registered the hostname with anybody.
 *
 * At `warn` for `noOpDomainRegistrar`'s reason: nobody was told, which is
 * correct in development and serious anywhere else.
 */
export function noOpDomainReleaser(logger: ProviderLogger): DomainReleaser {
  return async (hostname) => {
    logger.warn("Removing a domain without releasing it from a provider", {
      hostname,
      reason: "No provider credentials are configured outside production",
    });

    return { kind: "RELEASED" };
  };
}

/**
 * Which provider a removal releases through (#141, criterion 9).
 *
 * Two answers where `selectDomainRegistrar` has three, and the missing one is
 * the point: **production with no credentials does not refuse here.** That
 * refusal exists because activating a hostname without telling the host would
 * put a tenant's data behind an address nobody is serving, so failing loudly is
 * safer than proceeding. Removal is the opposite direction. The hostname has
 * already stopped resolving, the municipality has already got what they asked
 * for, and throwing would turn a committed removal into a 500 — blocking a
 * municipality from retiring an address over a credential that does not affect
 * whether it is retired. Criterion 9 is explicit that a provider failure leaves
 * the row deactivated rather than failing the removal, and a missing credential
 * is the most predictable provider failure there is.
 *
 * So a credentialless production deployment takes the no-op path and its `warn`
 * line is the operator's notice that a domain was removed in MICS and is still
 * attached to the Vercel project. That is a reconciliation an operator performs,
 * not a reason to refuse a municipality their removal.
 */
export function selectDomainReleaser(
  configuration: ProviderConfiguration,
  logger: ProviderLogger,
): DomainReleaser {
  const { apiToken, projectId, teamId } = configuration;

  if (apiToken !== undefined && projectId !== undefined) {
    return vercelDomainReleaser({ apiToken, projectId, teamId });
  }

  return noOpDomainReleaser(logger);
}
