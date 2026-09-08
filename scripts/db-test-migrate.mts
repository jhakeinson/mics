/**
 * Applies the committed migrations to the test database (`pnpm db:test:migrate`).
 *
 * It goes through `migrateTestDb`, the same helper `tests/global-setup.ts`
 * uses, so the schema CI migrates and the schema the suite asserts against
 * cannot drift. That also means it resolves TEST_DATABASE_URL and only
 * TEST_DATABASE_URL: `pnpm db:migrate` reads DATABASE_URL_UNPOOLED, which on a
 * developer machine is the Neon dev branch, and migrating that from a script
 * named `db:test:*` would be a nasty surprise.
 */
import { loadTestEnv } from "../tests/env";

loadTestEnv();

// Imported after the env is loaded: `@/db/client` reads DATABASE_URL at module
// scope.
const { migrateTestDb } = await import("../tests/helpers/migrate");

await migrateTestDb();

console.log(`migrated ${new URL(process.env.TEST_DATABASE_URL!).pathname.slice(1)}`);
