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
};

export default nextConfig;
