import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Playwright's own output. Both are gitignored, but a local `pnpm
    // test:e2e` leaves them in the working tree and the report bundles
    // minified vendor JavaScript, which lints as thousands of findings in
    // somebody else's code.
    "playwright-report/**",
    "test-results/**",
  ]),
  {
    // A Playwright fixture takes a `use` callback and calls it. The React
    // rule sees a bare `use(...)` and reads it as the React hook of the same
    // name, which cannot exist in a Node test file.
    files: ["tests/e2e/**/*.ts", "playwright.config.ts"],
    rules: { "react-hooks/rules-of-hooks": "off" },
  },
]);

export default eslintConfig;
