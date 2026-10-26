import { loadTestEnv } from "../../env";

/** Shell endpoints must survive dotenv's override before any migration or truncate.
 * This deliberately refuses the shared integration DB as well as every hosted DB. */
export function loadProductionScaleEnvironment(): void {
  const explicit = {
    DATABASE_URL: process.env.DATABASE_URL,
    DATABASE_URL_UNPOOLED: process.env.DATABASE_URL_UNPOOLED,
    TEST_DATABASE_URL: process.env.TEST_DATABASE_URL,
  };
  for (const [key, value] of Object.entries(explicit)) {
    if (!value) throw new Error(`${key} must explicitly name the isolated local scale database`);
    const url = new URL(value);
    if (
      !["postgres:", "postgresql:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1"].includes(url.hostname) ||
      url.port !== "5434" ||
      url.pathname !== "/mics_test_phase12_scale"
    ) {
      throw new Error(`${key} must target localhost:5434/mics_test_phase12_scale; refusing migration/seed`);
    }
  }
  if (new Set(Object.values(explicit)).size !== 1) {
    throw new Error("Scale read, migration and test endpoints must be the same isolated database");
  }
  loadTestEnv();
  Object.assign(process.env, explicit);
  // A real cross-request cache is the subject of this exercise, not .env.test's disabled one.
  process.env.FEATURE_FLAG_CACHE_TTL_MS = "30000";
  process.env.FEATURE_FLAG_ENVIRONMENT = "test";
}
