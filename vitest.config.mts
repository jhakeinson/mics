import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const alias = {
  "@": fileURLToPath(new URL("./src", import.meta.url)),
};

export default defineConfig({
  resolve: { alias },
  test: {
    // Two projects so the unit suite can run without a database. CI runs it in
    // a job that has no Postgres service; only `integration` pays for one.
    projects: [
      {
        resolve: { alias },
        test: {
          name: "unit",
          environment: "node",
          include: ["tests/unit/**/*.test.{ts,tsx}"],
          // No `setupFiles`: the unit project reads no environment, and the CI
          // job that runs it has none to read. Leaving `loadTestEnv` in would
          // let a test pass locally off `.env` and fail there.
        },
      },
      {
        resolve: { alias },
        test: {
          name: "integration",
          environment: "node",
          include: ["tests/integration/**/*.test.ts"],
          setupFiles: ["./tests/setup.ts"],
          // Applies the committed migrations before the suite runs.
          globalSetup: ["./tests/global-setup.ts"],
          // Integration tests share one database; truncation between files
          // would race.
          fileParallelism: false,
        },
      },
    ],
  },
});
