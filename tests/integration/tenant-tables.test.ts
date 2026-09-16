import { sql } from "drizzle-orm";
import { afterAll, beforeEach, expect, it } from "vitest";

import {
  type NewMunicipality,
  auditLogs,
  barangays,
  municipalities,
  municipalityDomains,
} from "@/db/schema";
import { uuidV7, uuidV7Timestamp } from "@/lib/utils/uuid";

import { closeClient, testDb } from "../helpers/db";

const db = testDb();

const SAN_ROQUE: NewMunicipality = {
  name: "Municipality of San Roque",
  province: "Northern Samar",
  region: "Region VIII (Eastern Visayas)",
};

async function insertMunicipality(overrides: Partial<NewMunicipality> = {}) {
  const [row] = await db
    .insert(municipalities)
    .values({ ...SAN_ROQUE, ...overrides })
    .returning();

  return row!;
}

function columnsOf(table: string) {
  return db.execute<{ column_name: string }>(
    sql`select column_name from information_schema.columns
        where table_schema = 'public' and table_name = ${table}
        order by column_name`,
  );
}

function indexesOf(table: string) {
  return db.execute<{ indexdef: string }>(
    sql`select indexdef from pg_indexes
        where schemaname = 'public' and tablename = ${table}`,
  );
}

beforeEach(async () => {
  // The FKs cascade from `municipalities`, but `audit_logs` restricts, so it is
  // truncated in the same statement rather than left to the cascade.
  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs} cascade`,
  );
});

it("declares the PRD §19 columns in snake_case (4.1)", async () => {
  const columns = await columnsOf("municipalities");

  expect(columns.rows.map((row) => row.column_name)).toEqual([
    "clerk_org_id",
    "created_at",
    "id",
    "name",
    "province",
    "psgc_code",
    "region",
    "status",
    "updated_at",
  ]);
});

it("has no database-side default on any primary key (ADR-0003)", async () => {
  const result = await db.execute<{ table_name: string; column_default: string | null }>(
    sql`select table_name, column_default from information_schema.columns
        where table_schema = 'public' and column_name = 'id'
        order by table_name`,
  );

  expect(result.rows.length).toBeGreaterThan(0);
  expect(result.rows.filter((row) => row.column_default !== null)).toEqual([]);
});

it("mints a UUID v7 primary key in the application", async () => {
  const municipality = await insertMunicipality();

  expect(uuidV7Timestamp(municipality.id)).toBeInstanceOf(Date);
});

it("provisions a municipality before it has a Clerk organization (ADR-0005)", async () => {
  const municipality = await insertMunicipality();

  expect(municipality.status).toBe("PROVISIONING");
  expect(municipality.clerkOrgId).toBeNull();
});

it("rejects a status outside PRD §19's set", async () => {
  await expect(
    db.execute(
      sql`insert into ${municipalities} (id, name, province, region, status)
          values (${uuidV7()}, 'Nowhere', 'Nowhere', 'Nowhere', 'SUSPENDED')`,
    ),
  ).rejects.toThrow();
});

it("indexes municipality status (§83)", async () => {
  const indexes = await indexesOf("municipalities");

  expect(indexes.rows.map((row) => row.indexdef).join("\n")).toContain(
    "municipalities_status_idx",
  );
});

it("rejects a duplicate hostname across the whole table (§60)", async () => {
  const first = await insertMunicipality();
  const second = await insertMunicipality({ name: "City of Example" });

  await db.insert(municipalityDomains).values({
    municipalityId: first.id,
    hostname: "sanroque.localhost",
    domainType: "PLATFORM_SUBDOMAIN",
    status: "ACTIVE",
  });

  // A different tenant, so this would pass a per-municipality constraint: the
  // hostname is the only input tenant resolution has (§13, §14).
  await expect(
    db.insert(municipalityDomains).values({
      municipalityId: second.id,
      hostname: "sanroque.localhost",
      domainType: "CUSTOM_DOMAIN",
      status: "PENDING_VERIFICATION",
    }),
  ).rejects.toThrow();
});

it("keeps one primary hostname per tenant (§12)", async () => {
  const municipality = await insertMunicipality();

  await db.insert(municipalityDomains).values({
    municipalityId: municipality.id,
    hostname: "sanroque.localhost",
    domainType: "PLATFORM_SUBDOMAIN",
    isPrimary: true,
    status: "ACTIVE",
  });

  await expect(
    db.insert(municipalityDomains).values({
      municipalityId: municipality.id,
      hostname: "mis.sanroque.gov.ph",
      domainType: "CUSTOM_DOMAIN",
      isPrimary: true,
      status: "PENDING_VERIFICATION",
    }),
  ).rejects.toThrow();
});

it("indexes hostname and municipality id (§83)", async () => {
  const indexes = await indexesOf("municipality_domains");
  const definitions = indexes.rows.map((row) => row.indexdef).join("\n");

  expect(definitions).toContain("(hostname)");
  expect(definitions).toContain("municipality_domains_municipality_id_idx");
});

it("stores a domain's defaults per §12", async () => {
  const municipality = await insertMunicipality();

  const [domain] = await db
    .insert(municipalityDomains)
    .values({
      municipalityId: municipality.id,
      hostname: "mis.sanroque.gov.ph",
      domainType: "CUSTOM_DOMAIN",
      // Named because the column carries no default (#137) — which is the
      // point: the defaults asserted below are the two booleans' and this row
      // states the status they describe.
      status: "PENDING_VERIFICATION",
    })
    .returning();

  expect(domain).toMatchObject({
    isPrimary: false,
    isVerified: false,
    isActive: true,
    verifiedAt: null,
  });
});

it("records an audit event as a diff, not a copy (§46)", async () => {
  const municipality = await insertMunicipality();

  const [entry] = await db
    .insert(auditLogs)
    .values({
      municipalityId: municipality.id,
      actorId: uuidV7(),
      actorRole: "SUPER_ADMIN",
      entityType: "municipality",
      entityId: municipality.id,
      action: "MUNICIPALITY_UPDATED",
      previousValues: { status: "PROVISIONING" },
      newValues: { status: "ACTIVE" },
      changedFields: ["status"],
      correlationId: "req_0123456789",
      ipAddress: "203.0.113.7",
      userAgent: "Mozilla/5.0",
    })
    .returning();

  expect(entry).toMatchObject({
    action: "MUNICIPALITY_UPDATED",
    changedFields: ["status"],
    previousValues: { status: "PROVISIONING" },
    newValues: { status: "ACTIVE" },
  });
  // Phase 5 populates it; the column exists now so the audit writer never has
  // to change shape.
  expect(entry!.barangayId).toBeNull();
});

it("accepts a platform-level audit event with no tenant (§37)", async () => {
  const [entry] = await db
    .insert(auditLogs)
    .values({
      entityType: "feature_flag",
      entityId: uuidV7(),
      action: "FEATURE_FLAG_UPDATED",
      previousValues: { enabled: false },
      newValues: { enabled: true },
      changedFields: ["enabled"],
    })
    .returning();

  expect(entry!.municipalityId).toBeNull();
});

it("keeps an audit row when its municipality is deleted (§46)", async () => {
  const municipality = await insertMunicipality();

  await db.insert(auditLogs).values({
    municipalityId: municipality.id,
    entityType: "municipality",
    entityId: municipality.id,
    action: "MUNICIPALITY_CREATED",
  });

  await expect(db.delete(municipalities)).rejects.toThrow();
});

it("indexes audit rows by municipality and by entity (§83)", async () => {
  const indexes = await indexesOf("audit_logs");
  const definitions = indexes.rows.map((row) => row.indexdef).join("\n");

  expect(definitions).toContain("audit_logs_municipality_id_created_at_idx");
  /*
    §46's per-entity history, **led by the tenant** since #105, and the whole
    definition rather than the name: the column order is the claim, and an
    index renamed into place with the columns rearranged would pass a name
    check. `src/db/schema/audit-logs.ts` argues the shape and
    `tests/scale/audit-history-scale.test.ts` measures it.

    The predecessor's *absence* is asserted beside it, because dropping
    `audit_logs_entity_idx` was a decision rather than a side effect.
  */
  expect(definitions).toContain(
    "audit_logs_municipality_entity_idx ON public.audit_logs USING btree " +
      "(municipality_id, entity_type, entity_id, created_at, id)",
  );
  expect(definitions).not.toMatch(/\baudit_logs_entity_idx\b/);
});

it("declares PRD §55's barangay columns in snake_case (4.1)", async () => {
  const columns = await columnsOf("barangays");

  expect(columns.rows.map((row) => row.column_name)).toEqual([
    "address",
    "contact_information",
    "created_at",
    "id",
    "municipality_id",
    "name",
    "psgc_code",
    "status",
    "updated_at",
  ]);
});

it("indexes barangays by municipality id (§83)", async () => {
  const indexes = await indexesOf("barangays");

  expect(indexes.rows.map((row) => row.indexdef).join("\n")).toContain(
    "barangays_municipality_id_idx",
  );
});

it("accepts one barangay name in two municipalities (§60)", async () => {
  // The constraint that makes a second tenant's setup possible at all:
  // "Barangay 1" is a name almost every municipality in the country uses, so a
  // table-wide unique index would refuse the second one.
  const first = await insertMunicipality();
  const second = await insertMunicipality({ name: "City of Example" });

  await db.insert(barangays).values({ municipalityId: first.id, name: "Barangay 1" });

  await expect(
    db.insert(barangays).values({ municipalityId: second.id, name: "Barangay 1" }),
  ).resolves.toBeDefined();
});

it("refuses a second barangay of the same name inside one municipality (§60)", async () => {
  const municipality = await insertMunicipality();

  await db.insert(barangays).values({ municipalityId: municipality.id, name: "Poblacion" });

  await expect(
    db.insert(barangays).values({ municipalityId: municipality.id, name: "Poblacion" }),
  ).rejects.toThrow();
});

it("scopes the barangay PSGC code to the municipality too (§60)", async () => {
  // Scoped rather than platform-wide, so refusing it never has to describe
  // another tenant's rows (CODING_STANDARDS 7.2) — the reasoning is on the
  // constraint. What it still catches is the same code twice in one roster.
  const first = await insertMunicipality();
  const second = await insertMunicipality({ name: "City of Example" });

  await db
    .insert(barangays)
    .values({ municipalityId: first.id, name: "Barangay 1", psgcCode: "0484822001" });

  await expect(
    db
      .insert(barangays)
      .values({ municipalityId: second.id, name: "Barangay 1", psgcCode: "0484822001" }),
  ).resolves.toBeDefined();

  await expect(
    db
      .insert(barangays)
      .values({ municipalityId: first.id, name: "Poblacion", psgcCode: "0484822001" }),
  ).rejects.toThrow();
});

it("leaves the barangays with no confirmed code unconstrained (§55)", async () => {
  // Nulls are distinct in Postgres, so a municipality may hold several units
  // whose PSGC code has not been confirmed yet.
  const municipality = await insertMunicipality();

  await db.insert(barangays).values({ municipalityId: municipality.id, name: "Barangay 1" });

  await expect(
    db.insert(barangays).values({ municipalityId: municipality.id, name: "Poblacion" }),
  ).resolves.toBeDefined();
});

it("starts a barangay accepting records, and rejects a state outside §55's set", async () => {
  const municipality = await insertMunicipality();

  const [barangay] = await db
    .insert(barangays)
    .values({ municipalityId: municipality.id, name: "San Isidro" })
    .returning();

  expect(barangay!.status).toBe("ACTIVE");

  await expect(
    db.execute(
      sql`insert into ${barangays} (id, municipality_id, name, status)
          values (${uuidV7()}, ${municipality.id}, 'Nowhere', 'ARCHIVED')`,
    ),
  ).rejects.toThrow();
});

it("declares §19's branding columns", async () => {
  const columns = await columnsOf("municipality_branding");

  expect(columns.rows.map((row) => row.column_name)).toEqual([
    "accent_color",
    "app_name",
    "created_at",
    "favicon_url",
    "footer_text",
    "header_text",
    "id",
    "logo_url",
    "municipality_id",
    "primary_color",
    "secondary_color",
    "updated_at",
  ]);
});

afterAll(async () => {
  await closeClient(db);
});
