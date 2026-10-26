import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /*
    `next dev` refuses its own dev resources — the HMR socket, the dev overlay —
    to any origin but `localhost` and `**.localhost`. A tenant's *custom* domain
    cannot be a `.localhost` name (`resolveHostname` would classify it as a
    platform subdomain), so the browser suite reaches the seeded one under
    `.test` instead (`DEMO_CUSTOM_DOMAIN` in `src/db/seed.ts`, #142), and this
    lets a development server answer it the way it answers the subdomains.

    `.test` is reserved by RFC 2606 and never delegated, so no real origin can
    match this. It has no effect on a production build: the option only exists
    for the development server.
  */
  allowedDevOrigins: ["**.test"],
  poweredByHeader: false,
  // §73/§80: tenant records must not be framed by another site, sniffed as
  // executable content, or leak their URL in outbound requests. The CSP here
  // intentionally does not claim script-src protection: Clerk and React's
  // streamed scripts need a nonce-based policy validated against live sign-in.
  headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "no-referrer" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), payment=()",
          },
          {
            key: "Content-Security-Policy",
            value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
