import type { MunicipalityRecord } from "@/modules/municipalities";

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

/** What `GET /api/municipalities` answers with. */
export type MunicipalityListPayload = { municipalities: MunicipalityPayload[] };
