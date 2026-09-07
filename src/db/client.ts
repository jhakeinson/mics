import { neon } from "@neondatabase/serverless";
import { drizzle as drizzleNeon } from "drizzle-orm/neon-http";
import { drizzle as drizzleNodePostgres } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "./schema";

/**
 * `neon-http` is the right default on Vercel: one round trip per query, no
 * connection to keep alive. It cannot open a transaction, though, so anything
 * needing atomicity (PRD §84) must use `node-postgres` over a direct endpoint.
 */
export type DriverKind = "neon-http" | "node-postgres";

export type ClientOptions = {
  driver?: DriverKind;
};

/** Neon's HTTP endpoint is only available on neon.tech hosts. */
function defaultDriver(connectionString: string): DriverKind {
  return connectionString.includes("neon.tech") ? "neon-http" : "node-postgres";
}

function createClient(connectionString: string, options: ClientOptions = {}) {
  const driver = options.driver ?? defaultDriver(connectionString);

  if (driver === "neon-http") {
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
