import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { type NewMunicipality, auditLogs, municipalities } from "@/db/schema";
import { buildAuditDiff } from "@/modules/audit/diff";
import { type AuditRequestContext, writeAuditLog } from "@/modules/audit";

import { closeClient, testDb } from "../helpers/db";

const db = testDb();

const SAN_ROQUE: NewMunicipality = {
  name: "Municipality of San Roque",
  province: "Northern Samar",
  region: "Region VIII (Eastern Visayas)",
};

const CORRELATION_ID = "9f1d5f0e-2b3a-4c5d-8e7f-0a1b2c3d4e5f";

async function insertMunicipality() {
  const [row] = await db.insert(municipalities).values(SAN_ROQUE).returning();

  return row!;
}

function contextFor(municipalityId: string | null): AuditRequestContext {
  return {
    municipalityId,
    actorId: "018f3b2c-7a10-7c3d-9e8f-1a2b3c4d5e6f",
    actorRole: "municipal_admin",
    correlationId: CORRELATION_ID,
    ipAddress: "203.0.113.7",
    userAgent: "Mozilla/5.0 (integration test)",
  };
}

beforeEach(async () => {
  // `audit_logs` restricts rather than cascades, so it is named explicitly.
  await db.execute(sql`truncate table ${municipalities}, ${auditLogs} cascade`);
});

afterAll(async () => {
  await closeClient(db);
});

describe("writeAuditLog", () => {
  it("records actor, role, tenant, entity, action, correlation id and client (§46)", async () => {
    const municipality = await insertMunicipality();
    const context = contextFor(municipality.id);

    const row = await writeAuditLog(context, db, {
      entityType: "municipality",
      entityId: municipality.id,
      action: "municipality.updated",
      diff: buildAuditDiff(
        { name: SAN_ROQUE.name, province: SAN_ROQUE.province },
        { name: "City of San Roque", province: SAN_ROQUE.province },
      ),
    });

    expect(row).toMatchObject({
      municipalityId: municipality.id,
      actorId: context.actorId,
      actorRole: "municipal_admin",
      entityType: "municipality",
      entityId: municipality.id,
      action: "municipality.updated",
      previousValues: { name: SAN_ROQUE.name },
      newValues: { name: "City of San Roque" },
      changedFields: ["name"],
      correlationId: CORRELATION_ID,
      ipAddress: "203.0.113.7",
      userAgent: "Mozilla/5.0 (integration test)",
    });
    expect(row.createdAt).toBeInstanceOf(Date);
  });

  it("stores only the changed keys, not a snapshot of the record", async () => {
    const municipality = await insertMunicipality();

    const row = await writeAuditLog(contextFor(municipality.id), db, {
      entityType: "municipality",
      entityId: municipality.id,
      action: "municipality.updated",
      diff: buildAuditDiff(SAN_ROQUE, { ...SAN_ROQUE, province: "Samar" }),
    });

    expect(Object.keys(row.previousValues as object)).toEqual(["province"]);
    expect(Object.keys(row.newValues as object)).toEqual(["province"]);
  });

  it("writes a platform-level event with no tenant behind it (§37)", async () => {
    const row = await writeAuditLog(contextFor(null), db, {
      entityType: "feature_flag",
      action: "feature_flag.updated",
    });

    expect(row.municipalityId).toBeNull();
    expect(row.entityId).toBeNull();
  });

  it("leaves the diff columns null when the mutation changed no field", async () => {
    const municipality = await insertMunicipality();

    const row = await writeAuditLog(contextFor(municipality.id), db, {
      entityType: "municipality",
      entityId: municipality.id,
      action: "municipality.updated",
      diff: buildAuditDiff(SAN_ROQUE, { ...SAN_ROQUE }),
    });

    expect(row.previousValues).toBeNull();
    expect(row.newValues).toBeNull();
    expect(row.changedFields).toBeNull();
  });

  it("omits the client fields a request without a browser behind it has none of", async () => {
    const row = await writeAuditLog(
      {
        municipalityId: null,
        actorId: null,
        actorRole: null,
        correlationId: CORRELATION_ID,
      },
      db,
      { entityType: "municipality", action: "municipality.created" },
    );

    expect(row.ipAddress).toBeNull();
    expect(row.userAgent).toBeNull();
    expect(row.actorId).toBeNull();
  });

  it("rolls back with the mutation it is inside, so neither exists alone (§84, 4.2)", async () => {
    const failure = new Error("the mutation failed after its audit row");

    await expect(
      db.transaction(async (tx) => {
        const [row] = await tx.insert(municipalities).values(SAN_ROQUE).returning();

        await writeAuditLog(contextFor(row!.id), tx, {
          entityType: "municipality",
          entityId: row!.id,
          action: "municipality.created",
        });

        throw failure;
      }),
    ).rejects.toThrow(failure);

    expect(await db.select().from(auditLogs)).toEqual([]);
    expect(await db.select().from(municipalities)).toEqual([]);
  });
});

