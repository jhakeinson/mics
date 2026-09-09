/**
 * The changed-keys diff an audit row stores (PRD §46). An audit row is a diff,
 * not a snapshot: an unchanged key is absent from all three fields, so the
 * trail stays readable and does not re-store a resident's whole record on every
 * edit.
 *
 * Pure by design (CODING_STANDARDS 8.1) — it takes two plain records and
 * touches nothing else, so the mutation modules can compute a diff before they
 * open the transaction that writes it.
 */

/** A row as it is read from or written to the database: a flat bag of columns. */
export type AuditRecord = Record<string, unknown>;

export type AuditDiff = {
  previousValues: AuditRecord;
  newValues: AuditRecord;
  /** The changed keys, in the order the after record states them. */
  changedFields: string[];
};

/**
 * Builds the diff between a record's before and after state, or `null` when
 * nothing changed — the caller then has an audit event with no field change to
 * report, which §46 does not ask it to store.
 *
 * `previous` is `null` for a create. A key the before record lacks — or holds
 * as `undefined` — records a `null` previous value rather than an absent one,
 * because `previous_values` is `jsonb` and `undefined` does not survive the
 * trip: `changed_fields` would then name a key neither value column has.
 *
 * A key absent from `after`, or present with the value `undefined`, is read as
 * *not supplied* rather than as a change to nothing. That is Drizzle's own
 * reading of a partial update object, and it lets a module hand the same patch
 * to `db.update()` and to this function. Clearing a column is `null`.
 */
export function buildAuditDiff(
  previous: AuditRecord | null | undefined,
  after: AuditRecord,
): AuditDiff | null {
  const before = previous ?? {};

  const previousValues: AuditRecord = {};
  const newValues: AuditRecord = {};
  const changedFields: string[] = [];

  for (const [key, next] of Object.entries(after)) {
    if (next === undefined) continue;

    // `?? null` rather than an `in` test: a key the before record holds as
    // `undefined` must still land in `previous_values` as null, or
    // `changed_fields` would name a key that jsonb serialization dropped.
    const current = before[key] ?? null;

    if (valuesEqual(current, next)) continue;

    previousValues[key] = clone(current);
    newValues[key] = clone(next);
    changedFields.push(key);
  }

  return changedFields.length > 0 ? { previousValues, newValues, changedFields } : null;
}

/**
 * By value, not by identity. A row re-read from the database brings fresh
 * `Date` objects and fresh `jsonb` arrays and objects; comparing those with
 * `===` would report every column of every update as changed.
 */
function valuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;

  // `null` is a value here, not an absence, so it must not fall through to the
  // `typeof x === "object"` branches below and be walked.
  if (a === null || b === null || a === undefined || b === undefined) return false;

  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }

  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => valuesEqual(item, b[index]))
    );
  }

  if (typeof a === "object" && typeof b === "object") {
    const keys = Object.keys(a as AuditRecord);

    return (
      keys.length === Object.keys(b as AuditRecord).length &&
      keys.every(
        (key) =>
          key in (b as AuditRecord) &&
          valuesEqual((a as AuditRecord)[key], (b as AuditRecord)[key]),
      )
    );
  }

  return false;
}

/**
 * The diff outlives the records it was built from — it is written later, inside
 * the mutation's transaction — so a nested value is copied rather than aliased.
 * A caller mutating its own object afterwards must not rewrite history.
 */
function clone(value: unknown): unknown {
  return typeof value === "object" && value !== null ? structuredClone(value) : value;
}
