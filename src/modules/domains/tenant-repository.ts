import { and, asc, desc, eq } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import {
  type DomainStatus,
  type DomainType,
  municipalityDomains,
} from "@/db/schema";
import { isUniqueViolation, uniqueViolationConstraint } from "@/db/unique-violation";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { AppError } from "@/lib/errors/app-error";

import { DOMAIN_RECORD_COLUMNS, type DomainRecord } from "./repository";

/**
 * `municipality_domains`, from the tenant's side (PRD §12, §87; ticket #137).
 *
 * The counterpart `./repository.ts`'s docblock promised. Every function here
 * takes a `TenantRequestContext` and applies `municipality_id = context
 * .municipalityId` itself (§61, CODING_STANDARDS 1.2) — the tenant comes from
 * the hostname the request arrived on and from nowhere else, so a municipality
 * id in a body, a query string or an `x-mics-*` header takes no part in any
 * read or write below (§14, §80, CODING_STANDARDS 1.1).
 *
 * It does not share the platform functions and must not: those take a
 * `PlatformContext`, which is a §21.4 operation's proof that `platformRoute`
 * ran (ADR-0002, #29), and widening one of them so a tenant route could call it
 * would delete that proof for the platform caller too.
 */

/**
 * A domain as its own municipality sees it: the platform's projection plus the
 * verification bookkeeping (§12, story 3).
 *
 * The token is on it because the tenant is the one party that has to know it —
 * it is what their DNS record carries — and off `DomainRecord` because the
 * platform register has no use for a tenant's secret (§7.2). Every field below
 * `status` is null or zero on a `PLATFORM_SUBDOMAIN`, which has nothing to
 * prove.
 */
export type TenantDomainRecord = DomainRecord & {
  verificationToken: string | null;
  verificationCheckedAt: Date | null;
  verificationFailureReason: string | null;
  verificationAttempts: number;
  verificationGivenUpAt: Date | null;
};

const TENANT_RECORD_COLUMNS = {
  ...DOMAIN_RECORD_COLUMNS,
  verificationToken: municipalityDomains.verificationToken,
  verificationCheckedAt: municipalityDomains.verificationCheckedAt,
  verificationFailureReason: municipalityDomains.verificationFailureReason,
  verificationAttempts: municipalityDomains.verificationAttempts,
  verificationGivenUpAt: municipalityDomains.verificationGivenUpAt,
};

/**
 * The tenant's own domains, primary first then alphabetical — the same order
 * the platform register uses, so one municipality's rows read identically in
 * both places.
 *
 * Unpaginated, for the reason `listPlatformDomains` is: a municipality has a
 * handful of hostnames, bounded by how many addresses an institution publishes,
 * and the screen renders them together (§82).
 */
export async function listTenantDomains(
  context: TenantRequestContext,
  db: SchemaDatabase,
): Promise<TenantDomainRecord[]> {
  return db
    .select(TENANT_RECORD_COLUMNS)
    .from(municipalityDomains)
    .where(eq(municipalityDomains.municipalityId, context.municipalityId))
    .orderBy(desc(municipalityDomains.isPrimary), asc(municipalityDomains.hostname));
}

/**
 * Whether this municipality already has the one hostname §12 calls its primary.
 *
 * Read inside the registration's transaction, for the reason `hasPrimaryDomain`
 * is: `municipality_domains_one_primary_idx` allows one such row per
 * municipality, and reading it outside would let two concurrent registrations
 * both believe they are the first.
 */
export async function hasTenantPrimaryDomain(
  context: TenantRequestContext,
  db: SchemaDatabase,
): Promise<boolean> {
  const [row] = await db
    .select({ id: municipalityDomains.id })
    .from(municipalityDomains)
    .where(
      and(
        eq(municipalityDomains.municipalityId, context.municipalityId),
        eq(municipalityDomains.isPrimary, true),
      ),
    )
    .limit(1);

  return row !== undefined;
}

/**
 * Records one municipality's claim to one hostname.
 *
 * `municipalityId` is taken from the context and is not a parameter: the row
 * this writes is what a later request's hostname will resolve *through*, so
 * letting a caller name the tenant would be letting a caller choose whose
 * traffic a hostname carries (CODING_STANDARDS 1.1, 1.2).
 *
 * `hostname` must already be normalized — `resolveHostnameClaim` is what
 * normalizes it — and this is the write `UNIQUE(hostname)` (§12) guards.
 *
 * **The conflict names nobody, and nothing here looks.** A hostname already
 * registered gets `CONFLICT` and its plain-language message whether the holder
 * is another municipality or this one, so the refusal cannot be used to ask
 * which municipality owns a hostname (§7.2, §15, §79, story 12). That is also
 * why "already registered" is absent from the pure claim verdict: answering it
 * needs the table, and the table answers it by refusing rather than by
 * reporting.
 */
export async function insertTenantDomain(
  context: TenantRequestContext,
  db: SchemaDatabase,
  domain: {
    hostname: string;
    domainType: DomainType;
    isPrimary: boolean;
    isVerified: boolean;
    isActive: boolean;
    status: DomainStatus;
    verifiedAt: Date | null;
    verificationToken: string | null;
  },
): Promise<TenantDomainRecord> {
  try {
    const [row] = await db
      .insert(municipalityDomains)
      .values({ ...domain, municipalityId: context.municipalityId })
      .returning(TENANT_RECORD_COLUMNS);

    // A returning insert of one row returns one row; the assertion narrows the
    // array type rather than assuming anything about the database.
    return row!;
  } catch (cause) {
    if (isUniqueViolation(cause)) {
      throw new AppError("CONFLICT", {
        detail: "A unique constraint refused the domain",
        logFields: {
          municipalityId: context.municipalityId,
          hostname: domain.hostname,
          // Which index objected is the operator's to know and not the
          // caller's, so it is named here and not in the detail (§85).
          constraint: uniqueViolationConstraint(cause),
        },
        cause,
      });
    }

    throw cause;
  }
}
