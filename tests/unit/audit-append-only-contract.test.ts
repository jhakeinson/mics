import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * The audit trail is append-only **by absence**: no route handler, repository,
 * service function or maintenance script anywhere in `src/` or `scripts/`
 * updates, deletes or empties an audit row, and this fails the day one does
 * (#109, §46, CODING_STANDARDS 4.6).
 *
 * It is the guard against a plausible future fix rather than against malice.
 * Somebody will one day find an entry that recorded the wrong action, and
 * `db.update(auditLogs).set({ action })` is the obvious repair. It is the wrong
 * one: the correction is a new, compensating entry, which is what
 * CODING_STANDARDS 4.6 now says and what the database's own refusal message
 * says too.
 *
 * A source scan needs no database, so it is a unit test (CODING_STANDARDS 8.1).
 * It used to live in `tests/integration/audit-writer.test.ts`, which still owns
 * the halves that do need one — the deliberate update and delete, and the
 * rollback of a mutation whose audit write failed.
 *
 * **The vacuity problem is the whole difficulty with a test of this shape.** A
 * regex that never matches anything passes forever, including after somebody
 * renames `auditLogs` or writes the mutation in a form the pattern does not
 * cover. So the scanner is built for an arbitrary table and pointed at three:
 * at `audit_logs`, where the answer must be nothing, and at `residents` and
 * `pending_invitations`, where the answer must be the repositories that really
 * do update and delete them. Every form the patterns claim to recognise is
 * also checked against a written-out sample below, because the codebase
 * happens to contain no raw-SQL mutation, no upsert and no truncate to find.
 *
 * The barrel's own shape — that `@/modules/audit` exports no mutator, which a
 * source scan would not notice — is asserted once, in
 * `tests/unit/audit-writer-contract.test.ts`.
 */

/**
 * `src/` is the application and `scripts/` is the other half of the exposed
 * surface: `db:mirror:reconcile` and the seed open the same connection with
 * the same role, so a statement against the trail written there would be as
 * real as one in a route handler.
 */
const SCANNED_ROOTS = ["src", "scripts"] as const;

/**
 * Every way this codebase could spell "change or remove rows of this table",
 * for a table named both ways it gets named: the drizzle identifier and the
 * SQL one.
 *
 * `\s*` rather than a single space throughout: a drizzle call is usually
 * written across several lines, so `db\n  .update(\n    auditLogs\n  )` has to
 * match as readily as `db.update(auditLogs)`. The identifier may be qualified
 * — `schema.auditLogs`, which `src/db/client.ts` imports the namespace for —
 * so every form allows one.
 */
function mutationPatterns(identifier: string, tableName: string): RegExp[] {
  const quoted = `"?${tableName}"?`;
  const reference = `(?:\\w+\\.)?${identifier}`;

  return [
    // `.update(auditLogs)` / `.delete(auditLogs)`, drizzle's query builder.
    new RegExp(`\\.\\s*(?:update|delete)\\s*\\(\\s*${reference}\\b`),
    // An upsert, which is an update wearing an insert's name.
    new RegExp(
      `\\.\\s*insert\\s*\\(\\s*${reference}\\b[\\s\\S]{0,400}?onConflictDoUpdate`,
    ),
    // Emptying the trail rather than changing it. Refused by neither the
    // revocation nor the trigger in `0018_audit_logs_append_only.sql` — the
    // cost of refusing it is the integration suite's teardown — so this line
    // is the only thing standing between application code and a wiped trail.
    new RegExp(
      `\\b(?:truncate|drop)\\s+(?:table\\s+)?(?:only\\s+)?(?:if\\s+exists\\s+)?` +
        `(?:(?:public|"public")\\.)?(?:${quoted}\\b|\\$\\{${identifier}\\})`,
      "i",
    ),
    // Raw SQL, whether in a `sql` template — where the table arrives as
    // `${auditLogs}` — or in a committed `.sql` migration. The word boundary
    // is on the bare-name branch alone, and it is what keeps
    // `delete from audit_logs_archive` from reading as a delete of this
    // table; an interpolation ends in `}`, which has no boundary after it.
    new RegExp(
      `\\b(?:update|delete)\\s+(?:from\\s+)?(?:only\\s+)?` +
        `(?:(?:public|"public")\\.)?(?:${quoted}\\b|\\$\\{${identifier}\\})`,
      "i",
    ),
    // A rename at the import is how every pattern above stops matching at
    // once, so the rename is itself the thing to refuse.
    new RegExp(`\\b${identifier}\\s+as\\s+\\w+`),
  ];
}

function mutates(source: string, identifier: string, tableName: string): boolean {
  return mutationPatterns(identifier, tableName).some((pattern) => pattern.test(source));
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      return sourceFiles(path);
    }

    return /\.(?:ts|tsx|mts|mjs|sql)$/.test(entry.name) ? [path] : [];
  });
}

/**
 * `src/db/migrations` is **in** scope, not excluded. A migration is the one
 * place with the privileges to rewrite the trail, so it is the last place that
 * should go unscanned — and `0018_audit_logs_append_only.sql`, which declares
 * the prohibition, names `UPDATE`, `DELETE` and `TRUNCATE` only in `REVOKE`,
 * `CREATE TRIGGER` and prose, none of which is a statement against a row.
 */
const SOURCE_FILES = SCANNED_ROOTS.flatMap((root) =>
  sourceFiles(join(process.cwd(), root)).map((file) => ({
    path: relative(process.cwd(), file).split(sep).join("/"),
    source: readFileSync(file, "utf8"),
  })),
);

