import { and, asc, desc, eq } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import {
  type DomainStatus,
  type DomainType,
  DOMAIN_STATUS_BOOLEANS,
  municipalities,
  municipalityDomains,
} from "@/db/schema";
import { isUniqueViolation, uniqueViolationConstraint } from "@/db/unique-violation";
import type { PlatformContext } from "@/lib/api/platform-route";
import { AppError } from "@/lib/errors/app-error";

/**
 * `municipality_domains`, from the platform side (PRD §12, §57).
 *
 * Every function takes a `PlatformContext` first, for the reason
 * `src/modules/municipalities/repository.ts` does: assigning a hostname is a
 * §21.4 operation, and a caller that has not passed `platformRoute`'s check
 * cannot construct the argument (ADR-0002, #29). The table *is*
 * tenant-owned — it carries `municipality_id` — so the reads below still
 * filter by it where they are about one municipality; what they cannot do is
 * derive that tenant from a hostname, because the row being written is what
 * the hostname will later resolve *through* (CODING_STANDARDS 1.1, 1.2).
 *
 * The tenant-scoped counterpart, for the municipal administrator who manages
 * their own domains, is `./tenant-repository.ts` (#137). It applies the
 * `municipality_id` predicate itself from a `TenantRequestContext` rather than
 * sharing these functions: loosening a `PlatformContext` parameter so both
 * could call one function would take away the thing that makes a §21.4
 * operation unreachable from a tenant route (CODING_STANDARDS 1.2).
 */

/** A domain as the platform administrator sees it (PRD §12). */
export type DomainRecord = {
  id: string;
  municipalityId: string;
  hostname: string;
  domainType: DomainType;
  isPrimary: boolean;
  isVerified: boolean;
  isActive: boolean;
  /**
   * Where the hostname is in §87's lifecycle (#137). Beside the two booleans
   * rather than instead of them: they are what tenant resolution reads, and
   * this is the same fact in the vocabulary a screen uses.
   */
  status: DomainStatus;
  verifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * The projection both sides of the table share (#137).
 *
 * Exported so the tenant-scoped repository selects the same columns rather than
 * its own list: two projections of one row are two places a column added to
 * `DomainRecord` can be forgotten, and the second one only fails at runtime.
 */
export const DOMAIN_RECORD_COLUMNS = {
  id: municipalityDomains.id,
  municipalityId: municipalityDomains.municipalityId,
  hostname: municipalityDomains.hostname,
  domainType: municipalityDomains.domainType,
  isPrimary: municipalityDomains.isPrimary,
  isVerified: municipalityDomains.isVerified,
  isActive: municipalityDomains.isActive,
  status: municipalityDomains.status,
  verifiedAt: municipalityDomains.verifiedAt,
  createdAt: municipalityDomains.createdAt,
  updatedAt: municipalityDomains.updatedAt,
};

/**
 * `UNIQUE(hostname)`'s refusal, and the partial primary index's, as the one
 * `AppError` both sides of this module raise (#31, #137).
 *
 * Shared deliberately, and it is the *only* thing the platform and tenant
 * repositories share. Their context types are separate on purpose — that is
 * what makes a §21.4 operation unreachable from a tenant route — but how a
 * conflict is *reported* is a disclosure rule rather than an authorization one,
 * and two copies of it are two places the wrong thing can be said.
 *
 * **It names no holder, and nothing here looks.** The caller gets `CONFLICT`
 * and its plain-language message whether the hostname belongs to another
 * municipality or to their own, so the refusal cannot be used to ask which
 * municipality owns a hostname (CODING_STANDARDS 7.2, §15, §79).
 */
export function domainConflict(
  cause: unknown,
  fields: { municipalityId: string; hostname: string },
): AppError {
  return new AppError("CONFLICT", {
    detail: "A unique constraint refused the domain",
    logFields: {
      ...fields,
      // Which of the table's two unique indexes objected is the operator's to
      // know and not the caller's, so it is named here and not in the detail:
      // `hostname`, or the partial index that allows one primary per
      // municipality, which two concurrent *first* writes can both trip (§85).
      constraint: uniqueViolationConstraint(cause),
    },
    cause,
  });
}

/**
 * Every municipality's domains, primary first, for the register that lists the
 * tenants beside the URLs they answer on (§57).
 *
 * Unpaginated for the same reason `listMunicipalities` is: the row set is the
 * platform's own hostnames, which §82 bounds with the municipalities they
 * belong to, and the register renders them together.
 */
export async function listPlatformDomains(
  context: PlatformContext,
  db: SchemaDatabase,
): Promise<DomainRecord[]> {
  return db
    .select(DOMAIN_RECORD_COLUMNS)
    .from(municipalityDomains)
    .orderBy(desc(municipalityDomains.isPrimary), asc(municipalityDomains.hostname));
}

/**
 * One row of the platform's domain register (#142, criterion 7): a domain, the
 * municipality it belongs to, and enough of §87's lifecycle to say where a
 * stuck onboarding is stuck.
 *
 * The **token is not on it**, for the reason `DomainRecord` leaves it off: it
 * is the tenant's secret to publish, and the register has no use for it
 * (CODING_STANDARDS 7.2). The reasons are, because "which municipalities are
 * waiting on their own IT team, and which on us" is the question a platform
 * administrator comes here to answer — and every one of them is already a code
 * from a closed vocabulary rather than free text, apart from the provider's own
 * words for a rejection, which are about a public hostname.
 *
 * `municipalityName` rather than a second request: the register reads by
 * municipality, and an id alone would leave the screen joining two payloads in
 * the browser.
 */
export type DomainRegisterRecord = DomainRecord & {
  municipalityName: string;
  verificationCheckedAt: Date | null;
  verificationFailureReason: string | null;
  verificationGivenUpAt: Date | null;
  activationAttemptedAt: Date | null;
  activationFailureReason: string | null;
  activationFailureDetail: string | null;
  removedAt: Date | null;
};

/**
 * Every municipality's domains with their lifecycle state, for the platform's
 * register (§57; #142, criterion 7) — grouped by municipality, primary first
 * within each.
 *
 * Unpaginated for the reason `listPlatformDomains` is: §82 bounds the row set
 * with the municipalities it belongs to, and a handful of hostnames each.
 *
 * Every row of the table, retired ones included: a register that hid a removed
 * address would leave an operator unable to tell "never registered" from "taken
 * down", which is #141's whole reason for keeping the row.
 */
export async function listDomainRegister(
  context: PlatformContext,
  db: SchemaDatabase,
): Promise<DomainRegisterRecord[]> {
  return db
    .select({
      ...DOMAIN_RECORD_COLUMNS,
      municipalityName: municipalities.name,
      verificationCheckedAt: municipalityDomains.verificationCheckedAt,
      verificationFailureReason: municipalityDomains.verificationFailureReason,
      verificationGivenUpAt: municipalityDomains.verificationGivenUpAt,
      activationAttemptedAt: municipalityDomains.activationAttemptedAt,
      activationFailureReason: municipalityDomains.activationFailureReason,
      activationFailureDetail: municipalityDomains.activationFailureDetail,
      removedAt: municipalityDomains.removedAt,
    })
    .from(municipalityDomains)
    .innerJoin(municipalities, eq(municipalities.id, municipalityDomains.municipalityId))
    .orderBy(
      asc(municipalities.name),
      asc(municipalityDomains.municipalityId),
      desc(municipalityDomains.isPrimary),
      asc(municipalityDomains.hostname),
    );
}

/**
 * Whether the municipality already has the one hostname §12 calls its primary.
 *
 * Read inside the assignment's transaction, because the answer decides what
 * the row about to be inserted says: the partial unique index means "primary"
 * is a claim only one row per municipality may make, and reading it outside
 * the transaction would let two concurrent assignments both believe they are
 * the first.
 */
export async function hasPrimaryDomain(
  context: PlatformContext,
  db: SchemaDatabase,
  municipalityId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: municipalityDomains.id })
    .from(municipalityDomains)
    .where(
      and(
        eq(municipalityDomains.municipalityId, municipalityId),
        eq(municipalityDomains.isPrimary, true),
      ),
    )
    .limit(1);

  return row !== undefined;
}

