import { closeClient, createClient } from "@/db/client";

/**
 * Tests always use `node-postgres`, never `neon-http`.
 *
 * The HTTP driver cannot open a transaction, and transactional behaviour is
 * exactly what the integration suite has to assert (PRD §84). TEST_DATABASE_URL
 * therefore points at the branch's direct endpoint, not the pooler.
 */
export function testDb() {
  const connectionString = process.env.TEST_DATABASE_URL;

  if (!connectionString) {
    throw new Error(
      "TEST_DATABASE_URL is not set. Populate .env.test.local — see .env.example.",
    );
  }

  return createClient(connectionString, { driver: "node-postgres" });
}

export { closeClient };
