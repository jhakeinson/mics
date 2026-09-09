import type { SchemaDatabase } from "@/db/client";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { serverEnv } from "@/lib/env";
import { AppError } from "@/lib/errors/app-error";
import {
  delegableFeatureFlagKeys,
  isDelegableFeatureFlag,
  type FeatureFlagKey,
} from "@/lib/feature-flags/registry";

import { commitFeatureFlagWrite, type FeatureFlagWrite } from "./administration";
import type { DelegatedFeatureFlagInput } from "./contract";
import { listApplicableFeatureFlags, type FeatureFlagRowKey } from "./repository";
import { layerFeatureFlag, selectFeatureFlagLayers } from "./resolution";

/**
 * §36's other half: what a *municipal* administrator does to the configuration
 * of their own municipality (#52).
 *
 * "Municipal Admin may optionally be allowed to control selected
 * municipality-level features", and "not all flags should be exposed to
 * municipal administrators" — so this file is the same operation
 * `./administration.ts` performs, with two things taken away. The tenant is
 * the hostname-resolved one and never a parameter (CODING_STANDARDS 1.1), and
 * the flags are the ones the registry marks delegable and no others.
 *
 * Which flags those are is read from the flag definition on every call, never
 * from a list here and never from a role check at a route: making a capability
 * delegable is an edit to `@/lib/feature-flags/registry` and to nothing else,
 * and both the read and the write below derive from the same predicate, so a
 * flag cannot become visible without becoming writable or the reverse.
 *
 * A platform-controlled flag is *absent* from the read rather than shown as
 * refused, and a caller that names one anyway is refused exactly as a caller
 * naming a key nobody declared is — same code, same message, same log
 * shape — so the response says nothing about what the platform is working on
 * (CODING_STANDARDS 7.2).
 *
 * The write goes through `commitFeatureFlagWrite`, the transaction the
 * platform's own writes use, so the municipality's row moves under the same
 * lock and appends the same §37 event (§84, CODING_STANDARDS 4.2, 5.3).
 */

/** One delegable flag, as the tenant's own administrator sees it. */
export type DelegatedFeatureFlag = {
  readonly key: FeatureFlagKey;
  /**
   * The answer for this municipality: §29's layering down to the tenant's own
   * row, with §27's targeting reported nowhere and applied nowhere.
   *
   * The same reading §36's rollout status takes, and for the same reason: this
   * is what the municipality has adopted, not what one actor may see. The
   * administrator reading it is asking about their municipality, and their own
   * role must not colour the answer — `/api/feature-flags` is where an actor
   * asks what *they* may use (§31, §32).
   */
  readonly enabled: boolean;
  /**
   * Whether the municipality carries a row of its own, rather than inheriting
   * the platform-wide default (§29).
   *
   * Worth publishing because it is the difference between "we chose this" and
   * "the platform chose this for us", which is the whole of what a delegated
   * administrator is deciding about.
   */
  readonly overridden: boolean;
  /** When the deciding row last changed, or null when no row decided it. */
  readonly updatedAt: Date | null;
};

/**
 * Every delegable flag, resolved for the caller's own municipality (#52).
 *
 * The rows come from the evaluation-side query, whose predicate is the
 * tenant's own rows plus the global ones it inherits
 * (CODING_STANDARDS 1.1, 1.2) — so a municipality's answer here cannot be
 * assembled out of another municipality's configuration even in principle.
 *
 * It reads the table rather than going through the OpenFeature client, and
 * that is not a breach of CODING_STANDARDS 5.1: this is not the question "is
 * this capability available to me here". It is the configuration screen behind
 * §29's layers, and it has to say which layer the value came from — an
 * evaluation deliberately does not, and could not report `overridden` at all.
 *
 * One environment, the deployment's own (§30): an administrator configures the
 * deployment they are signed in to, and the other three environments are the
 * platform's business.
 */
