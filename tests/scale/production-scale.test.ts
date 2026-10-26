import { writeFile } from "node:fs/promises";
import { cpus, totalmem } from "node:os";

import { count, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { db, closeClient } from "@/db/client";
import { barangays, featureFlags, municipalities, residents } from "@/db/schema";
import { seed, DEMO_MUNICIPALITIES } from "@/db/seed";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import * as dashboard from "@/modules/dashboard";
import { countPendingDuplicateCandidates } from "@/modules/duplicates";
import { evaluateFeatureFlag } from "@/modules/feature-flags/accessor";
import { featureFlagRowCache } from "@/modules/feature-flags/source";
import * as reports from "@/modules/reports";
import { countResidentExport, listResidents, streamResidentExport } from "@/modules/residents";
import { residentListQuery } from "@/modules/residents/list-contract";
import { residentExportCsvStream } from "@/app/api/residents/export/payload";

import { populateDuplicateBacklog } from "./helpers/duplicate-backlog-population";
import { explain, heapFetchesOf, indexesUsed, statementsDuring, withPlan, type QueryPlan } from "./helpers/query-plan";
import { populateRegistry, SCALE_AS_OF } from "./helpers/registry-population";

/** Issue #13 stories 8–12. No invented latency SLA: §82 names scale, not milliseconds.
 * Historic small-data budgets remain in their suites; this records a new baseline. */
const POPULATION = [300_000, 150_000] as const;
const BARANGAYS = 40;
const BASIS = { thresholds: { minorMaxAge: 17, seniorMinAge: 60 }, asOf: SCALE_AS_OF } as const;
const WINDOW = dashboard.recentActivityWindow(SCALE_AS_OF);
const QUERY = residentListQuery.parse({});
const REPORT_QUERY = reports.reportQuery.parse({});
const results: Record<string, unknown> = {};
const plans: Record<string, QueryPlan[]> = {};
const contexts: ScopedRequestContext[] = [];
let poolPeak = { total: 0, waiting: 0, active: 0 };

function percentiles(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0;
  return { samples: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99), maxMs: at(1) };
}

async function measure(label: string, run: () => Promise<unknown>) {
  const captured = await statementsDuring(db, run);
  expect(captured.statements.length, `${label} must execute production SQL`).toBeGreaterThan(0);
  plans[label] = [];
  for (const statement of captured.statements) plans[label]!.push(await explain(db, statement));
  // Pin the measured coverage decisions, not every planner tie or an invented timing SLA.
  if (label === "registry.list" || label === "export.whole.count") {
    const total = plans[label]![label === "registry.list" ? 1 : 0]!;
    expect(indexesUsed(total), withPlan("tenant total must retain its compact partial index", total)).toContain("residents_municipality_id_barangay_id_in_circulation_idx");
    expect(heapFetchesOf(total, "residents"), withPlan("vacuumed tenant count must stay heap-free", total)).toBe(0);
  }
  if (label === "registry.search" || label === "export.search.count") {
    for (const plan of plans[label]!) {
      expect(indexesUsed(plan), withPlan("vacuumed term search must retain normalized-name GIN", plan)).toContain("residents_normalized_name_trgm_idx");
      expect(indexesUsed(plan), withPlan("address search must retain its GIN branch", plan)).toContain("residents_address_trgm_idx");
    }
  }
  if (label.endsWith(".minors-by-barangay") || label.endsWith(".senior-citizens-by-barangay")) {
    const plan = plans[label]![0]!;
    expect(indexesUsed(plan), withPlan("measured scope-and-date coverage must serve both report scopes", plan)).toContain("residents_scoped_birth_date_in_circulation_idx");
    expect(heapFetchesOf(plan, "residents"), withPlan("demographic report must not visit the resident heap", plan)).toBe(0);
  }
  const samples: number[] = [];
  for (let n = 0; n < 7; n += 1) {
    const start = performance.now();
    await run();
    samples.push(performance.now() - start);
  }
  results[label] = { ...percentiles(samples), statements: captured.statements.length };
  console.info(label, results[label], plans[label]!.map((plan) => ({ ms: plan.executionMs, indexes: indexesUsed(plan) })));
}

function observePool() {
  const pool = db.$client;
  if (!("totalCount" in pool)) throw new Error("production-scale requires node-postgres pooling");
  poolPeak = {
    total: Math.max(poolPeak.total, pool.totalCount),
    waiting: Math.max(poolPeak.waiting, pool.waitingCount),
    active: Math.max(poolPeak.active, pool.totalCount - pool.idleCount),
  };
}

