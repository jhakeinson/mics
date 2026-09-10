import {
  mayEditResidents,
  mayReadResidents,
  mayRegisterResidents,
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
   * Any scope and not a barangay one, matching the route's own authorizer: an
   * edit is told which record by its id, so a municipality-wide actor has
   * nothing to choose and is not refused the way a registration refuses them.
   * Which residents they may edit is the repository's predicate and not this
   * flag's question.
   */
  readonly mayEdit: boolean;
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
  };
}
