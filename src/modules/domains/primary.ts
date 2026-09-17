import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";

import { MUNICIPALITY_DOMAIN_ENTITY_TYPE } from "./assignment";
import { domainAuditContext } from "./audit-context";
import {
  findTenantDomain,
  promoteTenantPrimaryDomain,
  type TenantDomainRecord,
} from "./tenant-repository";

/**
 * Nominating the one address a municipality calls theirs (PRD §12; ticket
 * #141, stories 6–8).
 *
 * **This is the ticket's first decision: primary stops being an inert flag.**
 * Until now nothing read `is_primary` at request time — `tenantOrigin` composed
 * a tenant's outward URL from whatever hostname the request arrived on — so
 * promoting a domain changed a column and nothing else. From here the primary
 * is the hostname §56.1's invitation names, which is the one thing MICS sends
 * that carries a whole URL. `src/lib/tenant/origin.ts` is where that is
 * composed, and its docblock is where the rule is argued.
 *
 * **Promotion does not make anything start or stop resolving.**
 * `findTenantByHostname` reads `is_active AND is_verified` and has never read
 * `is_primary`, and this ticket does not change that. So story 8 holds by
 * construction: promoting a custom domain demotes the municipality's platform
 * subdomain, and the subdomain keeps answering exactly as it did, with nothing
 * redirecting away from it and every existing bookmark still working. It is
 * proven by a test rather than by this paragraph —
 * `tests/integration/domain-primary.test.ts` resolves the demoted hostname
 * after the promotion and asserts the response is the tenant's rather than a
 * redirect.
 *
 * Only a **verified and active** domain may be nominated (criterion 4), and the
 * refusal is a property of the `UPDATE`'s predicate rather than a check written
 * here: see `promoteTenantPrimaryDomain`. An unverified claim is a hostname
 * somebody typed, and making it the address links are built from would point
 * every invitation at a name that resolves to nobody.
 */

/**
 * §37's event name for a municipality naming its canonical address.
 *
 * One action and not two. A promotion demotes an incumbent in the same
 * transaction, and the temptation is a matching `municipality_domain.demoted`
 * on the row that lost the flag — but a reader of the trail is asking "which
 * address is theirs, and since when", and two entries for one decision would
 * make them reconstruct it from a pair. The entry's diff carries `isPrimary`
 * moving on the nominee, and the previous primary's own history already has the
 * entry that gave it the flag; §46's timeline puts them in order.
 */
export const MUNICIPALITY_DOMAIN_MADE_PRIMARY = "municipality_domain.made_primary";

/**
 * The columns an entry in the trail is built from, before and after.
 *
 * **The hostname is deliberately not among them**, and criterion 12 is still
 * met: `buildAuditDiff` drops a field that did not change, so carrying it here
 * would put it on the entry for a promotion and lose it on a re-promotion that
 * moved nothing. What names the hostname is `entity_id` — `subjects.ts` already
 * resolves a `municipality_domain` entry's id to `municipality_domains.hostname`
 * under the tenant predicate, for every entry this phase writes. That is also
 * the second thing criterion 10 buys: a removal that deleted the row would
 * leave its own audit entry, and every earlier one, unable to say which address
 * it was about.
 */
function auditableState(domain: TenantDomainRecord) {
  return {
    isPrimary: domain.isPrimary,
    // The two columns tenant resolution reads, carried so a reader can see that
    // they did *not* move: a promotion changes which address is canonical and
    // changes nothing about what resolves (story 8).
    isVerified: domain.isVerified,
    isActive: domain.isActive,
  };
}

/**
 * Makes one of this municipality's custom domains its primary, demoting
 * whichever held it (criteria 2, 3 and 4).
 *
 * The shape `assignPlatformSubdomain` established, a ticket at a time: read the
 * row, then one transaction holding the write and its audit entry (§84,
 * CODING_STANDARDS 4.2). There is no third party to call and nothing to look
 * up, so unlike an activation the whole operation fits inside the transaction —
 * which is what criterion 2 asks for. A failure at any point rolls the demotion
 * back with the promotion, and the previous primary is left in place.
 *
 * **The read outside the transaction is for the audit entry's before side and
 * decides nothing.** Criterion 4's condition is settled inside, by
 * `promoteTenantPrimaryDomain`'s locked read, because between this read and
 * that one a concurrent removal or a failed activation can have taken the
 * domain dark. `null` comes back for all of it — an id that exists nowhere, one
 * belonging to another municipality, and one that is no longer verified and
 * active — and the route answers the same neutral refusal to every one of them
 * (`missingDomain`, §15, CODING_STANDARDS 7.2).
 *
 * **A platform subdomain may be nominated, unlike every other operation in this
 * module.** `findTenantDomain` rather than `findTenantCustomDomain`, and its
 * docblock argues it: removal leaves a municipality with no primary, and if the
 * one hostname they are certain to still have could not be nominated that state
 * would be permanent. Nothing here is a lifecycle write — only `is_primary`
 * moves, and tenant resolution has never read it — so the hazard that filter
 * exists to prevent is not in this path.
 *
 * Re-promoting the domain that is already primary is not refused. It is a
 * no-op that writes the row and an entry whose diff is empty, which is the
 * honest record of what happened: an administrator pressed the control and the
 * canonical address is what they asked for. The alternative — a conflict — would
 * be telling somebody they cannot have the state the system is already in.
 */
export async function promoteDomainToPrimary(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  id: string,
): Promise<TenantDomainRecord | null> {
  const previous = await findTenantDomain(context, db, id);

  if (previous === null) {
    return null;
  }

  return db.transaction(async (tx) => {
    const promoted = await promoteTenantPrimaryDomain(context, tx, id);

    if (promoted === null) {
      // Unverified, not serving, or removed — settled by the locked read before
      // anything was demoted, so returning here commits nothing. That ordering
      // is load-bearing: a refusal that had already issued the demotion would
      // leave the municipality with no primary at all, which is criterion 2
      // failing in the one direction nobody would think to look.
      return null;
    }

    await writeAuditLog(domainAuditContext(context), tx, {
      entityType: MUNICIPALITY_DOMAIN_ENTITY_TYPE,
      entityId: promoted.id,
      action: MUNICIPALITY_DOMAIN_MADE_PRIMARY,
      // The actor comes from `domainAuditContext` and the hostname from
      // `entity_id`'s subject resolution; see `auditableState` above for why
      // the hostname is not in the diff.
      diff: buildAuditDiff(auditableState(previous), auditableState(promoted)),
    });

    return promoted;
  });
}
