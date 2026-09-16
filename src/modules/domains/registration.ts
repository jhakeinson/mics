import type { SchemaDatabase } from "@/db/client";
import { DOMAIN_STATUS_BOOLEANS } from "@/db/schema";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { AppError } from "@/lib/errors/app-error";
import type { HostnameConfig } from "@/lib/tenant/hostname";
import { buildAuditDiff, writeAuditLog, type AuditRequestContext } from "@/modules/audit";

import { resolveHostnameClaim } from "./claimability";
import type { RegisterDomainInput } from "./contract";
import { MUNICIPALITY_DOMAIN_ENTITY_TYPE } from "./assignment";
import {
  hasTenantPrimaryDomain,
  insertTenantDomain,
  type TenantDomainRecord,
} from "./tenant-repository";
import { generateVerificationToken } from "./verification-token";

/**
 * A municipality claiming a hostname (PRD §8.3, §12, §87; ticket #137, story 1).
 *
 * **What it writes is a claim and nothing more.** A `CUSTOM_DOMAIN` row is
 * written unverified and not serving, so a request arriving on that hostname
 * resolves no tenant and meets the neutral 404 an unknown hostname meets — the
 * resolver's predicate is `is_verified AND is_active` and this deliberately
 * satisfies neither (§13, §15, story 11). Proving the DNS is #138's, and
 * turning a proven domain on is #139's.
 *
 * The exception is #137's second decision: **a hostname under the platform's
 * own root domain is accepted and resolves at once**, as a `PLATFORM_SUBDOMAIN`
 * written verified and active. There is nothing for the municipality to prove —
 * the platform owns the zone and already answers for it (§8.2, §11) — so a
 * verification the platform would be performing against itself would be
 * theatre. *This deliberately moves a decision #31 placed with the platform
 * onto the tenant*: a super administrator assigning a subdomain
 * (`assignPlatformSubdomain`) and a municipal administrator self-serving one
 * now both write that row. They share the pure seam and nothing else —
 * `assignPlatformSubdomain` takes a `PlatformContext` by construction
 * (ADR-0002, #29), which a tenant route cannot produce, so this is its
 * tenant-scoped counterpart rather than a second caller of it.
 *
 * The order is what makes the refusals honest, and it is
 * `assignPlatformSubdomain`'s order: classify and normalize first, so an
 * unclaimable hostname never reaches the database; then one transaction holding
 * the insert and its audit row, so a hostname claimed with no record of who
 * claimed it is not a state this can reach (§84, CODING_STANDARDS 4.2).
 *
 * `config` is a parameter rather than a read of `serverEnv()`, for the reason
 * `resolveTenant` takes one (ADR-0002): the deployment's root domain decides
 * the answer, and a test drives it without an environment.
 */

/** §37's event name for the write below — story 15's "registration … recorded". */
export const MUNICIPALITY_DOMAIN_REGISTERED = "municipality_domain.registered";

/**
 * The audit context for a municipal administrator's write to their own tenant's
 * rows.
 *
 * Every field comes off the resolved request context, `actorRole` included: the
 * role is the one the actor held at the time (§46), and §20's reconciliation
 * already put the reconciled organization's role there. Unlike
 * `assignPlatformSubdomain`'s, none of it is a constant — a platform write has
 * exactly one role to name and a tenant write has four.
 */
function domainAuditContext(context: ScopedRequestContext): AuditRequestContext {
  return {
    municipalityId: context.municipalityId,
    actorId: context.actorId,
    actorRole: context.actorRole,
    correlationId: context.correlationId,
    ipAddress: context.ipAddress,
    userAgent: context.userAgent,
  };
}

/**
 * What the row says, for each of the two kinds of hostname a municipality may
 * register.
 *
 * Built from `DOMAIN_STATUS_BOOLEANS` rather than stating the booleans beside
 * the status, which is the whole of #137's third decision: the two cannot
 * disagree because only one of them is written down.
 * `tests/unit/domain-status-agreement.test.ts` is what holds every write in
 * this phase to it.
 */