export async function readDelegatedFeatureFlags(
  context: TenantRequestContext,
  db: SchemaDatabase,
): Promise<DelegatedFeatureFlag[]> {
  const environment = serverEnv().FEATURE_FLAG_ENVIRONMENT;
  const rows = await listApplicableFeatureFlags(context, db, environment);

  return delegableFeatureFlagKeys().map((key) => {
    // The same selection an evaluation makes, so this cannot come to call a
    // row an override that an evaluation would not.
    const { global, override } = selectFeatureFlagLayers(key, rows, context.municipalityId);
    const layered = layerFeatureFlag(key, global, override);
    const deciding = layered.layer === "MUNICIPALITY" ? override : global;

    return {
      key,
      enabled: layered.enabled,
      overridden: override !== undefined,
      updatedAt: deciding?.updatedAt ?? null,
    };
  });
}

/**
 * The flag a delegated request named, or the one refusal both ways of getting
 * it wrong share.
 *
 * `NOT_FOUND` for a platform-controlled flag *and* for a key nobody declared,
 * with nothing in the response to tell them apart: `new_dashboard` exists and
 * `nwe_dashbaord` does not, and a caller who could tell would be reading the
 * platform's roadmap off the error contract (§85, CODING_STANDARDS 7.2). It is
 * the same reasoning §15 applies to another tenant's records — refuse without
 * confirming the target — one level up, and the code is the right one on its
 * own terms too: this surface's resources *are* the delegable flags, and the
 * caller named something that is not one of them.
 *
 * The key that was refused goes to the log, where an operator can see it, and
 * `AppError`'s detail never reaches the caller.
 */
export function requireDelegableFeatureFlag(key: string): FeatureFlagKey {
  if (!isDelegableFeatureFlag(key)) {
    throw new AppError("NOT_FOUND", {
      detail: "The delegated surface configures only the flags the registry marks delegable",
      logFields: { refusalReason: "FLAG_NOT_DELEGABLE", requestedKey: key },
    });
  }

  return key;
}

/**
 * What one delegated write answers with: the row, the §37 event it appended,
 * and the key as a declared one.
 *
 * The key is carried separately because `FeatureFlagRow.key` is the column,
 * which is `text` so an old row stays readable (§28). This write validated the
 * key against §88's registry before it touched anything, so its answer can say
 * so — and the payload a caller parses is typed from it rather than widening
 * back to a string at the boundary.
 */
export type DelegatedFeatureFlagWrite = FeatureFlagWrite & { readonly key: FeatureFlagKey };

/**
 * Adopts — or drops — one delegable capability for the caller's own
 * municipality, and records it (§36, §37, #52).
 *
 * The row key is built here and nowhere else, out of the resolved context's
 * `municipalityId`. That is the whole of what makes this safe to hand a tenant
 * administrator: there is no parameter for a municipality, so the only row
 * this function can reach is the hostname's tenant's
 * (CODING_STANDARDS 1.1) — an id in the body, the query string or an
 * `x-mics-*` header takes no part in it, and a request that carries one is
 * simply served its own municipality's row, the same way branding is (§14,
 * §80).
 *
 * The delegability check is re-made here rather than trusted from the route.
 * The route's parse is what turns a path segment into a key; this is the
 * module's own invariant, so a second surface — a server action, a background
 * adoption — cannot write a platform-controlled flag by forgetting a line.
 *
 * The audit context is the request's own: §46 wants the municipality the
 * change was about, which is the actor's own tenant here, and the role they
 * held at the time, which is the organization role on the context rather than
 * §21.1's platform role. The event is one of the same four
 * `./administration.ts` writes — a capability that appeared somewhere it
 * should not have is greppable as `feature_flag.enabled` whoever turned it on.
 */
export async function writeDelegatedFeatureFlag(
  context: TenantRequestContext,
  db: SchemaDatabase,
  key: string,
  input: DelegatedFeatureFlagInput,
): Promise<DelegatedFeatureFlagWrite> {
  const delegable = requireDelegableFeatureFlag(key);
  const rowKey: FeatureFlagRowKey = {
    key: delegable,
    municipalityId: context.municipalityId,
    environment: serverEnv().FEATURE_FLAG_ENVIRONMENT,
  };

  const write = await commitFeatureFlagWrite(context, db, rowKey, input, { audit: context });

  return { ...write, key: delegable };
}
