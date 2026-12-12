// The audit trail's own authorizer, imported rather than copied: §46's
// permission is declared once, beside the two routes that already refuse on it
// (CODING_STANDARDS 1.3, and that file's own argument about drift).
import { requireAuditReader } from "@/app/api/audit-logs/authorize";
import type { RequestContext } from "@/lib/auth/request-context";
import {
  requireBarangayScope,
  requireScope,
  requireTenant,
  type BarangayScopedRequestContext,
  type ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import { requirePermission } from "@/lib/authorization/permissions";
import { requireFeature } from "@/modules/feature-flags";
import { RESIDENT_REGISTRY_FLAG } from "@/modules/residents";

/**
 * What the resident handlers require of a caller, in §62's and §33's order, so
 * the read and the writes cannot drift into requiring different things of the
 * same records (PRD §38, §21.3, §33; #73, #74).
 *
 * Four checks, in this order and no other:
 *
 * 1. **A tenant.** The hostname's, and the only municipality any of these
 *    handlers can reach (§14, CODING_STANDARDS 1.1).
 * 2. **A permission** — *may this actor do this at all* (§21.3).
 * 3. **A scope** — *to which rows* (§22.1). CODING_STANDARDS 1.3 requires both,
 *    and they differ between the three surfaces here in a way that is the
 *    whole point of §22: a read and an edit may be municipality-wide, a
 *    registration may not.
 * 4. **The capability**, last (§33, ADR-0013). An actor who does not hold the
 *    permission is refused whether `resident_registry` is on or off, which is
 *    what proves the flag granted nothing — turning it on leaves every refusal
 *    above it exactly as it was (CODING_STANDARDS 1.5).
 *
 * The permission is checked before any id or body is looked at, deliberately:
 * an actor who may not touch residents is refused whatever they named, so the
 * refusal cannot be used to probe which residents exist
 * (CODING_STANDARDS 7.2).
 *
 * All three are async because the gate reads §29's rows. Every path into the
 * registry awaits one of them, which is what keeps the gate on all of them
 * rather than on the one somebody remembered.
 */

/**
 * Reading a resident: §21.3's `org:resident:read`, with whatever scope the
 * actor has.
 *
 * `requireScope` and not `requireBarangayScope`, because a municipality-wide
 * reader is exactly §78's "municipal employee → reads every barangay, mutates
 * none": the scope travels on the returned context and the repository turns it
 * into a predicate, so a barangay actor sees their own barangay's residents
 * and a municipal one sees the tenant's (§61, CODING_STANDARDS 1.2). An absent
 * scope — a barangay role with no barangay assigned yet (§56.1) — reaches no
 * rows and is refused here rather than silently matching everything (1.4).
 */
export async function requireResidentReader(
  context: RequestContext,
): Promise<ScopedRequestContext> {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:resident:read");

  const scoped = requireScope(tenant);

  await requireFeature(tenant, RESIDENT_REGISTRY_FLAG);

  return scoped;
}

/**
 * Registering one: §21.3's `org:resident:create`, and a scope that names a
 * single barangay.
 *
 * The permission alone refuses a municipal employee, who holds none of §21.3's
 * four resident writes — §78's "mutates none" is a property of the matrix in
 * `src/lib/authorization/role-matrix.ts`, and this handler needs no case for
 * it.
 *
 * `requireBarangayScope` is the second half, and it refuses something the
 * permission does not: a municipality-wide actor who *does* hold
 * `org:resident:create` — today, a municipal administrator, who holds every
 * organization permission by definition. That is not an oversight in the
 * matrix and not a rule invented here; it falls out of #73's own contract.
 * The request body has no field for a barangay, so the only honest source for
 * one is the actor's scope, and an actor whose scope is the whole municipality
 * names none. Adding a barangay to the body to let them choose is precisely
 * what §14 and CODING_STANDARDS 1.1 rule out, and picking one for them would
 * be filing a resident somewhere nobody chose. So registration is a barangay's
 * own act, and a municipality-wide role consolidates across barangays instead.
 */
export async function requireResidentRegistrar(
  context: RequestContext,
): Promise<BarangayScopedRequestContext> {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:resident:create");

  const scoped = requireBarangayScope(tenant);

  await requireFeature(tenant, RESIDENT_REGISTRY_FLAG);

  return scoped;
}

/**
 * Editing one: §21.3's `org:resident:update`, and whatever scope the actor
 * has (#74).
 *
 * `requireScope` and not the `requireBarangayScope` the registration takes,
 * and the difference is structural rather than a relaxation of it. A
 * registration has to be *told* which barangay to file into, the body
 * deliberately has no field for one, and so the only honest source is the
 * actor's own scope — which a municipality-wide actor does not have, and is
 * refused for. An edit is told which record by its id, and that record already
 * has a barangay; the scope is therefore a predicate over rows rather than a
 * value to write, and `actorScoped` in the repository turns it into §78's
 * reading directly: a barangay employee reaches their own barangay's residents
 * and no other's, a municipal administrator reaches the tenant's.
 *
 * The permission alone refuses a municipal employee, who holds none of §21.3's
 * four resident writes — §78's "reads every barangay, mutates none" is a
 * property of the matrix in `src/lib/authorization/role-matrix.ts`, and this
 * handler needs no case for it. An absent scope — a barangay role with no
 * barangay assigned yet (§56.1) — reaches no rows and is refused here rather
 * than silently matching everything (CODING_STANDARDS 1.4).
 *
 * Refusing on the permission before the id is parsed matters more here than
 * on the read: an actor who may not edit residents is refused whatever id they
 * named, so the refusal cannot be used to probe which residents exist
 * (CODING_STANDARDS 7.2).
 */
export async function requireResidentEditor(
  context: RequestContext,
): Promise<ScopedRequestContext> {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:resident:update");

  const scoped = requireScope(tenant);

  await requireFeature(tenant, RESIDENT_REGISTRY_FLAG);

  return scoped;
}

/**
 * Archiving one: §21.3's `org:resident:archive`, and whatever scope the actor
 * has (§47; #97).
 *
 * `requireScope` and not `requireBarangayScope`, for the reason the edit gives
 * and one more. An archive is told which record by its id and that record
 * already has a barangay, so the scope is a predicate over rows rather than a
 * value to write. And §47's soft delete is deliberately reachable by a
 * municipality-wide administrator across barangays — `registerResident`'s own
 * audit comment anticipates it, which is why the audit row takes its barangay
 * from the record rather than from the actor.
 *
 * The permission is the refusal a **barangay employee** meets: §21.3 gives
 * them `org:resident:create` and `org:resident:update` and neither of the two
 * lifecycle keys, so archiving is the barangay administrator's and above
 * (`src/lib/authorization/role-matrix.ts`). That is a property of the matrix
 * and this handler needs no case for it. A municipal employee is refused by
 * the same line — §78's "reads every barangay, mutates none".
 *
 * Refusing on the permission before the id is parsed matters here as it does
 * on the edit: an actor who may not archive residents is refused whatever id
 * they named, so the refusal cannot be used to probe which residents exist
 * (CODING_STANDARDS 7.2).
 */
export async function requireResidentArchiver(
  context: RequestContext,
): Promise<ScopedRequestContext> {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:resident:archive");

  const scoped = requireScope(tenant);

  await requireFeature(tenant, RESIDENT_REGISTRY_FLAG);

  return scoped;
}

/**
 * Restoring one: §21.3's **own** `org:resident:restore`, and whatever scope the
 * actor has (§47; #97).
 *
 * A second permission and not the archive's, which is the ticket's point
 * rather than symmetry for its own sake: putting a record back into
 * circulation is a distinct authority from taking it out, and §21.3 declares
 * both so a narrower role than today's could hold one without the other
 * without either handler changing. Today the two are held by the same roles;
 * the matrix is where that is decided and this file does not assume it.
 *
 * Restoring is emphatically not an edit that blanks a column: an actor holding
 * `org:resident:update` and not this key is refused here, and
 * `updateResidentInput` has no field that could reach `deleted_at` anyway.
 */
export async function requireResidentRestorer(
  context: RequestContext,
): Promise<ScopedRequestContext> {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:resident:restore");

  const scoped = requireScope(tenant);

  await requireFeature(tenant, RESIDENT_REGISTRY_FLAG);

  return scoped;
}

/**
 * Taking the registry out of the platform as a file: §21.3's
 * `org:report:export`, the read's own permission, and whatever scope the actor
 * has (§53, §54, §73; #128).
 *
 * ## Why this is a permission of its own and not the read's
 *
 * An export is the one action in the MVP that moves resident data outside
 * everything the platform can enforce afterwards. A page of twenty residents
 * read on a screen is bounded by the screen; a file of ten thousand is bounded
 * by whatever the person who downloaded it does next. §21.3 declares
 * `org:report:export` separately for that reason, and the matrix grants it to
 * the municipal employee and the municipal administrator and to neither
 * barangay role (`src/lib/authorization/role-matrix.ts`). A barangay employee
 * who may read and correct their barangay's records is refused here, and that
 * is the matrix working rather than a rule invented in this file.
 *
 * ## Both permissions, and the second is not belt and braces
 *
 * `requireResidentReader` is required as well, for the reason
 * `requireResidentHistoryReader` requires it: the rows in the file *are*
 * resident data (§73), so an export served to somebody who may not read a
 * resident — or in a municipality whose registry is switched off — would be
 * §21.3's read and §33's gate answered differently by two routes about the same
 * rows. Every role §21.3 grants `org:report:export` today also holds
 * `org:resident:read`, so this refuses nobody the ticket meant to admit; it is
 * written down rather than assumed because the matrix is reconciled
 * configuration (ADR-0014).
 *
 * `org:report:export` is checked **first**, before the read's own three, so the
 * refusal a barangay employee meets names the thing they actually lack.
 *
 * ## A MICS-deactivated actor is already refused, and not by a check here
 *
 * §54 asks for the permission to be checked against the database as well as the
 * session, so somebody deactivated in MICS is refused now rather than at their
 * next token refresh. That is `resolveSession`'s, and it already holds for
 * every route built on `apiRoute`: `readAccountStatus` runs before the hostname
 * resolves and `isActiveMembership` again against the membership serving the
 * request (`src/modules/auth/account-status.ts`, which argues at length that a
 * *parallel* check reading a different source is precisely what
 * CODING_STANDARDS 1.8 forbids). So there is deliberately no second
 * `users.status` read in this file. What this ticket adds for that requirement
 * is the **test** — see `tests/integration/resident-export.test.ts`.
 *
 * ## The capability is `resident_registry`, not `advanced_reports`
 *
 * A decision, and #127 owns the other side of it, so here is the reasoning
 * rather than a silent pick.
 *
 * §53 lists ten reports; this is not one of them. It is §50's list — the same
 * query contract, the same predicate, the same order — written to a file. A
 * municipality without `resident_registry` has no registry page, no
 * `GET /api/residents` and no rows to put in a file; gating the export on
 * anything else would leave a route that exports a list that does not exist.
 * So the capability question this surface answers is the registry's, and
 * `RESIDENT_REGISTRY_FLAG` is the honest answer to it.
 *
 * `advanced_reports` is the wrong gate twice over. It is `defaultEnabled: false`
 * and `delegable: true` (`src/lib/feature-flags/registry.ts`), so gating on it
 * would make §54's export absent by default in every municipality — a
 * capability §50 implies exists wherever the registry does, withheld until
 * somebody switches on a flag whose subject is §53's reporting depth. And it
 * would tie the registry's export to a rollout #127 is using for something
 * else, so turning the reports on would turn the export on with them.
 *
 * The flag is last, after both permissions, which is §33's order and
 * ADR-0013's: an actor without `org:report:export` is refused whether
 * `resident_registry` is on or off, which is what proves the flag granted
 * nothing (CODING_STANDARDS 1.5). `requireResidentReader` awaits it, so this
 * function does not ask a second time — one gate, asked once.
 */
export async function requireResidentExporter(
  context: RequestContext,
): Promise<ScopedRequestContext> {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:report:export");

  return await requireResidentReader(context);
}

/**
 * Reading one resident's change history: §21.3's `org:audit:read` **and** the
 * read's own three checks (§46, §79; #105).
 *
 * **Both permissions, and the second is not belt and braces.** `org:audit:read`
 * is the ticket's requirement and is what makes a barangay *employee* — who
 * holds `org:resident:read` and not it — meet a refusal here rather than an
 * empty section (`src/lib/authorization/role-matrix.ts`). `requireResidentReader`
 * is what makes the history no wider a road to resident data than the record's
 * own page: §46's diff of a resident *is* resident data (§73), so a history
 * served in a municipality whose `resident_registry` is off — or to somebody
 * who may not read the record — would be §33's gate and §21.3's read answered
 * differently by two routes about the same row. Every role §21.3 grants
 * `org:audit:read` today also holds `org:resident:read`, so this refuses
 * nobody the ticket meant to admit; it is written down rather than assumed
 * because the matrix is reconciled configuration (ADR-0014).
 *
 * The order is §33's and §62's, with both permissions before the capability:
 * an actor holding neither is refused whether `resident_registry` is on or
 * off, which is what proves the flag granted nothing (CODING_STANDARDS 1.5,
 * ADR-0013). `requireAuditReader` first, because it is the narrower of the two
 * and the one this route exists for.
 *
 * The scope is checked twice and applied once. Both authorizers demand one and
 * return the same context; the repository turns it into the predicate over
 * entries, and the resident lookup the handler does first turns it into the
 * predicate over the subject (§22.1, §61, CODING_STANDARDS 1.2, 1.3).
 */
export async function requireResidentHistoryReader(
  context: RequestContext,
): Promise<ScopedRequestContext> {
  requireAuditReader(context);

  return await requireResidentReader(context);
}

export {
  mayArchiveResidents,
  mayEditResidents,
  mayExportResidents,
  mayReadResidentIn,
  mayReadResidents,
  mayRegisterResidents,
  mayRestoreResidents,
  maySeeMobileNumber,
} from "./predicates";
