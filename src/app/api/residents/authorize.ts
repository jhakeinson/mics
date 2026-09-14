// The audit trail's own authorizer, imported rather than copied: §46's
// permission is declared once, beside the two routes that already refuse on it
// (CODING_STANDARDS 1.3, and that file's own argument about drift).
import { requireAuditReader } from "@/app/api/audit-logs/authorize";
import type { RequestContext } from "@/lib/auth/request-context";
import { scopeAllowsBarangay } from "@/lib/auth/scope";
import {
  isBarangayScoped,
  requireBarangayScope,
  requireScope,
  requireTenant,
  type BarangayScopedRequestContext,
  type ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import { hasPermission, requirePermission } from "@/lib/authorization/permissions";
import { requireFeature } from "@/modules/feature-flags";
import { RESIDENT_REGISTRY_FLAG } from "@/modules/residents";
// The narrow file rather than the barrel: `./contact.ts` is one constant and
// imports nothing, so naming the grant here pulls nothing in with it.
import { RESIDENT_CONTACT_PERMISSION } from "@/modules/residents/contact";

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
 * The export's pairing as a question, for the screen that decides whether to
 * offer the control (§63, §54; #128).
 *
 * `requireResidentExporter`'s checks minus the capability, exactly as
 * `mayReadResidents` is `requireResidentReader`'s: the page has already asked
 * the gate for itself and collapses its answer into a 404
 * (`src/app/residents/access.ts`).
 *
 * **Hiding the control is a courtesy; the route is the enforcement.** A reader
 * without the grant who constructs the address by hand is refused by the
 * function above, with nothing written and no row disclosed
 * (CODING_STANDARDS 1.6). The reason to hide it anyway is that an *Export*
 * button which always answers 403 teaches a barangay employee that the registry
 * is broken.
 *
 * Both permissions and the scope, so the offer and the refusal cannot disagree
 * (CODING_STANDARDS 1.3): a control shown to somebody holding
 * `org:report:export` with no scope assigned yet (§56.1) would be a download
 * the route refuses.
 */
export function mayExportResidents(context: RequestContext): boolean {
  return hasPermission(context, "org:report:export") && mayReadResidents(context);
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

/**
 * Whether this caller may see a resident's mobile number (§51's "mobile number
 * where permitted", §73's data minimization; #73).
 *
 * `RESIDENT_CONTACT_PERMISSION` is the grant, and `@/modules/residents/contact`
 * is where the choice of it is argued: §51's search asks the same question of
 * the same grant (#78), so the constant is declared once where both this
 * surface and the repository can reach it.
 *
 * A boolean rather than a refusal, because the caller has a second answer: the
 * payload simply omits the field. Omits, and does not blank — a `null` would
 * say "this resident has no number", which is a different and false statement
 * (#73).
 *
 * The repository refuses a term that looks like a phone number to a caller
 * this function would refuse the field to, on the same constant: seeing a
 * number and establishing one by typing it and watching a row appear are one
 * disclosure (CODING_STANDARDS 7.2).
 */
export function maySeeMobileNumber(context: RequestContext): boolean {
  return hasPermission(context, RESIDENT_CONTACT_PERMISSION);
}

/**
 * The read's pairing as a question rather than a refusal, for the pages that
 * have a second answer to give.
 *
 * Not the whole of `requireResidentReader`: this answers only *may they read a
 * resident*, and says nothing about whether the capability exists here, which
 * is the gate's question and a different one (§33). Hiding on the strength of
 * it is a UX decision either way — the route handler is the enforcement
 * (CODING_STANDARDS 1.6).
 */
export function mayReadResidents(context: RequestContext): boolean {
  return hasPermission(context, "org:resident:read") && context.scope !== null;
}

/**
 * Whether this caller may open one particular resident — the permission *and*
 * a scope that reaches the barangay that record is filed in (§21.3, §22.1,
 * §42; #93).
 *
 * `mayReadResidents` above answers "may they read residents at all"; this
 * answers "may they read *that* one", and §43's dialog is the surface that
 * needs the second question. Detection is bounded to the municipality because
 * §42 makes the barangay a signal and not a filter, so a barangay clerk's
 * registration can match a resident of another barangay — shown with the same
 * details, because a warning nobody can judge is no warning, and the barangay
 * is on screen because it is what tells them the record is somebody else's to
 * correct. What is not offered is the *link*: that page is not theirs to read,
 * and `/residents/[id]` refuses them independently either way
 * (CODING_STANDARDS 1.6) — an offer that ended in a refusal would only teach a
 * clerk that the registry is broken.
 *
 * `scopeAllowsBarangay` rather than a comparison written here, so the question
 * "does this scope reach that barangay" has one answer in the application
 * (CODING_STANDARDS 1.3, 1.4): an absent scope reaches nothing, a
 * municipality-wide one reaches every barangay of the tenant, and a barangay
 * one reaches its own.
 */
export function mayReadResidentIn(
  context: RequestContext,
  barangayId: string,
): boolean {
  return (
    hasPermission(context, "org:resident:read") &&
    scopeAllowsBarangay(context.scope, barangayId)
  );
}

/**
 * The write's pairing, likewise — including the barangay scope, because a page
 * that checked the permission and forgot the scope would offer a municipal
 * administrator a registration form whose every submission the route refuses
 * (§22.1, CODING_STANDARDS 1.3, 1.4).
 */
export function mayRegisterResidents(context: RequestContext): boolean {
  return (
    hasPermission(context, "org:resident:create") && isBarangayScoped(context)
  );
}

/**
 * The edit's pairing as a question, for the page that decides whether to offer
 * the surface at all (#74).
 *
 * `requireResidentEditor`'s two checks and no third, so a page cannot hide a
 * link to a form the route would have accepted, nor offer one it would refuse
 * (CODING_STANDARDS 1.3, 1.6). It says nothing about whether *this* resident
 * is editable by them: the record's barangay decides that, and the route's own
 * predicate answers it — a page reached for a resident out of scope was
 * already refused the read (§79).
 */
export function mayEditResidents(context: RequestContext): boolean {
  return hasPermission(context, "org:resident:update") && context.scope !== null;
}

/**
 * The archive's pairing as a question, for the record's page (§47; #97).
 *
 * `requireResidentArchiver`'s two checks and no third, so the page cannot
 * offer a control the route would refuse nor hide one it would accept
 * (CODING_STANDARDS 1.3, 1.6). Whether *this* record is archivable — it may
 * already be — is the record's own state and the page reads it off the payload;
 * whether this record is one of theirs is the repository's predicate, and a
 * page reached for a resident out of scope was already refused the read (§79).
 */
export function mayArchiveResidents(context: RequestContext): boolean {
  return hasPermission(context, "org:resident:archive") && context.scope !== null;
}

/**
 * The restore's pairing, on its own key (§47; #97).
 *
 * Separate from `mayArchiveResidents` rather than one "may manage the
 * lifecycle", because §21.3 declares two permissions and the page's whole job
 * here is to offer restore *only to somebody the route would accept*. Reading
 * one flag for both would offer the button to a role granted only the other
 * the day the matrix stops granting them together.
 */
export function mayRestoreResidents(context: RequestContext): boolean {
  return hasPermission(context, "org:resident:restore") && context.scope !== null;
}
