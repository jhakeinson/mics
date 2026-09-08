import { config } from "dotenv";

/**
 * Later files win. .env.test is gitignored and holds the test credentials;
 * copy it from .env.test.example. .env.test.local stays supported so CI can
 * override the database with an ephemeral Neon branch.
 *
 * Loaded from both `setupFiles` and `globalSetup`: Vitest runs them in
 * separate contexts, so neither inherits the other's environment.
 */
export function loadTestEnv(): void {
  config({ path: ".env", quiet: true });
  config({ path: ".env.test", override: true, quiet: true });
  config({ path: ".env.test.local", override: true, quiet: true });
}
