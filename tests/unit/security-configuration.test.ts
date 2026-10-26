import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import nextConfig from "../../next.config";

describe("Phase 12 deployment security baseline", () => {
  it("denies framing and MIME sniffing without disabling live Clerk scripts", async () => {
    const rules = await nextConfig.headers!();
    const allRoutes = rules.find((rule) => rule.source === "/:path*");
    expect(allRoutes).toBeDefined();
    const headers = Object.fromEntries(allRoutes!.headers.map(({ key, value }) => [key, value]));
    expect(headers).toEqual({
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
      "Content-Security-Policy": "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
    });
    expect(nextConfig.poweredByHeader).toBe(false);
  });

  it("does not carry an unused logging vendor credential in deployment templates", () => {
    for (const file of [".env.example", ".env.test.example"]) {
      const template = readFileSync(file, "utf8");
      expect(template).not.toMatch(/^SENTRY_(?:DSN|AUTH_TOKEN)=/m);
    }
  });
});
