// §46's own pairing, from the trail's authorizer rather than a copy of the
// permission: the section this decides is a history the audit route refuses
// independently, and two spellings of the rule would offer a heading whose
// every read comes back 403 (CODING_STANDARDS 1.3, 1.6).
import { mayReadAuditHistory } from "@/app/api/audit-logs/authorize";
import {
  mayArchiveResidents,
  mayEditResidents,
  mayExportResidents,
  mayReadResidents,
  mayRegisterResidents,
  mayRestoreResidents,
  maySeeMobileNumber,
} from "@/app/api/residents/authorize";
import { isTenantRequestContext } from "@/lib/auth/tenant-request-context";
import { resolveRequestContext } from "@/modules/auth";
import { availableFeature } from "@/modules/feature-flags";
import { RESIDENT_REGISTRY_FLAG } from "@/modules/residents";

/**
 * What the registry's surfaces ask of a caller, in the pairing
 * `src/app/api/residents/authorize.ts` applies to the routes behind them
 * (PRD §38, §21.3, §33, §63; #73).
 *
 * A file of its own, shared by `/residents/new`, `/residents/[id]` and
 * `/residents/[id]/edit`, so the pages of one module cannot answer a caller
 * differently. The permissions
 * come from the route's own authorizer rather than from a copy: a page that
 * checked `org:resident:create` and forgot the barangay scope would offer a
 * municipal administrator a form whose every submission the route refuses
 * (§22.1, CODING_STANDARDS 1.3).
 *
 * The UX half, and only that. Every route refuses the same caller
 * independently, on its own checks (§63, CODING_STANDARDS 1.6) — hiding a form
 * is not what stops anybody.
 */

export type ResidentRegistryAccess = {
  /** Whether this caller may read a resident (§21.3's `org:resident:read`). */
  readonly mayRead: boolean;
  /**
   * Whether they may register one — the permission *and* a scope naming a
   * single barangay to file it in (§21.3's `org:resident:create`, §22.1).
   */
  readonly mayRegister: boolean;
  /**
   * Whether they may correct one (§21.3's `org:resident:update`, §22.1; #74).
   *
   * Any scope, not a barangay one — `mayEditResidents` is the pairing and
   * `requireResidentEditor` beside it is why. *Which* residents is the
   * repository's predicate rather than this flag's question.
   */
  readonly mayEdit: boolean;
  /**
   * Whether they may take a record out of circulation (§21.3's
   * `org:resident:archive`, §47; #97).
   *
   * `requireResidentArchiver`'s pairing, so the record's page cannot offer an
   * archive form whose every submission the route refuses — nor withhold one
   * it would accept (CODING_STANDARDS 1.3, 1.6). A barangay employee holds
   * neither this nor `mayRestore`; the matrix is where that is decided.
   */
  readonly mayArchive: boolean;
  /**
   * Whether they may put an archived record back (§21.3's
   * `org:resident:restore`, §47; #97).
   *
   * Its own field and not `mayArchive` read twice, because §21.3 declares two
   * permissions: the page's requirement is to offer restore *only to somebody
   * the route would accept*, and one flag for both would offer it to a role
   * granted only the other the day the matrix stops granting them together.
   */
  readonly mayRestore: boolean;
  /**
   * Whether §54's export is a control on this screen for them (§21.3's
   * `org:report:export`, §22.1; #128).
   *
   * `mayExportResidents`'s pairing, so the registry cannot offer a download the
   * route refuses nor withhold one it would serve
   * (CODING_STANDARDS 1.3, 1.6). It is what makes a **barangay employee** meet
   * no export control at all: §21.3 grants them `org:report:read` and not
   * `org:report:export`, so they read the registry and are offered no way to
   * take it out of the platform. Absent rather than disabled, and
   * `requireResidentExporter` refuses them independently either way (§63).
   */
  readonly mayExport: boolean;
  /**
   * Whether a term that looks like a mobile number reaches the column for
   * them (§51's "mobile number where permitted"; #78).
   *
   * The same grant `mayEdit` reads and a different question, so it is its own
   * field: what it decides here is a *word in a placeholder* — whether the
   * search box offers a mobile number as something to type — and the two
   * would have to be untangled the day §21.3 grows a permission of its own for
   * contact details. The repository refuses the term independently either way
   * (CODING_STANDARDS 1.6).
   */
  readonly maySearchMobileNumber: boolean;
  /**
   * Whether their scope is the whole municipality, and therefore whether §52's
   * barangay filter is a control that means anything to them (§22.1, §52,
   * §61; #79).
   *
   * Not a permission and not paired with one, which is why it sits apart from
   * the four above: it is the *scope* half of authorization on its own
   * (CODING_STANDARDS 1.3), and what it decides is whether a selector is
   * rendered. A barangay actor reaches every row they can reach already, so
   * the control would hold one legal value and change nothing.
   *
   * The enforcement is the repository's either way: it drops a barangay filter
   * for a barangay actor, and could only ever have narrowed within their scope
   * had it applied one (CODING_STANDARDS 1.6).
   */
  readonly municipalityWide: boolean;
  /**
   * Whether §46's change history is a section on a resident's page for them
   * (§21.3's `org:audit:read`, §22.1; #105).
   *
   * **Both grants, because the section is both things.** `mayReadResidents` is
   * the record, `mayReadAuditHistory` is the trail, and
   * `requireResidentHistoryReader` requires exactly the same pair of the route
   * behind it — so the page cannot offer a history the endpoint refuses, nor
   * withhold one it would answer.
   *
   * It is what makes a **barangay employee** meet no history at all rather
   * than an empty one: §21.3 gives them `org:resident:read` and not
   * `org:audit:read`, so they read the record and are offered nothing about
   * who changed it. Absent rather than disabled, and the endpoint refuses them
   * independently either way (§63, CODING_STANDARDS 1.6).
   */
  readonly mayReadHistory: boolean;
};

