import type { SchemaDatabase } from "@/db/client";

/**
 * What the database was asked, and what it did about it — the two halves of
 * §83's "validated with PostgreSQL query plans" (#80).
 *
 * The statements are read off `pg`'s own entry point rather than built here,
 * which is the whole point: a plan is only evidence if it is the plan for the
 * SQL the application actually sent. `tests/integration/resident-list.test.ts`
 * reads the same seam to assert that paging happens in SQL; this reads it to
 * find out which index served it. Building a representative query by hand
 * instead would measure a query nobody runs and would keep passing after the
 * repository stopped producing it.
 *
 * Under `tests/scale/` rather than in the shared `tests/helpers/`, although
 * `statementsDuring` is general enough for either. The integration suite
 * already wraps `pool.query` inline in the two or three places that need it,
 * and moving this there without collapsing those would put a third spelling of
 * the same thing in the *shared* directory — the worst of both. Collapsing
 * them is a change to #77's and #78's tests, which #80 does not touch. If a
 * fourth caller appears, that is the moment to promote this file and rewrite
 * the inline copies against it.
 */

/** As much of `pg`'s pool as this file reaches for, in the shape
 * `tests/integration/resident-list.test.ts` already uses. */
type PoolLike = {
  query: (...args: unknown[]) => Promise<{ rows: unknown[] }>;
};

function poolOf(db: SchemaDatabase): PoolLike {
  return (db as unknown as { $client: PoolLike }).$client;
}

/** One statement as the driver was given it: the text, and the parameters
 * bound to it — both needed, because a plan for a query whose parameters were
 * inlined as literals is a plan for a different query. */
export type CapturedStatement = {
  readonly text: string;
  readonly values: readonly unknown[];
};

/**
 * Every statement a call sent, in order.
 *
 * Wraps `pool.query` for the duration and passes through to the real driver,
 * so the call under measurement still does what it does. Restored in a
 * `finally`, so a throwing call does not leave the pool wrapped for the rest
 * of the file.
 */
export async function statementsDuring<T>(
  db: SchemaDatabase,
  run: () => Promise<T>,
): Promise<{ result: T; statements: CapturedStatement[] }> {
  const pool = poolOf(db);
  const original = pool.query.bind(pool);
  const statements: CapturedStatement[] = [];

  pool.query = (...args: unknown[]) => {
    const first = args[0];

    if (typeof first === "string") {
      statements.push({ text: first, values: (args[1] as unknown[]) ?? [] });
    } else {
      const config = first as { text?: string; values?: unknown[] };

      statements.push({
        text: String(config.text),
        values: config.values ?? (args[1] as unknown[]) ?? [],
      });
    }

    return original(...args);
  };

  try {
    return { result: await run(), statements };
  } finally {
    pool.query = original;
  }
}

/** One node of a plan, flattened to the three things an assertion here is
 * about: what kind of scan it is, over what, through which index. */
export type PlanNode = {
  readonly nodeType: string;
  readonly relationName: string | null;
  readonly indexName: string | null;
  /**
   * `Index Only Scan`'s own count of the tuples it could *not* answer from the
   * index — `null` on every other node type, which is why it is nullable rather
   * than zero-defaulted (#91).
   *
   * The figure #81's fix is actually about. "Index Only Scan" in the node type
   * is the planner's intent; this is what it cost. An index that holds a
   * filtered column as a *column* rather than in its predicate, and a table
   * whose visibility map is stale, both still print `Index Only Scan` and then
   * visit the heap for every row — the name of the fix without the fix.
   */
  readonly heapFetches: number | null;
  /**
   * How an `Aggregate` node grouped — `Plain`, `Hashed`, `Sorted` — and `null`
   * on every other node type (#124).
   *
   * `EXPLAIN`'s two formats disagree about where this lives, which is the
   * whole reason it is lifted out here: the text format prints
   * `HashAggregate`, a node type that does not exist in the JSON, where the
   * node is an `Aggregate` carrying `Strategy: Hashed`. An assertion written
   * against the printed name would never match the plan the assertions
   * actually walk.
   *
   * It is what tells a distribution that grouped in one pass from one that
   * sorted the rows first: both say `Aggregate`, and only one of them is the
   * single pass §49's charts are claimed to be.
   */
  readonly strategy: string | null;
};

export type QueryPlan = {
  readonly statement: CapturedStatement;
  readonly nodes: readonly PlanNode[];
  /** What PostgreSQL itself measured, in milliseconds — the database's share
   * of the page, with the driver, the network and drizzle excluded. */
  readonly executionMs: number;
  readonly planningMs: number;
  /** Full JSON preserves buffers, row removals and cursor index conditions for review. */
  readonly raw: unknown;
  /** The plan as `EXPLAIN` prints it, kept so a failure can show it rather
   * than asserting against something the reader cannot see. */
  readonly text: string;
};

