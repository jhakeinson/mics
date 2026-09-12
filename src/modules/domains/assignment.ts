import type { SchemaDatabase } from "@/db/client";
import type { PlatformContext } from "@/lib/api/platform-route";
import { AppError } from "@/lib/errors/app-error";
import type { HostnameConfig } from "@/lib/tenant/hostname";
import { buildAuditDiff, writeAuditLog, type AuditRequestContext } from "@/modules/audit";
import { SUPER_ADMIN_ROLE } from "@/modules/auth";
import { findMunicipality } from "@/modules/municipalities";

import type { AssignPlatformSubdomainInput } from "./contract";
import { resolvePlatformSubdomain } from "./platform-subdomain";
import {
  hasPrimaryDomain,
  insertMunicipalityDomain,
  type DomainRecord,
} from "./repository";

/**
 * Giving a municipality a URL (PRD §8.2, §12, §57, ticket #31).
 *
 * The assignment is complete in itself: a platform subdomain is served by the
 * platform's own wildcard (§11), so the row it writes is active and verified
 * and the hostname resolves to the municipality on the next request
 * (`findTenantByHostname` in `src/modules/tenants/resolution.ts` is the reader
 * of exactly these columns). `is_verified` is carried rather than earned —
 * nothing in this phase verifies anything, and Phase 11 owns custom-domain
 * verification and DNS.
 */

/**
 * What the operation is asked for: a hostname, and the municipality it is
 * being given to. Named rather than assembled at the call site, so the next
 * domain operation takes the same shape instead of a second intersection.
 */
export type PlatformSubdomainAssignment = AssignPlatformSubdomainInput & {
  municipalityId: string;
};

/** §37's event name for the write below. */
export const MUNICIPALITY_DOMAIN_ASSIGNED = "municipality_domain.assigned";

/**
 * §46's entity type, named after the table in the PRD's vocabulary.
 *
 * Exported, and named like the other ten, because the trail's presentation map
 * has to be checkable against the set of types the modules actually write
 * (`tests/unit/audit-presentation-coverage.test.ts`, #104). A private constant
 * was the one type that test could not see, and an entity type nobody labelled
 * is one a reader is shown as a column name.
 */
export const MUNICIPALITY_DOMAIN_ENTITY_TYPE = "municipality_domain";

/**
 * The audit context for a platform administrator's write to one tenant's rows.
 *
 * `municipalityId` is the municipality the hostname was given to, unlike
 * `createMunicipality`'s null (#29): this event happened *to* an existing
 * tenant, and a domain is tenant-owned, so the row belongs in that
 * municipality's trail rather than beside the events that belong to no tenant.
 * `actorRole` is §21.1's one platform role, which is the role the actor held
 * at the time (§46) — `platformRoute` refused everyone else before this ran.
 */
function domainAuditContext(
  context: PlatformContext,
  municipalityId: string,
): AuditRequestContext {
  return {
    municipalityId,
    actorId: context.actorId,
    actorRole: SUPER_ADMIN_ROLE,
    correlationId: context.correlationId,
    ipAddress: context.ipAddress,
    userAgent: context.userAgent,
  };
}

/**
 * Assigns a platform subdomain to a municipality, and audits it.
 *
 * The order is what makes the refusals honest. The hostname is classified and
 * normalized first, so an unusable one never reaches the database; the
 * municipality is then re-read rather than trusted, because an id in a route
 * path is untrusted input (CODING_STANDARDS 1.1, 2.1); and the insert and its
 * audit row share one transaction, so a hostname that serves a municipality
 * without a record of who gave it to them is not a state this can reach (§84,
 * CODING_STANDARDS 4.2).
 *
 * `config` is a parameter rather than a read of `serverEnv()` here, for the
 * reason `resolveTenant` takes one (ADR-0002): the deployment's root domain is
 * what decides the answer, and a test drives it without an environment.
 */
export async function assignPlatformSubdomain(
  context: PlatformContext,
  db: SchemaDatabase,
  input: PlatformSubdomainAssignment,
  config: HostnameConfig,
): Promise<DomainRecord> {
  const verdict = resolvePlatformSubdomain(input.hostname, config);

  if (verdict.kind === "REJECTED") {
    // `VALIDATION_FAILED`, because the hostname is the request's own content
    // and nothing about another tenant is involved. Which rule it broke goes
    // to the log (§85, CODING_STANDARDS 7.1).
    throw new AppError("VALIDATION_FAILED", {
      detail: `The hostname is not an assignable platform subdomain: ${verdict.reason}`,
      logFields: { refusalReason: verdict.reason, municipalityId: input.municipalityId },
    });
  }

  const municipality = await findMunicipality(context, db, input.municipalityId);

  if (municipality === null) {
    throw new AppError("NOT_FOUND", {
      detail: "No municipality with that id exists",
      logFields: { municipalityId: input.municipalityId },
    });
  }

  if (municipality.status !== "ACTIVE") {
    // The operation's promise is that the hostname serves the municipality
    // from now on, and only an `ACTIVE` one can be served: a `PROVISIONING`
    // row resolves to no tenant by design (ADR-0005), so assigning to it
    // would report a hostname that answers nothing, and an `ARCHIVED` tenant
    // is not one to be given a new address. A conflict rather than a
    // validation failure, because what is wrong is the municipality's state
    // and not the hostname the caller typed — and the register's retry is
    // what makes a `PROVISIONING` row assignable (#29).
    throw new AppError("CONFLICT", {
      detail: "Only an ACTIVE municipality can be given a hostname",
      logFields: { municipalityId: municipality.id, status: municipality.status },
    });
  }

  return db.transaction(async (tx) => {
    // The municipality's first hostname is its canonical one; a second is not,
    // because §12 allows exactly one primary and moving it is a separate
    // decision from adding a hostname.
    const isPrimary = !(await hasPrimaryDomain(context, tx, municipality.id));

    const domain = await insertMunicipalityDomain(context, tx, {
      municipalityId: municipality.id,
      hostname: verdict.hostname,
      domainType: "PLATFORM_SUBDOMAIN",
      isPrimary,
      isVerified: true,
    });

    await writeAuditLog(domainAuditContext(context, municipality.id), tx, {
      entityType: MUNICIPALITY_DOMAIN_ENTITY_TYPE,
      entityId: domain.id,
      action: MUNICIPALITY_DOMAIN_ASSIGNED,
      // The normalized hostname, which is what was stored, rather than what
      // the caller typed: an audit trail that quoted the input would not say
      // which hostname now serves the municipality.
      diff: buildAuditDiff(null, {
        municipalityId: domain.municipalityId,
        hostname: domain.hostname,
        domainType: domain.domainType,
        isPrimary: domain.isPrimary,
        isVerified: domain.isVerified,
        isActive: domain.isActive,
      }),
    });

    return domain;
  });
}
