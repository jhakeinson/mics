import { readFileSync } from "node:fs";
import { join } from "node:path";

import { sql } from "drizzle-orm";
import { expect, it } from "vitest";

import { closeClient, testDatabaseName, testDbNamed } from "../helpers/db";
import { MIGRATIONS_FOLDER } from "../helpers/migrate";

/**
 * Ticket #137's third acceptance criterion, proven by *running* the backfill
 * (PRD §12, §87).
 *
 * The suite's own database cannot prove this and neither can the seed.
 * `tests/global-setup.ts` migrates an **empty** database, so `0023`'s `UPDATE`
 * touches nothing, and every row `seed()` writes afterwards already carries a
 * `status` of its own. A test written there is green whatever the `UPDATE`
 * says — including if it were deleted.
 *
 * So this builds the state a real deployment was actually in: every migration
 * up to `0022`, the rows as they existed then — no `status` column at all —
 * and only then `0023`. That is the one arrangement in which the backfill has
 * anything to do.
 *
 * The case the criterion is really about is the **seeded platform subdomain**:
 * verified and active with a NULL `verified_at`, because the platform answers
 * for its own root domain and nothing ever checked it (§8.2, §11). A backfill
 * that read that NULL as "never verified" would have cleared `is_verified` and
 * stopped every existing tenant resolving — the whole reason the criterion says
 * "without writing `is_verified`, `is_active` or `verified_at`".
 *
 * Given its own timeout and its own database for the reason
 * `migrations.test.ts` gives its scratch case: it creates a database, replays
 * the migration history and drops it again, while the unit project runs in
 * parallel on the same machine.
 */

/** The migration this file is about, and the last one applied before it. */
const BACKFILL_MIGRATION = "0023_municipality_domain_status";
const LAST_MIGRATION_BEFORE = "0022_dashboard_aggregate_indexes";

type JournalEntry = { idx: number; tag: string };

