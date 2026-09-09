import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * A `"use client"` file may not reach the server's half of the application.
 *
 * This is not a style rule. A module barrel like `@/modules/municipalities`
 * re-exports its repository and its provisioning, which import `@/db/client`,
 * which imports `pg` — so one convenient import in a form component pulls the
 * database driver into the browser bundle and `pnpm build` fails with a
 * module-not-found for `fs`. That is exactly how it failed once: three client
 * components on the municipality register imported zod schemas from the
 * module's barrel rather than from `./contract`, which is pure zod.
 *
 * `pnpm build` catches it, but the build is not in the pull-request gate
 * (`.github/workflows/ci.yml` runs lint, typecheck and the unit and
 * integration projects), and `pnpm dev` compiles a page lazily and can stay
 * quiet. So the boundary is pinned here, in the project that runs on every
 * pull request, where the failure names the offending file and the reason.
 *
 * Client code that needs a shape a server module defines should import the
 * narrow, dependency-free file that defines it — a `contract.ts` of zod
 * schemas and types — or take it as a prop.
 */

const SOURCE_ROOT = join(process.cwd(), "src");

/**
 * Import specifiers a client component must not reach, and why.
 *
 * Module barrels are matched as the bare directory specifier only, so
 * `@/modules/municipalities/contract` stays allowed while
 * `@/modules/municipalities` does not: the point is to send client code at the
 * leaf that holds what it needs instead of the surface that holds everything.
 */
const SERVER_ONLY_IMPORTS: readonly { readonly pattern: RegExp; readonly reason: string }[] = [
  {
    pattern: /from "@\/db\/[^"]*"/,
    reason: "the database client, and through it the pg driver",
  },
  {
    pattern: /from "@\/modules\/[a-z-]+"/,
    reason: "a module barrel, which re-exports repositories and the database with them",
  },
  {
    pattern: /from "@\/lib\/logging\/server"/,
    reason: "the server logger, which reads the server environment",
  },
  {
    pattern: /from "@\/lib\/api\/server-fetch"/,
    reason: "the server-side fetch, which resolves the request context",
  },
  {
    pattern: /from "@clerk\/nextjs\/server"/,
    reason: "Clerk's server SDK",
  },
];

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      return sourceFiles(path);
    }

    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/** The `"use client"` directive, which is only a directive at the top. */
function isClientModule(source: string): boolean {
  return /^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*["']use client["']/.test(source);
}

const clientFiles = sourceFiles(SOURCE_ROOT)
  .map((file) => ({
    path: relative(process.cwd(), file),
    source: readFileSync(file, "utf8"),
  }))
  .filter(({ source }) => isClientModule(source));

describe("a client component", () => {
  it("exists, so this suite is not vacuously passing", () => {
    expect(clientFiles.length).toBeGreaterThan(0);
  });

  it.each(SERVER_ONLY_IMPORTS.map(({ pattern, reason }) => [reason, pattern.source]))(
    "never imports %s",
    (_reason, source) => {
      const pattern = new RegExp(source);
      const offenders = clientFiles
        .filter((file) => pattern.test(file.source))
        .map((file) => file.path);

      expect(offenders).toEqual([]);
    },
  );
});