beforeAll(async () => {
  // A second refusal at the destructive boundary, independent of dotenv ordering.
  for (const key of ["DATABASE_URL", "DATABASE_URL_UNPOOLED", "TEST_DATABASE_URL"]) {
    const url = new URL(process.env[key]!);
    expect(["localhost", "127.0.0.1"]).toContain(url.hostname);
    expect(url.port).toBe("5434");
    expect(url.pathname).toBe("/mics_test_phase12_scale");
  }
  await db.execute(sql`truncate table ${municipalities} cascade`);
  await seed(db);
  const started = performance.now();
  for (const [index, demo] of DEMO_MUNICIPALITIES.slice(0, 2).entries()) {
    const [tenant] = await db.select().from(municipalities).where(eq(municipalities.psgcCode, demo.municipality.psgcCode));
    const municipalityId = tenant!.id;
    const existing = await db.select({ id: barangays.id }).from(barangays).where(eq(barangays.municipalityId, municipalityId));
    await db.insert(barangays).values(Array.from({ length: BARANGAYS - existing.length }, (_, n) => ({ municipalityId, name: `Scale Barangay ${String(n + 1).padStart(2, "0")}` })));
    const units = await db.select({ id: barangays.id }).from(barangays).where(eq(barangays.municipalityId, municipalityId)).orderBy(barangays.name);
    await populateRegistry(db, { municipalityId, barangayIds: units.map((unit) => unit.id), count: POPULATION[index]!, seed: index === 0 ? 0x5c41e : 0xf0117 });
    await populateDuplicateBacklog(db, { municipalityId, barangayIds: units.map((unit) => unit.id), count: index === 0 ? 30_000 : 15_000 });
    contexts.push({ municipalityId, clerkUserId: `user_phase12_scale_${index}`, organizationId: `org_phase12_scale_${index}`, actorId: null, actorRole: "org:municipal_employee", permissions: ["org:resident:read", "org:resident:contact:read", "org:report:read", "org:report:export", "org:duplicate:read"], scope: { kind: "MUNICIPALITY" }, correlationId: `phase12-scale-${index}`, ipAddress: null, userAgent: null });
  }
  // Seed a genuine opposite override: returning safe false everywhere must fail this proof.
  await db.insert(featureFlags).values(contexts.map((context, index) => ({ municipalityId: context.municipalityId, key: "advanced_reports", environment: "test" as const, enabled: index === 0 }))).onConflictDoUpdate({ target: [featureFlags.municipalityId, featureFlags.environment, featureFlags.key], set: { enabled: sql`excluded.enabled` } });
  const [unit] = await db.select({ id: barangays.id }).from(barangays).where(eq(barangays.municipalityId, contexts[0]!.municipalityId)).orderBy(barangays.name).limit(1);
  contexts.push({ ...contexts[0]!, actorRole: "org:barangay_employee", scope: { kind: "BARANGAY", barangayId: unit!.id } });
  results.population = { residents: POPULATION, barangaysPerTenant: BARANGAYS, duplicatePairs: [30_000, 15_000], seedMs: performance.now() - started, asOf: SCALE_AS_OF, seeds: [0x5c41e, 0xf0117], note: "Logical fields deterministic; UUIDv7 identities and insert timestamps are fresh per run. VACUUM ANALYZE after bulk load." };
  const version = await db.execute(sql`select version(), current_setting('shared_buffers') as shared_buffers, current_setting('max_connections') as max_connections, current_setting('random_page_cost') as random_page_cost`);
  results.machine = { node: process.version, cpu: cpus()[0]?.model, cpus: cpus().length, ramBytes: totalmem(), postgres: version.rows };
  console.info("production scale populated", results.population);
}, 1_200_000);

afterAll(async () => {
  try {
    // A seed-only invocation must not replace a complete measurement artifact.
    if (Object.keys(plans).length > 0) {
      await writeFile("docs/runbooks/phase12-scale-results.json", JSON.stringify({ measuredAt: new Date().toISOString(), scope: "Local pooled node-postgres repository and CSV composition; NOT HTTP, Clerk, Neon or Vercel end-to-end", results, plans }, null, 2) + "\n");
    }
  } finally {
    await closeClient(db);
  }
});

