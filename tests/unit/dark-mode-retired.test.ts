import { readFileSync, readdirSync, statSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { stylesheetSource, tokenBlock } from "../helpers/design-tokens-css";

const sourceDirectory = fileURLToPath(new URL("../../src", import.meta.url));
const packageJsonPath = fileURLToPath(new URL("../../package.json", import.meta.url));

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = `${directory}/${entry}`;

    if (statSync(path).isDirectory()) {
      return sourceFiles(path);
    }

    return /\.(?:ts|tsx|css)$/.test(entry) ? [path] : [];
  });
}

// `src` is what Tailwind scans, so it is also the only place a `dark:` utility
// reaches a stylesheet from.
const files = sourceFiles(sourceDirectory).map(
  (path) => [relative(sourceDirectory, path), readFileSync(path, "utf8")] as const,
);

/**
 * A pinned assertion, in the sense of CODING_STANDARDS 8.5: the application has
 * exactly one theme, and this suite fails the moment a second one starts to
 * grow back.
 *
 * `shadcn init` ships dark-mode scaffolding — a `.dark` token block, a `dark`
 * custom variant, `next-themes`, and `dark:` utilities inside the owned
 * components. Nothing ever set `.dark`, so all of it was dead. Removing the
 * custom variant is what makes the utilities dangerous rather than merely dead:
 * Tailwind's built-in `dark` variant is `@media (prefers-color-scheme: dark)`,
 * so a leftover `dark:bg-input/30` would fire on an operating system set to
 * dark while the tokens stayed light — half a theme, on a portal whose whole
 * point is showing one municipality's branding correctly (§17.2, §64.1).
 *
 * Dark mode returns as a deliberate feature, with a provider, a toggle, and a
 * dark half of the token contract. Until then, deleting these assertions is the
 * decision that reintroduces it.
 */
describe("dark mode is retired, not half-built", () => {
  it("has source files to check", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it("declares the platform theme once", () => {
    expect(tokenBlock(":root")).toBeDefined();
    expect(stylesheetSource()).not.toMatch(/\.dark\b/);
  });

  // Both spellings of a variant declaration, and the media query Tailwind's
  // own `dark` variant expands to, so a second theme cannot arrive by any of
  // the three routes.
  it("registers no dark variant", () => {
    expect(stylesheetSource()).not.toMatch(/@(?:custom-)?variant\s+dark\b/);
    expect(stylesheetSource()).not.toMatch(/prefers-color-scheme/);
  });

  it.each(files)("%s carries no dark mode", (_name, source) => {
    expect(source).not.toMatch(/\bdark:/);
    expect(source).not.toContain("next-themes");
  });

  it("does not depend on next-themes", () => {
    const manifest = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };

    expect({ ...manifest.dependencies, ...manifest.devDependencies }).not.toHaveProperty(
      "next-themes",
    );
  });
});