function offenders(identifier: string, tableName: string): string[] {
  return SOURCE_FILES.filter(({ source }) => mutates(source, identifier, tableName))
    .map(({ path }) => path)
    .sort();
}

describe("the scanner sees what it claims to see", () => {
  it("reads both source trees rather than an empty glob", () => {
    const paths = SOURCE_FILES.map(({ path }) => path);

    expect(SOURCE_FILES.length).toBeGreaterThan(100);
    expect(paths).toContain("src/modules/audit/writer.ts");
    expect(paths).toContain("src/db/migrations/0018_audit_logs_append_only.sql");
    // The `.mts` half, which is why the extension filter is not `.ts` alone.
    expect(paths.filter((path) => path.endsWith(".mts")).length).toBeGreaterThan(0);
  });

  it.each([
    ["db.update(auditLogs).set({ action })"],
    ["db.delete(auditLogs).where(eq(auditLogs.id, id))"],
    ["await tx\n  .update(\n    auditLogs,\n  )\n  .set({})"],
    ["tx\n  .delete(auditLogs)"],
    // Qualified through the namespace `src/db/client.ts` already imports.
    ["db.update(schema.auditLogs).set({})"],
    // An upsert is an update with better manners.
    ["db.insert(auditLogs).values(row).onConflictDoUpdate({ target: auditLogs.id, set })"],
    // Emptying it, which the database itself does not refuse.
    ["db.execute(sql`truncate table ${auditLogs}`)"],
    ['DROP TABLE IF EXISTS "audit_logs";'],
    ["sql`update ${auditLogs} set action = 'x'`"],
    ["sql`delete from ${auditLogs} where id = ${id}`"],
    [`UPDATE "audit_logs" SET "action" = 'resident.updated';`],
    ["update public.audit_logs set action = 'x';"],
    ["DELETE FROM audit_logs WHERE id = '1';"],
    ['delete from only "audit_logs";'],
    // The rename that would silence every pattern above at once.
    ['import { auditLogs as trail } from "@/db/schema";'],
  ])("recognises %j as a mutation of the trail", (sample) => {
    expect(mutates(sample, "auditLogs", "audit_logs")).toBe(true);
  });

  it.each([
    ["db.insert(auditLogs).values({}).returning()"],
    ["db.select().from(auditLogs)"],
    ['REVOKE UPDATE, DELETE ON TABLE "audit_logs" FROM PUBLIC;'],
    ['CREATE TRIGGER t BEFORE UPDATE OR DELETE ON "audit_logs" FOR EACH STATEMENT ...'],
    ["db.update(auditLogsSettings).set({})"],
    ["delete from audit_logs_archive;"],
    ["truncate table audit_logs_archive;"],
  ])("does not mistake %j for one", (sample) => {
    expect(mutates(sample, "auditLogs", "audit_logs")).toBe(false);
  });

  /**
   * The control that cannot be satisfied by a pattern that matches nothing:
   * the same scanner, aimed at two tables the application really does update
   * and delete. If either of these comes back empty the scanner has stopped
   * working and the `audit_logs` assertion below means nothing.
   */
  it("finds the updates the registry really does issue", () => {
    expect(offenders("residents", "residents")).toContain(
      "src/modules/residents/repository.ts",
    );
  });

  it("finds the deletes the invitation ledger really does issue", () => {
    expect(offenders("pendingInvitations", "pending_invitations")).toContain(
      "src/modules/users/pending-invitations.ts",
    );
  });
});

describe("the exposed surface", () => {
  it("has no path that updates or deletes an audit row (CODING_STANDARDS 4.6)", () => {
    expect(offenders("auditLogs", "audit_logs")).toEqual([]);
  });

  it("answers no HTTP verb that could change one", () => {
    // §46's trail is readable over HTTP and nothing more. A `PATCH`, `PUT`,
    // `POST` or `DELETE` export on either route is a handler Next.js would
    // serve, and the scan above would not see one — it looks for a statement
    // against the table, not for a door into the module.
    const routes = SOURCE_FILES.filter(({ path }) =>
      /^src\/app\/api\/audit-logs\/(?:.*\/)?route\.ts$/.test(path),
    ).sort((a, b) => a.path.localeCompare(b.path));

    expect(routes.map(({ path }) => path)).toEqual([
      "src/app/api/audit-logs/[id]/route.ts",
      /*
        §54's export of the trail (ticket 133). Listed here rather than
        matched by a pattern, which is the point of the assertion: a route
        added under `audit-logs` fails this until somebody looks at it and
        says what verbs it answers. This one answers `GET` and is a read —
        the file it writes is composed from entries and the one row it
        appends is `writeAuditLog`'s, through `recordReportExport`.
      */
      "src/app/api/audit-logs/export/route.ts",
      "src/app/api/audit-logs/route.ts",
    ]);

    for (const { path, source } of routes) {
      // Both forms Next.js serves: the `const` this repo writes, and the
      // `async function` it does not — a handler is a handler either way.
      const verbs = [
        ...source.matchAll(
          /export\s+(?:const\s+([A-Z]+)\s*=|(?:async\s+)?function\s+([A-Z]+)\s*\()/g,
        ),
      ].map((match) => match[1] ?? match[2]);

      expect([path, verbs]).toEqual([path, ["GET"]]);
    }
  });
});
