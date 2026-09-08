import { loadTestEnv } from "./env";

/**
 * The test database reaches its schema the same way Neon does — by applying the
 * committed migrations, not by pushing the schema. Drift between the two is
 * exactly the failure this suite exists to catch.
 */
export default async function setup(): Promise<void> {
  loadTestEnv();

  // Imported after the env is loaded: `@/db/client` reads DATABASE_URL at
  // module scope, and `globalSetup` does not inherit `setupFiles`' environment.
  const { migrateTestDb } = await import("./helpers/migrate");

  await migrateTestDb();
}
