import type { DomainRecord } from "@/modules/domains";
import type { MunicipalityRecord } from "@/modules/municipalities";

/**
 * One of a municipality's hostnames on the wire (PRD §12).
 *
 * The flags travel because they are what decides whether the hostname serves
 * anything: tenant resolution reads `is_active` and `is_verified`, and
 * `is_primary` says which of a municipality's hostnames is its canonical one.
 */
export type DomainPayload = Omit<
  DomainRecord,
  "verifiedAt" | "createdAt" | "updatedAt"
> & {
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export function domainPayload(record: DomainRecord): DomainPayload {
  return {
    ...record,
    verifiedAt: record.verifiedAt?.toISOString() ?? null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

/**
 * One municipality on the wire (PRD §57).
 *
 * `status` and `clerkOrgId` are part of it deliberately: ADR-0005's
 * intermediate state is only "visible and retryable" if the list says which
 * rows are in it, and the presence of an organization id is what says the
 * second system caught up.
 *
 * The timestamps are serialized here rather than left to `Response.json` to
 * turn a `Date` into a string behind the type's back — the payload type is
 * what a caller parses, so it says string.
 */
export type MunicipalityPayload = Omit<
  MunicipalityRecord,
  "createdAt" | "updatedAt"
> & {
  createdAt: string;
  updatedAt: string;
};

export function municipalityPayload(record: MunicipalityRecord): MunicipalityPayload {
  return {
    ...record,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

/**
 * What `GET /api/municipalities` answers with.
 *
 * The domains are a list beside the municipalities rather than a field on each
 * one, deliberately. A municipality's hostnames outlive the operations that
 * answer with the municipality — a retry (#29) returns the row and knows
 * nothing about its domains — so nesting them would make every such response
 * either claim the municipality has none or have to go and read them
 * (§12, #31). Each domain names its municipality, so the register joins them
 * on the client.
 */
export type MunicipalityListPayload = {
  municipalities: MunicipalityPayload[];
  domains: DomainPayload[];
};