type RawPlan = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Heap Fetches"?: number;
  Strategy?: string;
  Plans?: RawPlan[];
};

function flatten(plan: RawPlan): PlanNode[] {
  return [
    {
      nodeType: plan["Node Type"],
      relationName: plan["Relation Name"] ?? null,
      indexName: plan["Index Name"] ?? null,
      heapFetches: plan["Heap Fetches"] ?? null,
      strategy: plan.Strategy ?? null,
    },
    ...(plan.Plans ?? []).flatMap(flatten),
  ];
}

/**
 * `EXPLAIN (ANALYZE, BUFFERS)` over a captured statement, with its parameters
 * bound rather than inlined.
 *
 * `ANALYZE`, so the figures are what happened and not what was estimated: an
 * estimate that says "index scan, 20 rows" is exactly what a plan looks like
 * just before it turns out to have read the whole table.
 *
 * Run twice — once for the machine-readable plan the assertions walk, once for
 * the printed one a failure message shows. Two executions rather than one,
 * because `FORMAT JSON` and `FORMAT TEXT` are different requests and a failing
 * assertion is worth a readable plan.
 */
export async function explain(
  db: SchemaDatabase,
  statement: CapturedStatement,
): Promise<QueryPlan> {
  const pool = poolOf(db);
  const analyzed = await pool.query(
    `explain (analyze, buffers, format json) ${statement.text}`,
    statement.values,
  );
  const [{ Plan: plan, ...timings }] = (
    analyzed.rows[0] as {
      "QUERY PLAN": [
        { Plan: RawPlan; "Execution Time": number; "Planning Time": number },
      ];
    }
  )["QUERY PLAN"];
  const printed = await pool.query(
    `explain (analyze, format text) ${statement.text}`,
    statement.values,
  );

  return {
    statement,
    nodes: flatten(plan),
    executionMs: timings["Execution Time"],
    planningMs: timings["Planning Time"],
    raw: plan,
    text: (printed.rows as { "QUERY PLAN": string }[])
      .map((row) => row["QUERY PLAN"])
      .join("\n"),
  };
}

/**
 * A failure worth reading: the claim, then the plan PostgreSQL printed.
 *
 * Every assertion in these suites is about a plan, and a bare "expected
 * [\u2026] to contain \u2026" says nothing about why the planner disagreed. This is
 * what puts `EXPLAIN`'s own text into the message, so a failing run is a
 * diagnosis rather than a prompt to go and re-run it by hand.
 */
export function withPlan(claim: string, plan: QueryPlan): string {
  return `${claim}\n\n${plan.text}`;
}

/** Every index the plan read, by name — what the assertions in
 * `../resident-registry-scale.test.ts` name rather than inferring from the
 * absence of a sequential scan. */
export function indexesUsed(plan: QueryPlan): string[] {
  return plan.nodes
    .map((node) => node.indexName)
    .filter((name): name is string => name !== null);
}

/**
 * How many heap tuples the plan's index-only scans of one relation had to
 * fetch anyway — `null` when it made none, which is not the same as zero (#91).
 *
 * Summed per relation like `scansOf`, and separate from it for the same
 * reason: a plan that joins `barangays` says nothing here about the registry.
 * `null` is the answer worth distinguishing, because a scan that is not
 * index-only reports no figure at all — and an assertion that read that as `0`
 * would pass on exactly the regression it is there to catch.
 */
export function heapFetchesOf(plan: QueryPlan, relation: string): number | null {
  const measured = plan.nodes
    .filter((node) => node.relationName === relation)
    .map((node) => node.heapFetches)
    .filter((fetches): fetches is number => fetches !== null);

  return measured.length === 0
    ? null
    : measured.reduce((total, fetches) => total + fetches, 0);
}

/**
 * How each of the plan's aggregate nodes grouped — `Hashed` for the single
 * pass a `GROUP BY` over a few distinct values gets, `Plain` for an aggregate
 * with no grouping at all (#124).
 *
 * Named as its own function for `heapFetchesOf`'s reason: it is a field the
 * JSON plan carries and the printed one spells differently, so reading it
 * anywhere but here would be reading it twice.
 */
export function aggregateStrategiesOf(plan: QueryPlan): string[] {
  return plan.nodes
    .filter((node) => node.nodeType === "Aggregate")
    .map((node) => node.strategy)
    .filter((strategy): strategy is string => strategy !== null);
}

/** How the plan reached one table — `Index Scan`, `Bitmap Heap Scan`,
 * `Seq Scan`. Named per relation, because the registry's queries join
 * `barangays` and a scan of four barangays says nothing about the registry. */
export function scansOf(plan: QueryPlan, relation: string): string[] {
  return plan.nodes
    .filter((node) => node.relationName === relation)
    .map((node) => node.nodeType);
}
