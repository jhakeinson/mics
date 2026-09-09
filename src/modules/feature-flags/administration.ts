import type { SchemaDatabase } from "@/db/client";
import type { PlatformContext } from "@/lib/api/platform-route";
import { AppError } from "@/lib/errors/app-error";
import type { FeatureFlagKey } from "@/lib/feature-flags/registry";
import { ROLE_TARGETING_KEY } from "@/lib/feature-flags/targeting";
import {
  buildAuditDiff,
  platformAuditContext,
  writeAuditLog,
  type AuditRecord,
  type AuditRequestContext,
} from "@/modules/audit";
import { findMunicipality, listMunicipalities } from "@/modules/municipalities";

import type { FeatureFlagPatch, WriteFeatureFlagInput } from "./contract";
import {
  insertFeatureFlagRow,
  listFeatureFlagRows,
  listFeatureFlagRowsForKey,
  lockFeatureFlagRow,
  updateFeatureFlagRow,
  type FeatureFlagRow,
  type FeatureFlagRowKey,
  type FeatureFlagValues,
  type FeatureFlagWriteContext,
} from "./repository";
import {
  featureFlagRollout,
  featureFlagSummaries,
  type FeatureFlagRollout,
  type FeatureFlagSummary,
  type RolloutMunicipality,
} from "./rollout";
import { featureFlagRowCache } from "./source";

/**
 * §36's administration: what a super administrator does to the configuration
 * itself, as opposed to what every other caller does with the answer.
 *
 * This is the one part of the feature-flag module that is not behind
 * OpenFeature, and deliberately so. CODING_STANDARDS 5.1 is about *reading* a
 * flag — a capability check goes through the client so the storage stays
 * replaceable (§24) — and there is no evaluation abstraction that could stand
 * in for changing a row. Every function a route reaches here takes a
 * `PlatformContext`, so a caller that has not passed `platformRoute`'s §21.4
 * check cannot construct the argument (§21.1, ADR-0002).
 *
 * `commitFeatureFlagWrite` is the exception, and it is not a way round that
 * check: it is this file's own write, shared with `./delegation.ts` so §36's
 * delegated half moves a row exactly the way the platform's does. It is not on
 * the module's public surface — nothing outside `src/modules/feature-flags`
 * can import it — and its caller has to have decided already which row it may
 * touch and what §46 should record about the actor.
 *
 * Every write is one transaction holding the mutation and its audit row (§37,
 * §84, CODING_STANDARDS 4.2, 5.3), and the cache is dropped once it commits.
 */

/**
 * §37's event names.
 *
 * The identifiers are §37's own; the values follow the `entity.action` spelling
 * the trail already uses for `municipality.created` and that
 * `src/modules/audit/writer.ts` documents, so `audit_logs.action` stays one
 * greppable shape rather than two conventions side by side (§46).
 *
 * Which one a write records is a property of what changed, not of which route
 * was called: an administrator turning a capability off wants to find
 * `feature_flag.disabled` in the trail whether they did it on the global row
 * or on one tenant's.
 */
export const FEATURE_FLAG_CREATED = "feature_flag.created";
export const FEATURE_FLAG_UPDATED = "feature_flag.updated";
export const FEATURE_FLAG_ENABLED = "feature_flag.enabled";
export const FEATURE_FLAG_DISABLED = "feature_flag.disabled";

/**
 * The four, as a type. `audit_logs.action` is `text` because §37's names grow
 * with every phase, but the four this module may write are closed — so a
 * caller reading the write's answer can switch on them, and a fifth spelling
 * cannot appear by typo.
 */
export type FeatureFlagAuditAction =
  | typeof FEATURE_FLAG_CREATED
  | typeof FEATURE_FLAG_UPDATED
  | typeof FEATURE_FLAG_ENABLED
  | typeof FEATURE_FLAG_DISABLED;

/** §46's entity type, in the PRD's own vocabulary (CODING_STANDARDS 9.3). */
export const FEATURE_FLAG_ENTITY_TYPE = "feature_flag";

/** Which layer of §29 a write is aimed at, and at which tenant when it is one. */
export type FeatureFlagTarget = {
  readonly key: FeatureFlagKey;
  /** Null writes the platform-wide default; an id writes that tenant's override (§29). */
  readonly municipalityId: string | null;
};