/**
 * The caller's standing in the registry, or `null` when this municipality has
 * no registry at all.
 *
 * **The capability is asked before the permissions, which is the opposite of
 * the route handler's order, and both are deliberate** (ADR-0013). A handler
 * must never let a flag stand in for a permission, so it authorizes first and
 * its 403 is what proves the flag granted nothing. A page is answering a
 * different question — is there a surface here at all — and the flag is what
 * decides that. A municipality without `resident_registry` has no registration
 * page and no resident page for anybody, whatever permissions they hold, which
 * is what "absent rather than disabled" means; who may use one is the next
 * question down.
 *
 * Every other refusal collapses into the same `null`. A resolution that
 * refused, and a hostname that names no municipality, are a signed-in visitor
 * on the platform's own hostname or on a hostname belonging to nobody, and
 * neither may learn anything about a municipality from which page they were
 * served (§15, CODING_STANDARDS 7.2).
 */
export async function residentRegistryAccess(): Promise<ResidentRegistryAccess | null> {
  const resolution = await resolveRequestContext();

  if (
    resolution.kind !== "RESOLVED" ||
    !isTenantRequestContext(resolution.context)
  ) {
    return null;
  }

  const { context } = resolution;

  if ((await availableFeature(context, RESIDENT_REGISTRY_FLAG)) === null) {
    return null;
  }

  return {
    mayRead: mayReadResidents(context),
    mayRegister: mayRegisterResidents(context),
    mayEdit: mayEditResidents(context),
    mayArchive: mayArchiveResidents(context),
    mayRestore: mayRestoreResidents(context),
    mayExport: mayExportResidents(context),
    maySearchMobileNumber: maySeeMobileNumber(context),
    municipalityWide: context.scope?.kind === "MUNICIPALITY",
    mayReadHistory: mayReadResidents(context) && mayReadAuditHistory(context),
  };
}
