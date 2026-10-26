# Phase 12 dependency and configuration review

Issue #13, PRD §§73, 79–81, 85–86. This is a repository review, not an external
penetration test or legal approval. Re-run the commands at release time; advisory
status changes independently of this commit.

## Dependency findings and remediation

The first `pnpm audit --json` on 2026-10-27 reported **4 critical, 16 high,
26 moderate and 4 low findings**, including runtime Next.js vulnerabilities.
These counts are advisory findings, not 50 distinct exploitable application paths.

- Next.js and its ESLint configuration move together from 16.3.4 to 16.4.3.
- Vitest and coverage move together to 5.0.5; Zod to 4.6.7.
- Compatible direct/transitive updates refresh Clerk, Neon, Drizzle, Vercel Blob,
  Playwright and the developer toolchain. The lockfile records exact resolution.
- Three scoped overrides close upstream-pinned vulnerabilities: the old
  esbuild-kit toolchain's esbuild, Vite 8 before 8.2.4, and Vercel CLI config's
  Zod. They are not audit exemptions. Re-run migration/tooling and test gates
  before removing or changing them. The old esbuild-kit packages remain
  deprecated upstream; do not expose any development server publicly.

After resolution, **`pnpm audit --json` exits 0 with zero vulnerabilities**.
This is a point-in-time registry result, not a guarantee against unknown flaws.
Use both `pnpm audit` and `pnpm audit --prod` in release evidence. Do not use
`audit --fix` unreviewed: a major transitive API change can break a security gate
while apparently improving its report.

## Configuration decisions

- The server no longer advertises `X-Powered-By`. All routes receive
  `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, and a restrictive unused-device permissions
  policy. CSP denies framing, objects and foreign base URLs.
- This is **not** a nonce-based `script-src` CSP. A strict script policy must be
  validated against Clerk authentication and React streaming before enforcement;
  a broken sign-in is not hardening. The present policy does not claim XSS
  prevention. TLS/HSTS, trusted reverse proxy header rewriting, rate limits and
  provider perimeter controls remain deployment checks.
- `x-forwarded-host` is part of the trusted ingress contract. The hosting proxy
  must overwrite it, not append or pass a client value through; do not expose a
  direct origin that bypasses this contract. Server authorization still resolves
  the resulting tenant and verifies organization membership; no hostname is a
  substitute for a permission or a scope.
- Application-owned `x-mics-*` and correlation headers are sanitized at ingress.
  A client may not choose the request's authoritative correlation identifier.
- Feature flags remain server-evaluated capabilities, never permissions. The
  authenticated browser attack exercises local/session storage, cookies, query
  parameters and a direct advanced-report API call.
- Remove unused `SENTRY_DSN` and `SENTRY_AUTH_TOKEN` from templates/local config.
  There is no logging-vendor adoption. INFO JSON logging supplies completion,
  latency and flag evaluation/cache evidence; setting `LOG_LEVEL=warn` discards
  the denominator needed for error/hit-rate calculations.
- Never load real provider tokens into secretless CI. Domain activation with a
  no-op provider is a local test, not a production activation proof. Explicit
  production identity and real project credentials are release gates.
- A production database role must not have schema ownership, broad migration
  privileges or write access to audit history beyond INSERT. Verify actual role
  ACLs after applying migrations; the migration user's ACL is not another role's.

## Repeatable verification

```bash
pnpm install --frozen-lockfile
pnpm audit
pnpm audit --prod
pnpm lint
pnpm typecheck
pnpm test:run
pnpm build
# Verify current dev actors, memberships, active mirrors and scopes first:
pnpm test:e2e:preflight
# Serialize authenticated specs: they change flags and scope during fixtures.
pnpm test:e2e --workers=1
```

Use the production build for final browser evidence, not only `next dev`.
A run that skips authenticated specs is a public-page smoke test, not §78's
complete journey proof. See the [browser runbook](<e2e.md>),
[observability runbook](<observability.md>) and
[deployment checklist](<production-deployment.md>) for the environment-specific
gates this review cannot attest.
