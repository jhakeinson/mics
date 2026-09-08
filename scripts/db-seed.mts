/**
 * Idempotent database seed (`pnpm db:seed`). Safe to re-run: see `seed` in
 * src/db/seed.ts for what "unchanged" means.
 *
 * Runs over DATABASE_URL_UNPOOLED with `node-postgres`, because the seed grows
 * into multi-statement transactions as later phases add their rows and neither
 * the pooler nor the `neon-http` driver can carry one (CODING_STANDARDS 4.3,
 * 4.4). There is deliberately no fallback to the pooled URL.
 */
import { closeClient, createClient } from "@/db/client";
import { seed } from "@/db/seed";
import { serverEnv } from "@/lib/env";

const db = createClient(serverEnv().DATABASE_URL_UNPOOLED, {
  driver: "node-postgres",
});

try {
  const result = await seed(db);

  for (const [table, counts] of Object.entries(result)) {
    console.log(`${table}: ${counts.inserted} inserted, ${counts.unchanged} unchanged`);
  }
} finally {
  await closeClient(db);
}
