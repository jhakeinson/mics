import { serverEnv } from "@/lib/env";
import {
  buildDnsInstructions,
  DEFAULT_DNS_TARGETS,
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
  /*
    The retry bookkeeping — last checked, failure reason, given up — is
    deliberately **not** here. `TenantDomainRecord` carries it, because #137's
    migration adds the columns, but nothing in this phase ever writes a value
    into one: every field would be null on every row this route can produce, and
    a payload field that is always null is a promise to a caller that no code
    keeps. Story 3's "pending, or has failed with a reason" is #138's, and #138
    adds them here when it has something to put in them.
  */
  /**
   * The records the municipality's IT team has to create (story 2), built from
   * this domain's own token.
   *
   * Empty for a `PLATFORM_SUBDOMAIN`: the platform owns that zone and already
   * answers for it, so there is nothing for anyone to create — which is the
   * visible half of #137's second decision.
   */
  dnsRecords: readonly DnsRecord[];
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
    // Keyed off the token rather than off `domainType`, so the one row that
    // could carry instructions is the one row that has something to prove.
    dnsRecords:
      record.verificationToken === null
        ? []
        : buildDnsInstructions(
            { hostname: record.hostname, verificationToken: record.verificationToken },
            targets,
          ),
  };
}

/** What `GET /api/domains` answers: every hostname this municipality holds. */
export type DomainListPayload = DomainPayload[];