describe("production-scale read proof (#13)", () => {
  it("seeds the repeatable production population", async () => {
    for (const [index, context] of contexts.slice(0, 2).entries()) {
      const [population] = await db.select({ total: count() }).from(residents).where(eq(residents.municipalityId, context.municipalityId));
      const units = await db.select({ total: count() }).from(barangays).where(eq(barangays.municipalityId, context.municipalityId));
      expect(Number(population!.total)).toBe(POPULATION[index]);
      expect(Number(units[0]!.total)).toBe(BARANGAYS);
    }
  });

  it("measures list, search, active/archive and selective date/age filters with page and total plans", async () => {
    const context = contexts[0]!;
    for (const [label, query] of [
      ["registry.list", QUERY],
      ["registry.search", { ...QUERY, q: "santos" }],
      ["registry.active", { ...QUERY, status: "ACTIVE" as const }],
      ["registry.archived", { ...QUERY, status: "ARCHIVED" as const }],
      ["registry.seniors", { ...QUERY, ageGroup: "SENIOR" as const }],
      ["registry.registered", { ...QUERY, registeredFrom: WINDOW.from, registeredTo: WINDOW.to }],
      ["registry.updated", { ...QUERY, updatedFrom: WINDOW.from, updatedTo: WINDOW.to }],
    ] as const) await measure(label, () => listResidents(context, db, query, BASIS));
    await measure("registry.barangay", () => listResidents(contexts[2]!, db, QUERY, BASIS));
    const total = await dashboard.countResidentsInCirculation(context, db);
    expect(total).toBeGreaterThan(POPULATION[0] * 0.9);
    expect(total).toBeLessThan(POPULATION[0]);
    expect((await listResidents(context, db, QUERY, BASIS)).total).toBe(total);
  });

  it("captures every municipal and barangay dashboard aggregate", async () => {
    for (const [scope, context] of [["municipal", contexts[0]!], ["barangay", contexts[2]!]] as const) {
      const reads: Record<string, () => Promise<unknown>> = {
        total: () => dashboard.countResidentsInCirculation(context, db),
        archived: () => dashboard.countArchivedResidents(context, db),
        ageGroups: () => dashboard.countResidentsByAgeGroup(context, db, BASIS),
        sex: () => dashboard.countResidentsBySex(context, db),
        civilStatus: () => dashboard.countResidentsByCivilStatus(context, db),
        activeBarangays: () => dashboard.countActiveBarangays(context, db),
        byBarangay: () => dashboard.residentsByBarangay(context, db),
        registrations: () => dashboard.countResidentsRegisteredWithin(context, db, WINDOW),
        modifications: () => dashboard.countResidentsUpdatedWithin(context, db, WINDOW),
        duplicates: () => countPendingDuplicateCandidates(context, db),
      };
      if (scope === "barangay") reads.puroks = () => dashboard.residentsByPurok(context, db);
      for (const [name, run] of Object.entries(reads)) await measure(`dashboard.${scope}.${name}`, run);
    }
  });

  it("captures all ten reports under both scopes, including the unproven age-by-barangay aggregate", async () => {
    for (const [scope, context] of [["municipal", contexts[0]!], ["barangay", contexts[2]!]] as const) {
      const reads: Record<(typeof reports.REPORT_KEYS)[number], () => Promise<unknown>> = {
        "residents-by-barangay": () => reports.residentsByBarangayReport(context, db, REPORT_QUERY),
        "minors-by-barangay": () => reports.minorsByBarangayReport(context, db, BASIS, REPORT_QUERY),
        "senior-citizens-by-barangay": () => reports.seniorCitizensByBarangayReport(context, db, BASIS, REPORT_QUERY),
        "residents-by-age-group": () => dashboard.countResidentsByAgeGroup(context, db, BASIS),
        "residents-by-sex": () => dashboard.countResidentsBySex(context, db),
        "residents-by-civil-status": () => dashboard.countResidentsByCivilStatus(context, db),
        "recently-registered": () => reports.recentlyRegisteredReport(context, db, reports.reportWindowQuery.parse(WINDOW)),
        "recently-modified": () => reports.recentlyModifiedReport(context, db, reports.reportWindowQuery.parse(WINDOW)),
        "potential-duplicates": () => reports.potentialDuplicatesReport(context, db, reports.potentialDuplicatesQuery.parse({})),
        "data-quality-issues": () => reports.dataQualityIssuesReport(context, db, REPORT_QUERY, SCALE_AS_OF),
      };
      expect(Object.keys(reads).sort()).toEqual([...reports.REPORT_KEYS].sort());
      for (const [name, run] of Object.entries(reads)) await measure(`report.${scope}.${name}`, run);
    }
  });

  it("counts then streams whole, filtered and term-search exports, with first/middle/last cursor plans and CSV bytes", async () => {
    const context = contexts[0]!;
    for (const [label, query] of [["whole", QUERY], ["filtered", { ...QUERY, sex: "FEMALE" as const, status: "ACTIVE" as const }], ["search", { ...QUERY, q: "santos" }]] as const) {
      await measure(`export.${label}.count`, () => countResidentExport(context, db, query, BASIS));
      const expected = await countResidentExport(context, db, query, BASIS);
      const start = performance.now();
      let rows = 0;
      let bytes = 0;
      let firstByteMs = 0;
      const memoryBefore = process.memoryUsage().rss;
      let peakRss = memoryBefore;
      const captured = await statementsDuring(db, async () => {
        const reader = residentExportCsvStream(streamResidentExport(context, db, query, BASIS), { columns: reports.residentExportColumns(context), basis: BASIS }).getReader();
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          if (rows === 0) firstByteMs = performance.now() - start;
          bytes += next.value.byteLength;
          rows += 1;
          if (rows % 1000 === 0) peakRss = Math.max(peakRss, process.memoryUsage().rss);
        }
      });
      const totalMs = performance.now() - start;
      expect(rows - 1).toBe(expected);
      expect(expected).toBeGreaterThan(1000);
      const pages = captured.statements;
      const indices = [...new Set([0, Math.floor(pages.length / 2), pages.length - 1])];
      plans[`export.${label}.stream`] = [];
      for (const index of indices) plans[`export.${label}.stream`]!.push(await explain(db, pages[index]!));
      results[`export.${label}.stream`] = { rows: expected, bytes, statements: pages.length, sampledPages: indices, firstByteMs, totalMs, rssBeforeBytes: memoryBefore, sampledPeakRssBytes: peakRss, note: "RSS is sampled and includes V8/driver state, not a bounded-memory proof; header arrives before row query" };
      console.info(`export.${label}.stream`, results[`export.${label}.stream`]);
    }
  });

  it("loads real pooled read paths concurrently while observing real OpenFeature cache latency and SQL", async () => {
    // Every request gets a new context identity: request memo hits must not masquerade as TTL hits.
    for (const concurrency of [1, 10, 25]) {
      featureFlagRowCache.clear();
      poolPeak = { total: 0, waiting: 0, active: 0 };
      const requestSamples: number[] = [];
      const flagSamples: number[] = [];
      let completed = 0;
      let errors = 0;
      const errorMessages: string[] = [];
      const started = performance.now();
      const captured = await statementsDuring(db, async () => {
        await Promise.all(Array.from({ length: concurrency }, async (_, worker) => {
          for (let n = 0; n < 20; n += 1) {
            const tenant = (worker + n) % 2;
            const context = { ...contexts[tenant]!, correlationId: `scale-${concurrency}-${worker}-${n}` };
            const requestStart = performance.now();
            try {
              const flagStart = performance.now();
              const flag = await evaluateFeatureFlag(context, "advanced_reports");
              flagSamples.push(performance.now() - flagStart);
              expect(flag.enabled).toBe(tenant === 0);
              const work = n % 4;
              const read = work === 0 ? listResidents(context, db, QUERY, BASIS) : work === 1 ? listResidents(context, db, { ...QUERY, q: "santos" }, BASIS) : work === 2 ? dashboard.countResidentsByAgeGroup(context, db, BASIS) : reports.minorsByBarangayReport(context, db, BASIS, REPORT_QUERY);
              observePool();
              await read;
              completed += 1;
            } catch (cause) {
              errors += 1;
              errorMessages.push(String(cause));
            } finally {
              requestSamples.push(performance.now() - requestStart);
              observePool();
            }
          }
        }));
      });
      const elapsedMs = performance.now() - started;
      const cache = featureFlagRowCache.stats();
      const storeQueries = captured.statements.filter((statement) => statement.text.includes('from "feature_flags"')).length;
      results[`load.${concurrency}`] = { concurrency, completed, errors, errorMessages, elapsedMs, requestsPerSecond: completed / (elapsedMs / 1000), request: percentiles(requestSamples), flag: percentiles(flagSamples), cache, cacheHitRate: cache.hits / (cache.hits + cache.misses), storeQueries, poolPeak, poolMax: 10, note: "Closed-loop workers, no think time, 20 iterations each; single process. pg.Pool to direct local PostgreSQL, NOT PgBouncer/Neon HTTP or full HTTP/API renders." };
      console.info(`load.${concurrency}`, results[`load.${concurrency}`]);
      expect(errors, errorMessages.join("\n")).toBe(0);
      expect(completed).toBe(concurrency * 20);
      expect(cache.misses).toBeGreaterThanOrEqual(2);
      expect(storeQueries).toBe(cache.misses);
      expect(cache.hits).toBeGreaterThan(0);
      expect(poolPeak.total).toBeLessThanOrEqual(10);
    }
  });
});