function claimState(domainType: "PLATFORM_SUBDOMAIN" | "CUSTOM_DOMAIN") {
  if (domainType === "PLATFORM_SUBDOMAIN") {
    return {
      status: "ACTIVE" as const,
      ...DOMAIN_STATUS_BOOLEANS.ACTIVE,
      // Null even though the row is verified, exactly as `insertMunicipalityDomain`
      // writes it: `verified_at` records the moment a verification happened, and
      // none did. A platform subdomain is usable because the platform answers
      // for its own root domain, not because anything checked it.
      verifiedAt: null,
      // No token, and this is a security property rather than an economy: a
      // token is a credential, and minting one for a hostname nobody has to
      // prove would put a secret on a row for no reason (#137's criterion 8).
      verificationToken: null,
    };
  }

  return {
    status: "PENDING_VERIFICATION" as const,
    ...DOMAIN_STATUS_BOOLEANS.PENDING_VERIFICATION,
    verifiedAt: null,
    verificationToken: generateVerificationToken(),
  };
}

/**
 * Registers a hostname to the request's own tenant, and audits it.
 *
 * Takes a `ScopedRequestContext` rather than a `TenantRequestContext`: a
 * municipality's hostnames belong to the municipality as a whole, so the route
 * has already refused a barangay-scoped actor, and taking the narrower type
 * means a caller that has not made that check cannot reach this
 * (CODING_STANDARDS 1.3).
 */
export async function registerDomain(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  input: RegisterDomainInput,
  config: HostnameConfig,
): Promise<TenantDomainRecord> {
  const claim = resolveHostnameClaim(input.hostname, config);

  if (claim.kind === "REFUSED") {
    // `VALIDATION_FAILED`, because the hostname is the request's own content
    // and nothing about another tenant is involved. **Which rule refused it
    // goes to the log and not to the response** (§85, CODING_STANDARDS 7.1,
    // #137's criterion 9): the mapper answers the caller with the code's own
    // plain-language message, and `detail` never reaches them.
    throw new AppError("VALIDATION_FAILED", {
      detail: `The hostname cannot be claimed: ${claim.reason}`,
      logFields: {
        refusalReason: claim.reason,
        municipalityId: context.municipalityId,
      },
    });
  }

  const state = claimState(claim.domainType);

  const domain = await db.transaction(async (tx) => {
    // The municipality's first hostname is its canonical one — but only if it
    // is one that actually answers. An unverified custom domain named
    // "primary" would make the tenant's canonical URL an address that resolves
    // nothing, so a custom domain is never primary at registration and #140's
    // promotion is what moves it once the domain is serving (§12).
    const isPrimary =
      claim.domainType === "PLATFORM_SUBDOMAIN" &&
      !(await hasTenantPrimaryDomain(context, tx));

    const row = await insertTenantDomain(context, tx, {
      hostname: claim.hostname,
      domainType: claim.domainType,
      isPrimary,
      ...state,
    });

    await writeAuditLog(domainAuditContext(context), tx, {
      entityType: MUNICIPALITY_DOMAIN_ENTITY_TYPE,
      entityId: row.id,
      action: MUNICIPALITY_DOMAIN_REGISTERED,
      // The normalized hostname, which is what was stored, rather than what the
      // administrator typed: a trail quoting the input would not say which
      // hostname the municipality now claims. The token is deliberately absent
      // — the trail is readable by every `org:audit:read` holder in the tenant
      // (§46), and a credential does not belong in it (CODING_STANDARDS 7.2).
      diff: buildAuditDiff(null, {
        municipalityId: row.municipalityId,
        hostname: row.hostname,
        domainType: row.domainType,
        isPrimary: row.isPrimary,
        isVerified: row.isVerified,
        isActive: row.isActive,
        status: row.status,
      }),
    });

    return row;
  });

  return domain;
}
