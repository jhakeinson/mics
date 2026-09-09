import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Reading the token contract out of the stylesheet that publishes it.
 *
 * Two suites ask about `src/app/globals.css`: the unit project checks the
 * contract's shape (every token declared, in oklch, with a legible
 * foreground), and the browser suite compares a declared value with the colour
 * Chromium paints. Copying either the value or the parser into a test would
 * let it pass forever while the stylesheet drifted.
 *
 * Resolved from the working directory rather than from this module: Vitest
 * loads it as ESM and Playwright transpiles its importer to CommonJS, so
 * neither `import.meta.url` nor `__dirname` works in both. Both runners start
 * at the repository root.
 */
const STYLESHEET_PATH = "src/app/globals.css";

let cached: string | undefined;

function stylesheet(): string {
  if (cached === undefined) {
    cached = readFileSync(join(process.cwd(), STYLESHEET_PATH), "utf8");
  }

  return cached;
}

/** The stylesheet itself, for a question the helpers below do not answer. */
export function stylesheetSource(): string {
  return stylesheet();
}

/** The declarations inside one top-level rule, e.g. `:root` or `@theme inline`. */
export function tokenBlock(selector: string): string | undefined {
  const source = stylesheet();
  const start = source.indexOf(`${selector} {`);

  return start === -1 ? undefined : source.slice(start, source.indexOf("\n}", start));
}

/** The value `selector` declares for `--token`, e.g. `oklch(1 0 0)`. */
export function declaredToken(selector: string, token: string): string | undefined {
  const block = tokenBlock(selector);

  return block === undefined
    ? undefined
    : new RegExp(`^\\s*--${token}:\\s*(.+);$`, "m").exec(block)?.[1]?.trim();
}
