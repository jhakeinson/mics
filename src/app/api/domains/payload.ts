import { serverEnv } from "@/lib/env";
import {
  buildDnsInstructions,
  DEFAULT_DNS_TARGETS,
  isProviderRejection,
  type DnsRecord,
  type DnsTargets,
} from "@/modules/domains";
import type { TenantDomainRecord } from "@/modules/domains";

/**
 * A municipality's own domain on the wire (PRD §12, §87; ticket #137, stories
 * 2 and 3).
 *
 * `municipalityId` is not on it. The caller is the tenant, reached by hostname
 * rather than by id, so publishing the id would give them an identifier with
 * nothing to do — and neither route takes one, because the tenant is never the
 * caller's to name (§14).
 *
 * The **token** is not on it either, and `dnsRecords` is instead: the
 * administrator's need is the records to create, not the secret they contain,
 * and the secret reaches them inside the TXT record's value where it belongs.
 * A payload carrying both would be the same credential twice, one of them in a
 * field a screen might log.
 *
 * `Date`s are serialized here rather than left to `Response.json` to turn one
 * into a string behind the type's back: the payload type is what a caller
 * parses, so it says string.
 */
export type DomainPayload = {
  id: string;
  hostname: string;
  domainType: TenantDomainRecord["domainType"];
  status: TenantDomainRecord["status"];
  isPrimary: boolean;
  isVerified: boolean;
  isActive: boolean;
  verifiedAt: string | null;
  createdAt: string;
  /**
   * When the DNS check last ran, and what it found (#137 left these off until
   * something wrote into them; #138 writes into them).
   *
   * Story 3's whole answer: "succeeded, is pending, or has failed with a
   * reason, so that I know whether to chase our IT team". The reason is a code
   * from `VerificationFailureReason` rather than a sentence — the words belong
   * to whatever renders it, the way every other enumeration on the wire works —
   * and unlike a *claim* refusal it is deliberately the caller's to see: it is
   * a fact about their own zone and discloses nothing about another tenant
   * (CODING_STANDARDS 7.2).
   *
   * `verificationCheckedAt` is also what tells an administrator that a second
   * press inside the minimum interval returned the stored result: the timestamp
   * did not move.
   */
  verificationCheckedAt: string | null;
  verificationFailureReason: string | null;
  /**
   * When the scheduled re-check stopped trying, and null while it is still
   * trying (#140, criterion 6).
   *
   * On the wire now that something writes it. `status` already carries *that*
   * the schedule gave up — `VERIFICATION_ABANDONED` and `ACTIVATION_ABANDONED`
   * are two of the five values — and this is *when*, which is the half of the
   * story a screen needs to say anything useful: "we stopped checking" is a
   * fact an administrator can only act on once they know whether it was an hour
   * ago or last month.
   *
   * One field for both halves, because the column is one: which half gave up is
   * `status`'s to say, and why is the matching failure reason's.
   */
  verificationGivenUpAt: string | null;
  /**
   * What the *host* said about serving this domain, and when it was asked
   * (#139, criteria 6 and 7).
   *
   * Three fields rather than one because there are three outcomes and #142 has
   * to render each. `activationFailureReason` is a code from
   * `ActivationFailureReason`, which partitions into the one outage
   * (`PROVIDER_UNAVAILABLE` — retryable, and nothing for the municipality to
   * do) and the rejections (`PROVIDER_REJECTION_REASONS` — the provider
   * answered no, and said why); `isProviderRejection` is that partition, so a
   * screen does not have to restate it.
   *
   * **Deliberately separate from `verificationFailureReason` above.** A domain
   * can carry one of each and they ask for different things: that one is about
   * the `_vercel` TXT record proving the zone is theirs, this one is about
   * whether the host will serve the hostname. Telling an administrator their
   * verification failed when it passed is how they spend a day re-reading a
   * record that was never the problem.
   *
   * `activationFailureDetail` is the provider's own words, and is on the wire
   * for rejections only — an outage's detail names our failure to reach a third
   * party and stays in the log (CODING_STANDARDS 7.1). The column is null for
   * an outage, so this needs no filter of its own.
   */
  activationAttemptedAt: string | null;
  activationFailureReason: string | null;
  activationFailureDetail: string | null;
  /**
   * Whether `activationFailureReason` is the provider having answered *no*
   * rather than not having answered at all — `isProviderRejection`'s
   * partition, computed here so the screen that renders it (#142) does not
   * restate which codes are which, and cannot drift from the module when a
   * reason is added.
   */
  isProviderRejection: boolean;
  /**
   * Any further record the host demands before it will serve this hostname —
   * its `_vercel` challenge when another account holds the domain, or the
   * `A`/`CNAME` it recommends when the hostname resolves elsewhere.
   *
   * The same `DnsRecord` shape as `dnsRecords` below, so one screen renders
   * both with one component, and empty rather than null when there is nothing
   * to publish: a list is what the caller iterates either way.
   */
  activationRequiredRecords: readonly DnsRecord[];
  /**
   * The records the municipality's IT team has to create (story 2), built from
   * this domain's own token.
   *
   * Empty for a `PLATFORM_SUBDOMAIN`: the platform owns that zone and already
   * answers for it, so there is nothing for anyone to create — which is the
   * visible half of #137's second decision.
   */
  dnsRecords: readonly DnsRecord[];
  /**
   * When the municipality retired this address, or null while it is still one
   * of theirs (#141, criteria 8 and 10).
   *
   * On the wire because the two booleans cannot say it. `isActive: false` is
   * also what a domain the host would not serve looks like, and the screen has
   * to tell "we took this down" from "the host has not turned it on yet" — the
   * first is finished and the second is waiting on a retry. It is also what
   * tells an administrator their removal landed, on the response to the removal
   * itself.
   */
  removedAt: string | null;
};

