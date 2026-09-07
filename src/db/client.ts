import { neon } from "@neondatabase/serverless";
import { drizzle as drizzleNeon } from "drizzle-orm/neon-http";
import { drizzle as drizzleNodePostgres } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "./schema";

/**
 * Runtime uses Neon over HTTP; tests run against the local Postgres container,
 * which needs the node-postgres driver. Both expose the same Drizzle API, so
 * callers never branch on the environment.
 */
function createClient(connectionString: string) {
  if (connectionString.includes("neon.tech")) {
    return drizzleNeon({ client: neon(connectionString), schema });
  }

  return drizzleNodePostgres({ client: new Pool({ connectionString }), schema });
}

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error("DATABASE_URL is not set");
}

export const db = createClient(connectionString);
export { createClient, schema };
export type Database = ReturnType<typeof createClient>;

/**
 * Releases the driver's connections. node-postgres holds a pool that keeps the
 * process alive; the Neon HTTP driver holds nothing and is a no-op here.
 */
export async function closeClient(client: Database): Promise<void> {
  const driver = client.$client as { end?: () => Promise<void> };

  await driver.end?.();
}
