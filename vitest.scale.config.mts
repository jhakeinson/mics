import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const alias = {
  "@": fileURLToPath(new URL("./src", import.meta.url)),
};

/**
 * The scale proof's own configuration — **deliberately not a project in
 * `vitest.config.mts`** (#80, PRD §82, §83).
 *
 * A third project there would be a third project `pnpm test:run` runs, and
 * seeding ten thousand residents does not belong in the pull-request gate's
 * service container: it costs the gate seconds on every change, and a timing
 * taken on a shared CI runner is not a measurement anybody should act on. A
 * separate config file is what makes "deliberate" structural rather than a
 * convention — the default config cannot pick this suite up, because it does
 * not know it exists.
 *
 * `tests/unit/scale-suite-boundary.test.ts` asserts that from the other side,
 * and `docs/runbooks/scale-proof.md` is how to run it.
 *
 * Everything else is the integration project's setup, for the same reasons:
 * the environment comes from `.env.test` and the schema arrives by applying
 * the committed migrations rather than by pushing the schema.
 */
export default defineConfig({
  resolve: { alias },
  test: {
    name: "scale",
    environment: "node",
    include: ["tests/scale/**/*.test.ts"],
    // The destructive 450k proof requires its explicit isolated endpoint guard.
    exclude: ["tests/scale/production-scale.test.ts"],
    setupFiles: ["./tests/setup.ts"],
    globalSetup: ["./tests/global-setup.ts"],
    fileParallelism: false,
    /** Populating fifteen thousand residents and vacuuming after them is the
     * `beforeAll`, and it is slower than anything Vitest's defaults are sized
     * for. The measurements themselves are milliseconds. */
    testTimeout: 120_000,
    hookTimeout: 600_000,
    /**
     * The measured figures are the deliverable, so they are printed rather
     * than captured.
     *
     * Vitest buffers a passing file's console output and shows it only when
     * something failed, which is the opposite of what this suite is for: the
     * six plans and their execution times are what somebody changing an index
     * reads on a *green* run to see whether they moved anything. Turning the
     * interception off is what puts them on the terminal.
     */
    disableConsoleIntercept: true,
  },
});
