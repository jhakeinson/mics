import type { BrandingRecord } from "@/modules/branding";

/**
 * A municipality's branding on the wire (PRD §19).
 *
 * `id` is not on it. The tenant has exactly one branding row and it is reached
 * by hostname rather than by id, so publishing one would give a caller an
 * identifier with nothing to do — and the update route deliberately takes no
 * id, because the tenant is never the caller's to name (§14).
 *
 * `updatedAt` is serialized here rather than left to `Response.json` to turn a
 * `Date` into a string behind the type's back: the payload type is what a
 * caller parses, so it says string.
 */
export type BrandingPayload = Omit<BrandingRecord, "id" | "updatedAt"> & {
  updatedAt: string;
};

export function brandingPayload(record: BrandingRecord): BrandingPayload {
  return {
    appName: record.appName,
    logoUrl: record.logoUrl,
    faviconUrl: record.faviconUrl,
    primaryColor: record.primaryColor,
    secondaryColor: record.secondaryColor,
    accentColor: record.accentColor,
    headerText: record.headerText,
    footerText: record.footerText,
    updatedAt: record.updatedAt.toISOString(),
  };
}

/**
 * What `GET /api/branding` answers: the tenant's branding, or `null` when it
 * has none.
 *
 * Null rather than a row of nulls, and rather than a refusal: a municipality
 * with no branding row is the ordinary state before an administrator has
 * configured one, and it renders the platform theme (§64.1, story 12). The
 * caller has to say what it does about that, which is the point of the type.
 */
export type BrandingReadPayload = BrandingPayload | null;