export type FeatureFlagWrite = {
  readonly row: FeatureFlagRow;
  /** The §37 event this write appended. */
  readonly action: FeatureFlagAuditAction;
};

/**
 * Applies one administrator's change to one row of §28's table, and records
 * it.
 *
 * The three writes §36 asks for are one function because they are one row: a
 * global default, a municipality override and a per-environment value differ
 * only in which of §28's three identifying columns they name, and the route
 * that matched has already said which. Splitting them would be three
 * transactions, three audit call sites and three chances for one of them to
 * forget the audit row.
 */
export async function writeFeatureFlag(
  context: PlatformContext,
  db: SchemaDatabase,
  target: FeatureFlagTarget,
  input: WriteFeatureFlagInput,
): Promise<FeatureFlagWrite> {
  const rowKey: FeatureFlagRowKey = {
    key: target.key,
    municipalityId: target.municipalityId,
    environment: input.environment,
  };

  const { municipalityId } = target;

  return commitFeatureFlagWrite(context, db, rowKey, input, {
    // The tenant an override belongs to, so §37's "Municipality: San Roque"
    // is on the row and a trail read per tenant finds it. Null for a global
    // default, which belongs to no tenant.
    audit: platformAuditContext(context, municipalityId),
    beforeWrite:
      municipalityId === null
        ? undefined
        : (tx) => requireMunicipality(context, tx, municipalityId),
  });
}

/**
 * The write itself: one transaction holding the row change and the §37 event
 * that describes it, and the dropped cache once it commits.
 *
 * Separate from `writeFeatureFlag` above so §36's two halves cannot drift
 * apart. A municipal administrator adopting a capability for their own tenant
 * (#52) moves the same row a super administrator does, under the same lock,
 * and appends the same event — the only differences are which row they are
 * allowed to name and what §46 records about them, and both of those are the
 * caller's to settle before calling. A second transaction written beside this
 * one would be the one that eventually forgot the audit row.
 *
 * `rowKey` and not a target: it is the caller that knows whether the
 * municipality in it came from a platform route's path parameter or from the
 * hostname-resolved tenant, and nothing here could tell the two apart
 * (CODING_STANDARDS 1.1).
 *
 * The row is taken under its write lock before anything is computed, so the
 * `previous` value the audit row claims is the one the change was applied to
 * even when two administrators toggle the same flag at once (§46).
 */
export async function commitFeatureFlagWrite(
  context: FeatureFlagWriteContext,
  db: SchemaDatabase,
  rowKey: FeatureFlagRowKey,
  patch: FeatureFlagPatch,
  options: {
    /** What §46 records about the actor behind this change. */
    readonly audit: AuditRequestContext;
    /**
     * A check that must pass inside the transaction, before the row is taken.
     * The platform's override write uses it to refuse a municipality that is
     * not there; a delegated write has no such check to make, because its
     * municipality is the one the hostname resolved.
     */
    readonly beforeWrite?: (tx: SchemaDatabase) => Promise<void>;
  },
): Promise<FeatureFlagWrite> {
  const write = await db.transaction(async (tx) => {
    await options.beforeWrite?.(tx);

    const locked = await lockFeatureFlagRow(context, tx, rowKey);
    const { row, previous, values } = await applyPatch(context, tx, rowKey, locked, patch);
    const action = eventFor(previous, row);

    await writeAuditLog(options.audit, tx, {
      entityType: FEATURE_FLAG_ENTITY_TYPE,
      entityId: row.id,
      action,
      // Diffed over the three dimensions the administrator writes rather
      // than over §28's two columns. `config` and `roles` share one column
      // (ADR-0009), so a column diff would report a rollout's role list
      // changing as `changedFields: ["config"]` and hide the dimension the
      // boundary deliberately separates — and §46's trail is meant to name
      // what was changed. The row's other columns are absent for the same
      // reason: `updated_at` and the three identifying columns are not
      // anyone's edit.
      diff: buildAuditDiff(
        previous === null ? null : auditableValues(previous),
        auditableValues(values),
      ),
    });

    return { row, action };
  });

  // After the commit, never inside it: an invalidation inside a transaction
  // that then rolled back would have thrown away the cache on behalf of a
  // write that never happened, and — worse — a concurrent read could refill it
  // from the uncommitted state's absence and cache the old rows for a fresh
  // TTL.
  featureFlagRowCache.invalidate();

  return write;
}