/**
 * Assigns one hostname to one municipality.
 *
 * `hostname` must already be normalized — `resolvePlatformSubdomain` is what
 * normalizes it — and this is the write `UNIQUE(hostname)` (§12) guards: a
 * hostname another municipality holds is a conflict, because the hostname is
 * the only thing tenant resolution has to go on and two claimants would make
 * the tenant ambiguous.
 *
 * The conflict says nothing about who holds it, and nothing here looks: the
 * caller gets `CONFLICT` and its plain-language message whether the holder is
 * another municipality or this one, so the refusal cannot be used to ask which
 * municipality owns a hostname (CODING_STANDARDS 7.2, §15, §79).
 */
export async function insertMunicipalityDomain(
  context: PlatformContext,
  db: SchemaDatabase,
  domain: {
    municipalityId: string;
    hostname: string;
    domainType: DomainType;
    isPrimary: boolean;
    /**
     * §12's flag, and in this phase a statement about the domain type rather
     * than about DNS: nothing here verifies anything (Phase 11 owns custom
     * domain verification), and a platform subdomain has nothing to prove
     * because the platform already answers for its own root domain (§8.2,
     * §11).
     */
    isVerified: boolean;
  },
): Promise<DomainRecord> {
  // A platform subdomain is assigned to serve the municipality from the next
  // request, so a verified one is `ACTIVE`; an unverified one is a claim and
  // serves nothing, which is what §8.3 means and what Phase 11 proves by DNS.
  const status = domain.isVerified ? "ACTIVE" : "PENDING_VERIFICATION";

  try {
    const [row] = await db
      .insert(municipalityDomains)
      .values({
        ...domain,
        // `status` carries no column default (#137), so the write names the
        // state it is in — and then takes **both booleans from the status**
        // rather than stating one of them here. `isActive: true` used to be
        // hard-coded beside a derived status, which agreed only because the
        // one caller passes `isVerified: true`: an unverified row would have
        // been written `PENDING_VERIFICATION` *and* serving, which is the
        // (false, true) pair `DOMAIN_STATUS_BOOLEANS` declares unreachable and
        // the pair that would let an unproven hostname resolve a tenant.
        // Going through the agreement in one direction makes that
        // unrepresentable instead of merely unreached.
        status,
        ...DOMAIN_STATUS_BOOLEANS[status],
        // Null even for a verified row, deliberately: `verified_at` records
        // the moment a verification happened, and in this phase none did. A
        // platform subdomain is usable because the platform answers for its
        // own root domain, not because anything checked it — Phase 11 writes
        // the flag and this timestamp together when it proves a custom
        // domain's DNS (§8.3).
        verifiedAt: null,
      })
      .returning(DOMAIN_RECORD_COLUMNS);

    // A returning insert of one row returns one row; the assertion narrows the
    // array type rather than assuming anything about the database.
    return row!;
  } catch (cause) {
    if (isUniqueViolation(cause)) {
      throw domainConflict(cause, {
        municipalityId: domain.municipalityId,
        hostname: domain.hostname,
      });
    }

    throw cause;
  }
}
