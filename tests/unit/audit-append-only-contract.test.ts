import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

import * as audit from "@/modules/audit";

/**
 * The audit trail is append-only **by absence**: no route handler, repository
 * method or service function anywhere in `src/` updates or deletes an audit
 * row, and this fails the day one does (#109, §46, CODING_STANDARDS 4.6).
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
 * do update and delete them. Every form the pattern claims to recognise is
 * also checked against a written-out sample below, because the codebase
 * happens to contain no raw-SQL mutation to find.
 */

const SRC_ROOT = join(process.cwd(), "src");

/**
 * Every way this codebase could spell "change or remove a row of this table",
 * for a table named both ways it gets named: the drizzle identifier and the
 * SQL one.
 *
 * `\s*` rather than a single space throughout: a drizzle call is usually
 * written across several lines, so `db\n  .update(\n    auditLogs\n  )` has to
 * match as readily as `db.update(auditLogs)`.
 */
function mutationPatterns(identifier: string, tableName: string): RegExp[] {
  const quoted = `"?${tableName}"?`;

  return [
    // `.update(auditLogs)` / `.delete(auditLogs)`, drizzle's query builder.
    new RegExp(`\\.\\s*(?:update|delete)\\s*\\(\\s*${identifier}\\b`),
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

    return /\.(?:ts|tsx|sql)$/.test(entry.name) ? [path] : [];
  });
}

/**
 * `src/db/migrations` is **in** scope, not excluded. A migration is the one
 * place with the privileges to rewrite the trail, so it is the last place that
 * should go unscanned — and `0018_audit_logs_append_only.sql`, which declares
 * the prohibition, names `UPDATE` and `DELETE` only in `REVOKE` and
 * `CREATE TRIGGER`, neither of which is a statement against a row.
 */
const SOURCE_FILES = sourceFiles(SRC_ROOT).map((file) => ({
  path: relative(SRC_ROOT, file).split(sep).join("/"),
  source: readFileSync(file, "utf8"),
}));

function offenders(identifier: string, tableName: string): string[] {
  return SOURCE_FILES.filter(({ source }) => mutates(source, identifier, tableName))
    .map(({ path }) => path)
    .sort();
}

describe("the scanner sees what it claims to see", () => {
  it("reads a source tree rather than an empty glob", () => {
    expect(SOURCE_FILES.length).toBeGreaterThan(100);
    expect(SOURCE_FILES.map(({ path }) => path)).toContain("modules/audit/writer.ts");
    expect(SOURCE_FILES.map(({ path }) => path)).toContain(
      "db/migrations/0018_audit_logs_append_only.sql",
    );
  });

  it.each([
    ["db.update(auditLogs).set({ action })"],
    ["db.delete(auditLogs).where(eq(auditLogs.id, id))"],
    ["await tx\n  .update(\n    auditLogs,\n  )\n  .set({})"],
    ["tx\n  .delete(auditLogs)"],
    ["sql`update ${auditLogs} set action = 'x'`"],
    ["sql`delete from ${auditLogs} where id = ${id}`"],
    [`UPDATE "audit_logs" SET "action" = 'resident.updated';`],
    ["update public.audit_logs set action = 'x';"],
    ["DELETE FROM audit_logs WHERE id = '1';"],
    ['delete from only "audit_logs";'],
  ])("recognises %j as a mutation of the trail", (sample) => {
    expect(mutates(sample, "auditLogs", "audit_logs")).toBe(true);
  });

  it.each([
    ["db.insert(auditLogs).values({}).returning()"],
    ["db.select().from(auditLogs)"],
    ["truncate table audit_logs cascade;"],
    ['REVOKE UPDATE, DELETE ON TABLE "audit_logs" FROM PUBLIC;'],
    ['CREATE TRIGGER t BEFORE UPDATE OR DELETE ON "audit_logs" FOR EACH ROW ...'],
    ["db.update(auditLogsSettings).set({})"],
    ["delete from audit_logs_archive;"],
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
      "modules/residents/repository.ts",
    );
  });

  it("finds the deletes the invitation ledger really does issue", () => {
    expect(offenders("pendingInvitations", "pending_invitations")).toContain(
      "modules/users/pending-invitations.ts",
    );
  });
});

describe("the exposed surface", () => {
  it("has no path that updates or deletes an audit row (CODING_STANDARDS 4.6)", () => {
    expect(offenders("auditLogs", "audit_logs")).toEqual([]);
  });

  it("exports no mutator from the audit module", () => {
    // The barrel's shape, checked here as well as in
    // `audit-writer-contract.test.ts`: the scan above would not notice a
    // re-export, and the barrel is what a new caller reads.
    expect(
      Object.keys(audit).filter((name) => /update|delete|remove|edit/i.test(name)),
    ).toEqual([]);
  });

  it("answers no HTTP verb that could change one", () => {
    // §46's trail is readable over HTTP and nothing more. A `PATCH`, `PUT`,
    // `POST` or `DELETE` export on either route is a handler Next.js would
    // serve, and the scan above would not see one — it looks for a statement
    // against the table, not for a door into the module.
    const routes = SOURCE_FILES.filter(({ path }) =>
      /^app\/api\/audit-logs\/(?:.*\/)?route\.ts$/.test(path),
    ).sort((a, b) => a.path.localeCompare(b.path));

    expect(routes.map(({ path }) => path)).toEqual([
      "app/api/audit-logs/[id]/route.ts",
      "app/api/audit-logs/route.ts",
    ]);

    for (const { path, source } of routes) {
      const verbs = [...source.matchAll(/export\s+const\s+([A-Z]+)\s*=/g)].map(
        (match) => match[1],
      );

      expect([path, verbs]).toEqual([path, ["GET"]]);
    }
  });
});
