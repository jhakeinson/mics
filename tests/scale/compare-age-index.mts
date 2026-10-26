import { readFile, writeFile } from "node:fs/promises";

import { sql } from "drizzle-orm";

import { loadProductionScaleEnvironment } from "./helpers/production-environment";
import { explain, type CapturedStatement } from "./helpers/query-plan";

loadProductionScaleEnvironment();
const { db, closeClient } = await import("@/db/client");
const evidencePath = "docs/runbooks/phase12-scale-results.json";
const evidence = JSON.parse(await readFile(evidencePath, "utf8"));
const labels = ["report.municipal.minors-by-barangay", "report.barangay.minors-by-barangay", "dashboard.municipal.byBarangay", "dashboard.barangay.total", "registry.list"];
const before: Record<string, unknown[]> = {};
const after: Record<string, unknown[]> = {};

try {
  // Only the guarded, isolated fixture DB is allowed. Reset this one secondary
  // index so the comparison remains repeatable after its migration is installed.
  await db.execute(sql`drop index if exists residents_scoped_birth_date_in_circulation_idx`);
  // The database must still be the exact populated dataset the evidence names.
  for (const label of labels) {
    before[label] = [];
    for (const plan of evidence.plans[label]) {
      before[label]!.push(await explain(db, plan.statement as CapturedStatement));
    }
  }
  await db.execute(sql`create index residents_scoped_birth_date_in_circulation_idx on residents (municipality_id, barangay_id, date_of_birth) where deleted_at is null and status not in ('MERGED')`);
  await db.execute(sql`vacuum analyze residents`);
  for (const label of labels) {
    after[label] = [];
    for (const plan of evidence.plans[label]) {
      after[label]!.push(await explain(db, plan.statement as CapturedStatement));
    }
  }
  const size = await db.execute(sql`select pg_size_pretty(pg_relation_size('residents_scoped_birth_date_in_circulation_idx')) as size`);
  evidence.indexExperiment = { measuredAt: new Date().toISOString(), index: "residents_scoped_birth_date_in_circulation_idx", size: size.rows, before, after };
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2) + "\n");
  for (const label of labels) console.info(label, JSON.stringify({ before: before[label], after: after[label] }));
} finally {
  await closeClient(db);
}
