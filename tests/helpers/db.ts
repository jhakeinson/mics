import { closeClient, createClient } from "@/db/client";

function testConnectionString(): string {
  const connectionString = process.env.TEST_DATABASE_URL;

  if (!connectionString) {
    throw new Error(
      "TEST_DATABASE_URL is not set. Populate .env.test.local — see .env.example.",
    );
  }

  return connectionString;
}

/**
 * Tests always use `node-postgres`, never `neon-http`.
 *
 * The HTTP driver cannot open a transaction, and transactional behaviour is
 * exactly what the integration suite has to assert (PRD §84). TEST_DATABASE_URL
 * therefore points at the branch's direct endpoint, not the pooler.
 */
export function testDb() {
  return createClient(testConnectionString(), { driver: "node-postgres" });
}

/**
 * The same server, a different database. Only the migration suite needs it: it
 * builds the schema in a scratch database to prove the committed SQL still
 * reaches it from empty.
 */
export function testDbNamed(database: string) {
  const url = new URL(testConnectionString());
  url.pathname = `/${database}`;

  return createClient(url.toString(), { driver: "node-postgres" });
}

/** This worktree's own database name, which scratch names are derived from. */
export function testDatabaseName(): string {
  return new URL(testConnectionString()).pathname.slice(1);
}

export { closeClient };
