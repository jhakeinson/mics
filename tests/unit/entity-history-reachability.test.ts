import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * ADR-0024's premise, which no type can express: **every caller of
 * `listEntityAuditLogs` has proved the reader may open the subject, before it
 * asks for the subject's history.**
 *
 * That function is the one query in the repository that does not carry the
 * barangay predicate (CODING_STANDARDS 1.2's named exception). What makes the
 * omission safe is not a property of the query — it is a property of the
 * *caller*: `/api/residents/[id]/history` resolves the resident with
 * `findResidentOrSurvivor`, which is scoped at every hop, and answers
 * `missingResident` when that comes back null. A second caller that skipped
 * that step would read any record's whole history from any barangay, and
 * nothing in the type system would notice — the function is barrel-exported
 * from `@/modules/audit` like every other read.
 *
 * So the pin is on the source: over the whole of `src/` rather than a list of
 * allowed callers, so a route, a page or a later module is covered the day it
 * lands (CODING_STANDARDS 8.5). It is deliberately coarse — it reads text, not
 * semantics, and cannot prove that a resolution *gates* the read. What it can
 * do is make a new caller, or a reordering of the existing one, a failing test
 * with the argument attached rather than a silent widening of §22.1.
 *
 * A phase that genuinely needs a second caller changes this file in the same
 * commit, having decided how that caller proves reachability.
 */

const SRC_ROOT = join(process.cwd(), "src");

/** Both specifier forms: the barrel, and a relative import inside the module. */
const CALL = /\blistEntityAuditLogs\s*\(/;

/**
 * The one caller, and what it must do first.
 *
 * `findResidentOrSurvivor` and not `findResident`: a merged-away id resolves
 * through the pointer, and every hop of that walk is scoped too (#96,
 * ADR-0006), so following one cannot land the reader on a record they may not
 * open.
 */
const HISTORY_ROUTE = "app/api/residents/[id]/history/route.ts";

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      return sourceFiles(path);
    }

    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

const FILES = sourceFiles(SRC_ROOT).map((path) => ({
  path: relative(SRC_ROOT, path).split(/[\\/]/).join("/"),
  source: readFileSync(path, "utf8"),
}));

describe("a per-entity history is asked for only where reachability is proved (ADR-0024)", () => {
  it("has exactly one caller, and it is the resident history route", () => {
    const callers = FILES.filter(
      (file) => file.path !== "modules/audit/repository.ts" && CALL.test(file.source),
    ).map((file) => file.path);

    expect(
      callers,
      "`listEntityAuditLogs` carries no barangay predicate (CODING_STANDARDS 1.2's named " +
        "exception, ADR-0024). Its caller is what enforces §22.1, by resolving the subject " +
        "under the actor's scope first. A new caller is a new place that has to do so — " +
        "add it here with the resolution it performs, or use `listAuditLogs`, which is " +
        "`actorScoped` and needs no such proof.",
    ).toEqual([HISTORY_ROUTE]);
  });

  it("resolves the resident under the actor's scope before it reads the trail", () => {
    const route = FILES.find((file) => file.path === HISTORY_ROUTE)!;
    const resolved = route.source.indexOf("findResidentOrSurvivor(");
    const refused = route.source.indexOf("missingResident(");
    const read = route.source.search(CALL);

    expect(resolved, "the route must resolve the subject at all").toBeGreaterThan(-1);
    expect(refused, "and refuse when it does not resolve").toBeGreaterThan(resolved);
    /*
      **Ahead of the read, not beside it.** The refusal is what turns an
      unreachable record into the same 404 a record that does not exist gets
      (§15, §79, CODING_STANDARDS 7.2); a history read issued concurrently with
      the resolution — in one `Promise.all`, say — would already have run by
      the time the refusal was thrown, which is the ordering ADR-0024 says is
      part of the authorization.
    */
    expect(
      read,
      "the history read must come after the refusal, not concurrently with the resolution",
    ).toBeGreaterThan(refused);
  });
});
