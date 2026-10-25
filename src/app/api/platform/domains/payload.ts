import { isProviderRejection, type DomainRegisterRecord } from "@/modules/domains";

/**
 * One row of the platform's domain register on the wire (#142, criterion 7).
 *
 * `Date`s serialized here rather than left to `Response.json`, so the type a
 * caller parses says string (the convention `src/app/api/domains/payload.ts`
 * argues). `updatedAt` is dropped: nothing on the register reads it.
 */
export type DomainRegisterEntryPayload = Omit<
  DomainRegisterRecord,
  | "verifiedAt"
  | "createdAt"
  | "updatedAt"
  | "verificationCheckedAt"
  | "verificationGivenUpAt"
  | "activationAttemptedAt"
  | "removedAt"
> & {
  verifiedAt: string | null;
  createdAt: string;
  verificationCheckedAt: string | null;
  verificationGivenUpAt: string | null;
  activationAttemptedAt: string | null;
  removedAt: string | null;
  /** `isProviderRejection`'s partition, as the tenant payload carries it. */
  isProviderRejection: boolean;
};

/** What `GET /api/platform/domains` answers: every tenant's hostnames. */
export type DomainRegisterPayload = DomainRegisterEntryPayload[];

function iso(value: Date | null): string | null {
  return value?.toISOString() ?? null;
}

export function domainRegisterEntryPayload(
  record: DomainRegisterRecord,
): DomainRegisterEntryPayload {
  return {
    id: record.id,
    municipalityId: record.municipalityId,
    municipalityName: record.municipalityName,
    hostname: record.hostname,
    domainType: record.domainType,
    status: record.status,
    isPrimary: record.isPrimary,
    isVerified: record.isVerified,
    isActive: record.isActive,
    verificationFailureReason: record.verificationFailureReason,
    activationFailureReason: record.activationFailureReason,
    activationFailureDetail: record.activationFailureDetail,
    verifiedAt: iso(record.verifiedAt),
    createdAt: record.createdAt.toISOString(),
    verificationCheckedAt: iso(record.verificationCheckedAt),
    verificationGivenUpAt: iso(record.verificationGivenUpAt),
    activationAttemptedAt: iso(record.activationAttemptedAt),
    removedAt: iso(record.removedAt),
    isProviderRejection: isProviderRejection(record.activationFailureReason),
  };
}
