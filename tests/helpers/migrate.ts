import { migrate } from "drizzle-orm/node-postgres/migrator";

import { closeClient } from "@/db/client";

import { testDb } from "./db";

export const MIGRATIONS_FOLDER = "src/db/migrations";

/**
 * Applies every committed migration to the local test database. Drizzle records
 * what it has applied in `drizzle.__drizzle_migrations`, so a second run is a
 * no-op and this is safe to call on every suite start.
 */
export async function migrateTestDb(): Promise<void> {
  const db = testDb();

  try {
    await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await closeClient(db);
  }
}