/**
 * This deployment's provider targets, or the documented defaults.
 *
 * Resolved here — at the boundary that is already reading the environment —
 * rather than inside the builder, which stays pure and takes them as an
 * argument so a test can drive both cases without one (ADR-0002).
 *
 * Exported and passed *in* to `domainPayload` rather than read inside it, for
 * the reason `hostnameConfig()` is read once in the route: the list serializes
 * a row at a time, and a read of the environment per row would make the number
 * of `serverEnv()` calls a function of how many hostnames a tenant holds.
 */
export function dnsTargets(): DnsTargets {
  const env = serverEnv();

  return {
    apexIpv4: env.VERCEL_DNS_APEX_IP ?? DEFAULT_DNS_TARGETS.apexIpv4,
    cnameTarget: env.VERCEL_DNS_CNAME_TARGET ?? DEFAULT_DNS_TARGETS.cnameTarget,
  };
}

export function domainPayload(
  record: TenantDomainRecord,
  targets: DnsTargets,
): DomainPayload {
  return {
    id: record.id,
    hostname: record.hostname,
    domainType: record.domainType,
    status: record.status,
    isPrimary: record.isPrimary,
    isVerified: record.isVerified,
    isActive: record.isActive,
    verifiedAt: record.verifiedAt?.toISOString() ?? null,
    createdAt: record.createdAt.toISOString(),
    verificationCheckedAt: record.verificationCheckedAt?.toISOString() ?? null,
    verificationGivenUpAt: record.verificationGivenUpAt?.toISOString() ?? null,
    verificationFailureReason: record.verificationFailureReason,
    activationAttemptedAt: record.activationAttemptedAt?.toISOString() ?? null,
    activationFailureReason: record.activationFailureReason,
    activationFailureDetail: record.activationFailureDetail,
    isProviderRejection: isProviderRejection(record.activationFailureReason),
    activationRequiredRecords: record.activationRequiredRecords ?? [],
    // Keyed off the token rather than off `domainType`, so the one row that
    // could carry instructions is the one row that has something to prove.
    dnsRecords:
      record.verificationToken === null
        ? []
        : buildDnsInstructions(
            { hostname: record.hostname, verificationToken: record.verificationToken },
            targets,
          ),
    removedAt: record.removedAt?.toISOString() ?? null,
  };
}

/** What `GET /api/domains` answers: every hostname this municipality holds. */
export type DomainListPayload = DomainPayload[];
