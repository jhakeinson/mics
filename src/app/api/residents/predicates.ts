import type { RequestContext } from "@/lib/auth/request-context";
import { scopeAllowsBarangay } from "@/lib/auth/scope";
import { isBarangayScoped } from "@/lib/auth/tenant-request-context";
import { hasPermission } from "@/lib/authorization/permissions";
// The narrow file rather than the barrel: `./contact.ts` is one constant and
// imports nothing, so naming the grant here pulls nothing in with it.
import { RESIDENT_CONTACT_PERMISSION } from "@/modules/residents/contact";

/**
 * Pure authorization predicates for the resident registry, kept free of
 * feature-flag and database imports so callers like the navigation shell and
 * unit tests can ask the exact same rules as
 * `src/app/api/residents/authorize.ts` without pulling runtime infrastructure
 * in behind them (CODING_STANDARDS 1.3, 8.1).
 */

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
 * The read's pairing as a question rather than a refusal, for the pages and
 * navigation shell that have a second answer to give.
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
 * without the grant who constructs the address by hand is refused by
 * `requireResidentExporter`, with nothing written and no row disclosed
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
