import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import {
  AUDIT_ACTION_PRESENTATIONS,
  AUDIT_ACTIONS,
  AUDIT_ENTITIES,
  AUDIT_ENTITY_TYPES,
  type AuditAction,
  type AuditEntityType,
} from "@/modules/audit/contract";

/**
 * Ticket #104: every audited entity type and action has a label, and adding one
 * without a label fails a test rather than reaching a reader.
 *
 * The compiler does half of this already. `AUDIT_ENTITIES` and
 * `AUDIT_ACTION_PRESENTATIONS` are indexed by the two tuples in
 * `@/modules/audit/contract`, so a member with no presentation — or a
 * presentation for something not in the tuple — does not build. What the
 * compiler cannot see is a *thirteenth* module beginning to write an entity
 * type or a §37 event that nobody added to a tuple: the twelve constants live
 * in twelve modules, and importing them into the contract would pull twelve
 * repositories into a file the browser reads (CODING_STANDARDS 6.6).
 *
 * So this reads the source instead, the way
 * `tests/unit/client-server-boundary.test.ts` does, and fails when the set the
 * modules declare and the set the map labels are not the same set. The failure
 * names the constant, because the fix is to add words for it.
 *
 * It is why `MUNICIPALITY_DOMAIN_ENTITY_TYPE` is exported from
 * `@/modules/domains/assignment`: as a private `ENTITY_TYPE` it was the one
 * type this scan could not see, and an entity type nobody labelled is one a
 * reader is shown as a column name.
 */

const SOURCE_ROOT = join(process.cwd(), "src");

/**
 * `export const SOMETHING_ENTITY_TYPE = "…"` — §46's entity types, by the
 * naming every module uses for them (CODING_STANDARDS 9.3).
 */
const ENTITY_TYPE_DECLARATION = /export const ([A-Z0-9_]*ENTITY_TYPE) = "([a-z_]+)"/g;

/**
 * `export const SOMETHING = "subject.verb"` — §37's event names, which are the
 * only dotted lower-case constants in the tree apart from `system_settings`
 * keys. Those are excluded by name below rather than by shape, because
 * `"resident.minor_max_age"` and `"resident.updated"` are the same shape.
 */
const ACTION_DECLARATION = /export const ([A-Z0-9_]+) = "([a-z_]+\.[a-z_]+)"/g;

/** A `system_settings` key, not an audited action — see above. */
const SETTING_KEY = /_SETTING$/;

/** What a failure prints: the constant, its value and where to add words for it. */
function describeDeclaration(declaration: { name: string; value: string; file: string }): string {
  return `${declaration.name} ("${declaration.value}") in ${declaration.file}`;
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) return sourceFiles(path);

    return entry.isFile() && path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
  });
}

/** Every `<constant, value, file>` the pattern finds, across the tree. */
function declarations(pattern: RegExp): { name: string; value: string; file: string }[] {
  return sourceFiles(SOURCE_ROOT).flatMap((file) => {
    const source = readFileSync(file, "utf8");

    return [...source.matchAll(new RegExp(pattern.source, "g"))].map((match) => ({
      name: match[1]!,
      value: match[2]!,
      file: relative(process.cwd(), file),
    }));
  });
}

const declaredEntityTypes = declarations(ENTITY_TYPE_DECLARATION);
const declaredActions = declarations(ACTION_DECLARATION).filter(
  (declaration) => !SETTING_KEY.test(declaration.name),
);

describe("the presentation map covers what the modules write", () => {
  it("finds the constants at all, so a broken scan cannot pass silently", () => {
    // A regex that matched nothing would make every assertion below vacuous.
    expect(declaredEntityTypes.length).toBeGreaterThanOrEqual(AUDIT_ENTITY_TYPES.length);
    expect(declaredActions.length).toBeGreaterThanOrEqual(AUDIT_ACTIONS.length);
  });

  it("labels every entity type a module declares", () => {
    const unlabelled = declaredEntityTypes.filter(
      (declaration) => !AUDIT_ENTITY_TYPES.includes(declaration.value as AuditEntityType),
    );

    expect(unlabelled.map(describeDeclaration)).toEqual([]);
  });

  it("labels every action a module declares", () => {
    const unlabelled = declaredActions.filter(
      (declaration) => !AUDIT_ACTIONS.includes(declaration.value as AuditAction),
    );

    expect(unlabelled.map(describeDeclaration)).toEqual([]);
  });

  it("labels nothing the modules do not write, so the map cannot rot", () => {
    const written = new Set(declaredEntityTypes.map((declaration) => declaration.value));

    expect(AUDIT_ENTITY_TYPES.filter((entityType) => !written.has(entityType))).toEqual([]);

    const appended = new Set(declaredActions.map((declaration) => declaration.value));

    expect(AUDIT_ACTIONS.filter((action) => !appended.has(action))).toEqual([]);
  });
});

describe("every label is usable", () => {
  it("gives each entity type a name and at least one field", () => {
    for (const entityType of AUDIT_ENTITY_TYPES) {
      const entity = AUDIT_ENTITIES[entityType];

      expect(entity.entityType, entityType).toBe(entityType);
      expect(entity.label.length, entityType).toBeGreaterThan(0);
      // An entity whose fields nobody described renders every change as
      // nothing at all, which is the silent failure #104 is about.
      expect(Object.keys(entity.fields).length, entityType).toBeGreaterThan(0);
    }
  });

  it("gives each action a name, a phrase and an entity type that exists", () => {
    for (const action of AUDIT_ACTIONS) {
      const presentation = AUDIT_ACTION_PRESENTATIONS[action];

      expect(presentation.action, action).toBe(action);
      expect(presentation.label.length, action).toBeGreaterThan(0);
      expect(presentation.summary.length, action).toBeGreaterThan(0);
      expect(AUDIT_ENTITY_TYPES, action).toContain(presentation.entityType);
    }
  });

  it("leaves no entity type without an action, and no action without an entity", () => {
    const covered = new Set(
      AUDIT_ACTIONS.map((action) => AUDIT_ACTION_PRESENTATIONS[action].entityType),
    );

    expect(AUDIT_ENTITY_TYPES.filter((entityType) => !covered.has(entityType))).toEqual([]);
  });

  it("shows no reader a column name: no label is a field key", () => {
    for (const entityType of AUDIT_ENTITY_TYPES) {
      for (const [field, presentation] of Object.entries(AUDIT_ENTITIES[entityType].fields)) {
        expect(presentation.label, `${entityType}.${field}`).not.toBe(field);
        expect(presentation.label.length, `${entityType}.${field}`).toBeGreaterThan(0);
      }
    }
  });
});
