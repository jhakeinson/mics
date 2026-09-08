import type { Metadata } from "next";

import { DESIGN_TOKEN_LINES, DESIGN_TOKEN_PAIRS } from "@/modules/branding/tokens";

import { Showcase } from "./showcase";

export const metadata: Metadata = {
  title: "Design tokens · MICS",
  description: "The platform theme and the base component set it colours.",
};

/**
 * A stand-in for a municipality's branding, applied the way §64.1 requires:
 * as custom properties on a wrapping element, emitted during server rendering
 * so there is no flash of the platform theme.
 *
 * Phase 3 replaces the literal values with a tenant's validated, converted
 * palette. The mechanism below is the whole of what it has to do.
 */
const SAMPLE_TENANT_TOKENS: React.CSSProperties = {
  "--primary": "oklch(0.52 0.15 152)",
  "--primary-foreground": "oklch(0.985 0.01 150)",
  "--secondary": "oklch(0.95 0.03 150)",
  "--secondary-foreground": "oklch(0.3 0.06 155)",
  "--accent": "oklch(0.9 0.07 145)",
  "--accent-foreground": "oklch(0.3 0.08 150)",
  "--muted": "oklch(0.96 0.01 150)",
  "--muted-foreground": "oklch(0.52 0.03 155)",
  "--border": "oklch(0.89 0.02 150)",
  "--input": "oklch(0.89 0.02 150)",
  "--ring": "oklch(0.52 0.15 152)",
} as React.CSSProperties;

const TOKEN_NAMES = [
  ...DESIGN_TOKEN_PAIRS.flatMap(({ surface, foreground }) => [surface, foreground]),
  ...DESIGN_TOKEN_LINES,
];

function TokenSwatches() {
  return (
    <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
      {TOKEN_NAMES.map((token) => (
        <li key={token} className="flex items-center gap-2 text-xs">
          <span
            aria-hidden
            className="size-6 shrink-0 rounded-md border"
            style={{ background: `var(--${token})` }}
          />
          <code className="truncate text-muted-foreground">--{token}</code>
        </li>
      ))}
    </ul>
  );
}

export default function DesignTokensPage() {
  return (
    <main className="mx-auto flex w-full max-w-5xl flex-col gap-10 px-6 py-12">
      <header className="flex flex-col gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">Design tokens</h1>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Every colour below resolves through a custom property. The second copy of the same
          markup differs only by an override on its wrapper — no component is aware of it.
        </p>
      </header>

      <section className="flex flex-col gap-4">
        <h2 className="text-lg font-medium">Platform theme</h2>
        <TokenSwatches />
        <Showcase />
      </section>

      <section className="flex flex-col gap-4" style={SAMPLE_TENANT_TOKENS}>
        <h2 className="text-lg font-medium">A tenant override on this wrapper</h2>
        <TokenSwatches />
        <Showcase />
      </section>
    </main>
  );
}