/** The committed migrations in order, read from drizzle's own journal. */
function journalTags(): string[] {
  const journal = JSON.parse(
    readFileSync(join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8"),
  ) as { entries: JournalEntry[] };

  return [...journal.entries].sort((a, b) => a.idx - b.idx).map((entry) => entry.tag);
}

/**
 * Applies one migration file, statement by statement.
 *
 * Drizzle's own migrator applies the whole folder and records what it did;
 * this file needs to stop half way, so it replays the SQL directly on the same
 * `--> statement-breakpoint` boundaries the migrator splits on. Nothing is
 * recorded in `drizzle.__drizzle_migrations`, which is correct: the scratch
 * database is dropped at the end and is never migrated again.
 */
async function applyMigration(
  db: ReturnType<typeof testDbNamed>,
  tag: string,
): Promise<void> {
  const file = readFileSync(join(MIGRATIONS_FOLDER, `${tag}.sql`), "utf8");

  for (const statement of file.split("--> statement-breakpoint")) {
    if (statement.trim()) {
      await db.execute(sql.raw(statement));
    }
  }
}

it("backfills the status of rows that predate the column, and rewrites nothing else", async () => {
  const tags = journalTags();
  const backfillAt = tags.indexOf(BACKFILL_MIGRATION);

  // The history has to be the shape this test assumes, or it would silently
  // stop proving anything — a later migration renumbering `0023` would
  // otherwise leave this applying the whole folder and asserting the seed.
  expect(backfillAt).toBeGreaterThan(0);
  expect(tags[backfillAt - 1]).toBe(LAST_MIGRATION_BEFORE);

  const scratchName = `${testDatabaseName()}_backfill`;

  // `create database` cannot run inside a transaction and needs a connection to
  // another database, so it goes through `postgres`. Identifiers cannot be
  // parameterized; the name is derived from this worktree's own database rather
  // than from any input (CODING_STANDARDS 8.3).
  async function onMaintenance(statement: string) {
    const maintenance = testDbNamed("postgres");

    try {
      await maintenance.execute(sql.raw(statement));
    } finally {
      await closeClient(maintenance);
    }
  }

  await onMaintenance(`drop database if exists "${scratchName}"`);
  await onMaintenance(`create database "${scratchName}"`);

  const scratch = testDbNamed(scratchName);

  try {
    for (const tag of tags.slice(0, backfillAt)) {
      await applyMigration(scratch, tag);
    }

    // The column does not exist yet. Asserted rather than assumed, because
    // every assertion below is meaningless if it does.
    const statusColumn = await scratch.execute<{ column_name: string }>(
      sql`select column_name from information_schema.columns
          where table_name = 'municipality_domains' and column_name = 'status'`,
    );

    expect(statusColumn.rows).toEqual([]);

    await scratch.execute(sql`
      insert into municipalities (id, name, province, region, psgc_code, status)
      values (gen_random_uuid(), 'Municipality of San Roque', 'Northern Samar',
              'Region VIII (Eastern Visayas)', '0484822000', 'ACTIVE')
    `);

    // One row per branch of the backfill's CASE, written the way a deployment
    // on `0022` would hold them — the first is the seeded platform subdomain
    // the criterion names, NULL `verified_at` and all.
    await scratch.execute(sql`
      insert into municipality_domains
        (id, municipality_id, hostname, domain_type, is_primary, is_verified, is_active, verified_at)
      -- id is named because the schema's default is an application-side
      -- uuidV7() rather than a column default: raw SQL has to supply one.
      select gen_random_uuid(), id, 'sanroque.localhost', 'PLATFORM_SUBDOMAIN'::domain_type,
             true, true, true, null::timestamptz
        from municipalities
      union all
      select gen_random_uuid(), id, 'proven.sanroque.gov.ph', 'CUSTOM_DOMAIN'::domain_type,
             false, true, false, now()
        from municipalities
      union all
      select gen_random_uuid(), id, 'claimed.sanroque.gov.ph', 'CUSTOM_DOMAIN'::domain_type,
             false, false, false, null::timestamptz
        from municipalities
    `);

    /*
      What the three columns said *before* the migration, captured rather than
      described. The criterion is "without writing `is_verified`, `is_active`
      or `verified_at`", and the only way to prove a column was not written is
      to compare it with what it held — an expectation written out by hand
      would be this test agreeing with itself.
    */
    const untouched = sql`select hostname, is_verified, is_active, verified_at
                          from municipality_domains order by hostname`;
    const before = await scratch.execute(untouched);

    await applyMigration(scratch, BACKFILL_MIGRATION);

    expect((await scratch.execute(untouched)).rows).toEqual(before.rows);

    // And the new column, derived from those two booleans alone.
    const after = await scratch.execute<{ hostname: string; status: string }>(
      sql`select hostname, status from municipality_domains order by hostname`,
    );

    expect(after.rows).toEqual([
      // The claim: unproven, serving nothing.
      { hostname: "claimed.sanroque.gov.ph", status: "PENDING_VERIFICATION" },
      // Proven but not yet turned on.
      { hostname: "proven.sanroque.gov.ph", status: "VERIFIED" },
      /*
        The row the criterion is about: verified and active with a NULL
        `verified_at`, and `ACTIVE` afterwards. This is the assertion that
        fails if the backfill ever starts reading the timestamp — a `CASE` on
        `verified_at is not null` would write `PENDING_VERIFICATION` here, and
        the row-equality above is what catches it if such a change also touched
        the flag and took every existing tenant offline.
      */
      { hostname: "sanroque.localhost", status: "ACTIVE" },
    ]);

    // And the consequence, asserted through the reader every request goes
    // through rather than by re-reading the columns above: the platform
    // subdomain still resolves its tenant after the migration.
    const { resolveTenant } = await import("@/modules/tenants/resolution");
    const resolution = await resolveTenant(scratch, "sanroque.localhost", {
      platformHostnames: ["localhost:3000"],
      rootDomain: "localhost",
    });

    expect(resolution).toMatchObject({
      kind: "TENANT",
      tenant: { hostname: "sanroque.localhost" },
    });

    // The claim does not, which is the other half of the same state: the
    // backfill gave it a status and changed nothing about what it serves.
    expect(
      await resolveTenant(scratch, "claimed.sanroque.gov.ph", {
        platformHostnames: ["localhost:3000"],
        rootDomain: "localhost",
      }),
    ).toMatchObject({ kind: "NO_TENANT" });

    // Finally, the column is `NOT NULL` with no default — so a later insert has
    // to name its state rather than inheriting one (#137).
    const column = await scratch.execute<{
      is_nullable: string;
      column_default: string | null;
    }>(
      sql`select is_nullable, column_default from information_schema.columns
          where table_name = 'municipality_domains' and column_name = 'status'`,
    );

    expect(column.rows).toEqual([{ is_nullable: "NO", column_default: null }]);
  } finally {
    await closeClient(scratch);
  }

  await onMaintenance(`drop database if exists "${scratchName}"`);
}, 60_000);