describe("the audit trail is append-only (CODING_STANDARDS 4.6, §46)", () => {
  it("appends a correction as a further row, leaving the first one untouched", async () => {
    const municipality = await insertMunicipality();
    const context = contextFor(municipality.id);

    const first = await writeAuditLog(context, db, {
      entityType: "municipality",
      entityId: municipality.id,
      action: "municipality.updated",
      diff: buildAuditDiff(SAN_ROQUE, { ...SAN_ROQUE, province: "Samar" }),
    });

    await writeAuditLog(context, db, {
      entityType: "municipality",
      entityId: municipality.id,
      action: "municipality.updated",
      diff: buildAuditDiff({ province: "Samar" }, { province: SAN_ROQUE.province }),
    });

    const rows = await db.select().from(auditLogs);

    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.id === first.id)).toEqual(first);
  });

  it("has no application path that updates or deletes an existing row", async () => {
    const offenders = await sourceFilesMatching(
      /\.(?:update|delete)\s*\(\s*auditLogs\b/,
      /\b(?:update|delete)\s+(?:from\s+)?"?audit_logs"?/i,
    );

    expect(offenders).toEqual([]);
  });

  it("refuses to let a tenant's removal take its audit rows with it", async () => {
    const municipality = await insertMunicipality();

    await writeAuditLog(contextFor(municipality.id), db, {
      entityType: "municipality",
      entityId: municipality.id,
      action: "municipality.created",
    });

    // `audit_logs` references `municipalities` with `restrict`, so deleting the
    // tenant is the one indirect path that could have removed an audit row.
    // Drizzle wraps the driver's message, so the assertion is on Postgres'
    // own `foreign_key_violation` code rather than on wording.
    await expect(
      db.delete(municipalities).where(eq(municipalities.id, municipality.id)),
    ).rejects.toMatchObject({ cause: { code: "23503" } });

    expect(await db.select().from(auditLogs)).toHaveLength(1);
  });
});

const SOURCE_ROOT = fileURLToPath(new URL("../../src", import.meta.url));

/**
 * The append-only rule is about paths that exist, not about one call site, so
 * it is asserted over the whole of `src/` rather than over this module alone.
 * A future ticket that reaches for `db.update(auditLogs)` anywhere fails here.
 */
async function sourceFilesMatching(...patterns: RegExp[]): Promise<string[]> {
  const entries = await readdir(SOURCE_ROOT, { recursive: true, withFileTypes: true });
  const offenders: string[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || !/\.(ts|tsx|sql)$/.test(entry.name)) continue;

    const path = `${entry.parentPath}/${entry.name}`;
    const source = await readFile(path, "utf8");

    if (patterns.some((pattern) => pattern.test(source))) {
      offenders.push(path.slice(SOURCE_ROOT.length + 1));
    }
  }

  return offenders.sort();
}
