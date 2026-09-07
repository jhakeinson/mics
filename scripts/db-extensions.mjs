/**
 * Installs the Postgres extensions the MICS schema depends on.
 *
 * The docker-compose container gets these from docker/postgres/init, but a
 * Neon branch does not, and a branch created before the first migration has
 * none. Run this against a fresh branch:
 *
 *   node scripts/db-extensions.mjs                 # DATABASE_URL from .env
 *   node scripts/db-extensions.mjs "postgres://…"  # explicit target
 *
 * Once the first Drizzle migration exists it should carry the same
 * CREATE EXTENSION statements, and this script becomes a bootstrap convenience.
 */
import { config } from "dotenv";
import { Client } from "pg";

config({ path: ".env", quiet: true });

const EXTENSIONS = ["pg_trgm", "unaccent"];

const target = process.argv[2] ?? process.env.DATABASE_URL;

if (!target) {
  console.error("No target: pass a connection string or set DATABASE_URL.");
  process.exit(1);
}

const client = new Client({ connectionString: target });
await client.connect();

for (const extension of EXTENSIONS) {
  await client.query(`CREATE EXTENSION IF NOT EXISTS ${extension}`);
}

const { rows } = await client.query(
  "select extname from pg_extension where extname = any($1) order by extname",
  [EXTENSIONS],
);

const host = new URL(target).host;
console.log(`${host}: ${rows.map((row) => row.extname).join(", ") || "none"}`);

await client.end();
