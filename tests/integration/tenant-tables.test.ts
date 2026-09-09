import { sql } from "drizzle-orm";
import { afterAll, beforeEach, expect, it } from "vitest";

import {
  type NewMunicipality,
  auditLogs,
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
  });

  // A different tenant, so this would pass a per-municipality constraint: the
  // hostname is the only input tenant resolution has (§13, §14).
  await expect(
    db.insert(municipalityDomains).values({
      municipalityId: second.id,
      hostname: "sanroque.localhost",
      domainType: "CUSTOM_DOMAIN",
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
  });

  await expect(
    db.insert(municipalityDomains).values({
      municipalityId: municipality.id,
      hostname: "mis.sanroque.gov.ph",
      domainType: "CUSTOM_DOMAIN",
      isPrimary: true,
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
  expect(definitions).toContain("audit_logs_entity_idx");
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
