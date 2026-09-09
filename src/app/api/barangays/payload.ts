import type { BarangayRecord } from "@/modules/barangays";

/**
 * What §55's management surface puts on the wire (#57).
 *
 * No `municipalityId`. Every row in the response belongs to the hostname's
 * tenant, there was no parameter that could have named another, and echoing an
 * id back would suggest there had been (§14, CODING_STANDARDS 1.1). The
 * screen has no use for one either: it manages one municipality, the one it was
 * served on.
 *
 * `status` travels because it is what decides whether the barangay accepts new
 * records (§47), and it is the field the roster's own action operates on.
 *
 * The timestamps are serialized here rather than left to `Response.json` to
 * turn a `Date` into a string behind the type's back — the payload type is what
 * a caller parses, so it says string.
 */
export type BarangayPayload = Omit<
  BarangayRecord,
  "createdAt" | "updatedAt"
> & {
  createdAt: string;
  updatedAt: string;
};

export function barangayPayload(record: BarangayRecord): BarangayPayload {
  return {
    ...record,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

/** What `GET /api/barangays` answers with: the municipality's whole roster (§55). */
export type BarangayListPayload = {
  barangays: BarangayPayload[];
};
