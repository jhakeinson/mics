import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/** Issue #13 is deliberately separate from both CI and the historic 10k baselines. */
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    name: "production-scale",
    environment: "node",
    include: ["tests/scale/production-scale.test.ts"],
    setupFiles: ["./tests/scale/production-setup.ts"],
    globalSetup: ["./tests/scale/production-global-setup.ts"],
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 1_200_000,
    disableConsoleIntercept: true,
  },
});