/**
 * The rollout status of one flag (§36): every municipality, every environment,
 * and which of them have it on.
 *
 * Two reads rather than a join, for the reason the municipalities route gives:
 * a municipality with no row of its own still has an answer — the one it
 * inherits — and an inner join would drop exactly the tenants a rollout has
 * not reached yet.
 */
export async function readFeatureFlagRollout(
  context: PlatformContext,
  db: SchemaDatabase,
  key: FeatureFlagKey,
): Promise<FeatureFlagRollout> {
  const [rows, municipalities] = await Promise.all([
    listFeatureFlagRowsForKey(context, db, key),
    rolloutMunicipalities(context, db),
  ]);

  return featureFlagRollout(key, rows, municipalities);
}

/** Every declared key with its global defaults and its rollout counts (§88). */
export async function readFeatureFlagSummaries(
  context: PlatformContext,
  db: SchemaDatabase,
): Promise<FeatureFlagSummary[]> {
  const [rows, municipalities] = await Promise.all([
    listFeatureFlagRows(context, db),
    rolloutMunicipalities(context, db),
  ]);

  return featureFlagSummaries(rows, municipalities);
}

async function rolloutMunicipalities(
  context: PlatformContext,
  db: SchemaDatabase,
): Promise<RolloutMunicipality[]> {
  const municipalities = await listMunicipalities(context, db);

  return municipalities.map(({ id, name, status }) => ({ id, name, status }));
}

/**
 * Refuses an override for a municipality that is not there.
 *
 * The check is what keeps the table free of overrides for ids that never named
 * anything — rows nothing would ever evaluate and nothing would ever clean up,
 * since §28's cascade only fires for a municipality that existed. A withdrawn
 * one is *not* refused: §47 archives rather than deletes, its rows are still
 * there, and configuration about a tenant nobody is serving costs nothing —
 * the rollout view carries each municipality's `status` so a reader can see
 * which of them that is.
 */
async function requireMunicipality(
  context: PlatformContext,
  db: SchemaDatabase,
  municipalityId: string,
): Promise<void> {
  const municipality = await findMunicipality(context, db, municipalityId);

  if (municipality === null) {
    throw new AppError("NOT_FOUND", {
      detail: "No municipality with that id exists",
      logFields: { municipalityId },
    });
  }
}

/**
 * What the audit row reports: the three dimensions §36 writes, out of §28's
 * two columns.
 *
 * `config` is the feature's own parameters with §27's targeting taken out, and
 * `roles` is that targeting on its own, so the trail says which of the two an
 * administrator moved. Both are `null` when absent, which is the value
 * `buildAuditDiff` needs to record a cleared field rather than an unsupplied
 * one.
 */
function auditableValues(values: { enabled: boolean; config: unknown }): AuditRecord {
  const stored = asConfigObject(values.config);
  const parameters = withoutTargeting(stored);
  const roles = Object.hasOwn(stored, ROLE_TARGETING_KEY)
    ? stored[ROLE_TARGETING_KEY]
    : null;

  return {
    enabled: values.enabled,
    config: Object.keys(parameters).length === 0 ? null : parameters,
    roles: roles ?? null,
  };
}

/**
 * §28's two mutable columns after the patch, over what the row says today.
 *
 * `enabled`, `config` and `roles` are three dimensions of two columns, and each
 * is only touched when the request named it — the partial reading
 * `buildAuditDiff` and Drizzle's `update()` already share. A row that does not
 * exist starts from the safe state, off with no configuration
 * (CODING_STANDARDS 5.2), so creating a row by setting only its targeting
 * cannot bring a capability up.
 *
 * The two halves of `config` are kept apart on the way in as well as at the
 * boundary (ADR-0009): writing a feature's parameters leaves §27's targeting
 * where it was, and rewriting the targeting leaves the parameters alone. A
 * `config` of `null` clears the parameters and not the targeting, which would
 * otherwise be a rollout decision silently undone by an edit to a feature's
 * settings.
 */
function nextValues(previous: FeatureFlagRow | null, input: FeatureFlagPatch): FeatureFlagValues {
  const stored = asConfigObject(previous?.config);
  const parameters =
    input.config !== undefined ? (input.config ?? {}) : withoutTargeting(stored);
  const roles =
    input.roles !== undefined
      ? input.roles
      : Object.hasOwn(stored, ROLE_TARGETING_KEY)
        ? stored[ROLE_TARGETING_KEY]
        : null;

  const config: Record<string, unknown> = { ...parameters };

  if (roles !== null) {
    config[ROLE_TARGETING_KEY] = roles;
  }

  return {
    enabled: input.enabled ?? previous?.enabled ?? false,
    // An empty object would claim a configuration decision nobody made (§28),
    // which is what the column's null already says.
    config: Object.keys(config).length === 0 ? null : config,
  };
}

/**
 * The stored `config` as a bag of keys. A non-object is read as absent, the
 * same sentinel `parseRoleTargeting` returns: the column is JSONB written by
 * an earlier release or by hand, so a scalar or an array there is an expected
 * condition and not an exception (CODING_STANDARDS 2.1).
 */
function asConfigObject(config: unknown): Record<string, unknown> {
  return typeof config === "object" && config !== null && !Array.isArray(config)
    ? (config as Record<string, unknown>)
    : {};
}

function withoutTargeting(config: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(config).filter(([key]) => key !== ROLE_TARGETING_KEY),
  );
}

/**
 * Resolves the patch against whatever the row says and writes it, creating the
 * row if §29 has no opinion recorded for this layer yet.
 *
 * The insert may lose a race — another administrator created the same row
 * between the lock finding nothing and this statement — in which case the lock
 * is taken on the row that won and the patch is resolved again, against the
 * state that actually exists. §28's unique constraint is what serializes the
 * two, so the loser blocks rather than duplicating the layer, and its audit row
 * then names the winner's values as the `previous` it changed rather than the
 * nothing it first found.
 */
async function applyPatch(
  context: FeatureFlagWriteContext,
  tx: SchemaDatabase,
  rowKey: FeatureFlagRowKey,
  locked: FeatureFlagRow | null,
  input: FeatureFlagPatch,
): Promise<{ row: FeatureFlagRow; previous: FeatureFlagRow | null; values: FeatureFlagValues }> {
  const values = nextValues(locked, input);

  if (locked === null) {
    const inserted = await insertFeatureFlagRow(context, tx, rowKey, values);

    if (inserted !== null) {
      return { row: inserted, previous: null, values };
    }

    const winner = await lockFeatureFlagRow(context, tx, rowKey);

    if (winner === null) {
      // The insert conflicted, so a row exists; not finding it under the lock
      // would mean the constraint and the predicate disagree about which row
      // this is, and guessing past that would write to the wrong layer.
      throw concurrentWrite(rowKey);
    }

    return applyPatch(context, tx, rowKey, winner, input);
  }

  const updated = await updateFeatureFlagRow(context, tx, locked.id, values);

  if (updated === null) {
    // The lock is held, so this cannot happen.
    throw concurrentWrite(rowKey);
  }

  return { row: updated, previous: locked, values };
}

function concurrentWrite(rowKey: FeatureFlagRowKey): AppError {
  return new AppError("CONFLICT", {
    detail: "The flag was reconfigured concurrently; try again",
    logFields: { ...rowKey },
  });
}

/**
 * Which of §37's events this write was.
 *
 * A creation is a creation even when it switches the capability on: the row
 * did not exist, and its audit row carries the whole of its new state, so
 * nothing is lost by not also calling it an enablement. Beyond that the event
 * is the transition — on, off, or neither — because that is what an operator
 * greps the trail for when a capability appeared somewhere it should not have.
 */
function eventFor(
  previous: FeatureFlagRow | null,
  row: FeatureFlagRow,
): FeatureFlagAuditAction {
  if (previous === null) {
    return FEATURE_FLAG_CREATED;
  }

  if (previous.enabled === row.enabled) {
    return FEATURE_FLAG_UPDATED;
  }

  return row.enabled ? FEATURE_FLAG_ENABLED : FEATURE_FLAG_DISABLED;
}
