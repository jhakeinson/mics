# MICS — Municipal Information & Consolidation System

**MICS** is a multi-tenant web platform for Philippine municipalities and cities. Barangays maintain their own resident records while authorized municipal staff consolidate, search, analyze, and report across all barangays in their municipality.

**Live platform:** [mics.jhakeinson.com](https://mics.jhakeinson.com)

> [!NOTE]
> This project is still in active development. Features, APIs, and documentation may change.

## Features

- **Multi-tenant isolation:** Each municipality or city operates as an independent tenant resolved from the request hostname, with its own branding (name, logo, favicon, colors), platform subdomain, and DNS-verified custom domains.
- **Role- and scope-based access control:** Powered by Clerk B2B Organizations with four tenant roles (`barangay_employee`, `barangay_admin`, `municipal_employee`, `municipal_admin`) plus platform-level `super_admin`. Permissions are reconciled from [`src/lib/authorization/role-matrix.ts`](src/lib/authorization/role-matrix.ts) and barangay scope is enforced server-side.
- **Resident registry:** Register, update, search, filter, archive, and restore resident records with immutable municipality-scoped resident codes (`RES-000123`) and read-time age classifications (minor, adult, senior citizen) derived from per-municipality thresholds.
- **Duplicate detection and merging:** Normalized-name and PostgreSQL `pg_trgm` similarity scoring with per-municipality thresholds and weights, a candidate review queue, and a survivor-preserving merge flow.
- **Dashboards and reporting:** Scope-aware dashboard widgets (population summaries, age-group breakdowns, purok/sitio distribution) and municipal report exports.
- **Per-tenant feature flags:** OpenFeature backed by PostgreSQL with layered evaluation (registry default → global → municipality override → role targeting) and delegable flags for tenant self-service adoption.
- **Audit trail:** Immutable activity logging across resident, user, domain, setting, and feature-flag operations, plus per-resident change history.

## Tech Stack

| Layer | Technology |
| --- | --- |
| Application | Next.js 16 (App Router), React 19, TypeScript |
| UI & Styling | Tailwind CSS 4, shadcn/ui, Radix UI, Lucide, Recharts |
| Database & ORM | Neon PostgreSQL (`pg_trgm`, `unaccent`), Drizzle ORM |
| Authentication | Clerk B2B (Organizations, custom roles, webhooks) |
| Feature Flags | OpenFeature (`@openfeature/server-sdk`) |
| Storage & Hosting | Vercel, Vercel Blob, Vercel Cron |
| Validation & Testing | Zod, Vitest (unit, integration, scale), Playwright (E2E) |

## Project Structure

```text
src/
├── app/                # Next.js App Router pages and REST route handlers
│   ├── (auth)/         # Sign-in and sign-up routes
│   ├── api/            # REST API, webhooks, and scheduled cron endpoints
│   ├── dashboard/      # Municipal and barangay dashboards
│   ├── residents/      # Resident registry, detail, and history pages
│   ├── duplicates/     # Duplicate candidate review and merge flows
│   ├── reports/        # Consolidated reports and exports
│   ├── audit/          # Tenant audit log
│   ├── settings/       # Barangays, users, branding, domains, thresholds, flags
│   └── platform/       # Super-admin municipality, domain, flag, and audit views
├── modules/            # Domain modules (residents, duplicates, domains, users, etc.)
├── lib/                # Request context, auth/authorization, feature flags, logging
└── db/                 # Drizzle schema, migrations, tenant scoping, and seed script
tests/                  # Unit, integration, scale, and Playwright E2E suites
scripts/                # Database, Clerk reconciliation, webhook relay, and tooling scripts
docs/                   # PRD, architecture decision records (ADRs), and runbooks
```

## Getting Started

### Prerequisites

- **Node.js 24** (see [`.nvmrc`](.nvmrc))
- **pnpm 11** (`corepack enable`)
- **Docker** (for the local PostgreSQL test container)
- A **Neon PostgreSQL** database and a **Clerk** development instance

### 1. Install dependencies

```bash
pnpm install
```

### 2. Configure environment variables

Copy the example environment files and populate your Neon and Clerk credentials:

```bash
cp .env.example .env
cp .env.test.example .env.test
```

### 3. Prepare the database and Clerk roles

On a fresh Neon branch, enable the required PostgreSQL extensions, apply migrations, seed sample data, link Clerk organizations, and reconcile the role-permission matrix:

```bash
pnpm db:extensions
pnpm db:migrate
pnpm db:seed
pnpm db:link:org
pnpm clerk:roles:apply
```

### 4. Run the development server

Start the Next.js dev server:

```bash
pnpm dev
```

In a second terminal, run the Clerk webhook relay so membership events reach your local `/api/webhooks/clerk` endpoint (see [`docs/runbooks/local-webhooks.md`](docs/runbooks/local-webhooks.md)):

```bash
pnpm webhooks
```

Open [http://localhost:3000](http://localhost:3000).

## Testing & Verification

```bash
pnpm lint               # ESLint
pnpm typecheck          # Next.js route typegen + TypeScript check
pnpm test:unit          # Unit tests (no database required)
```

For integration tests, start the local PostgreSQL container (port `5434`) first:

```bash
pnpm db:test:up
pnpm test:integration   # Or `pnpm test:run` for unit + integration
```

Additional suites:

```bash
pnpm test:scale         # Query-plan checks at 10,000+ residents
pnpm test:e2e           # Playwright E2E tests (see docs/runbooks/e2e.md)
```

## Useful Scripts

| Command | Description |
| --- | --- |
| `pnpm build` | Build the production Next.js bundle |
| `pnpm db:generate` | Generate a Drizzle migration from schema changes |
| `pnpm db:migrate` | Apply migrations over `DATABASE_URL_UNPOOLED` |
| `pnpm db:studio` | Open Drizzle Studio |
| `pnpm db:mirror:check --municipality <id>` | Check user-mirror drift against Clerk |
| `pnpm db:mirror:reconcile --municipality <id>` | Reconcile user-mirror drift from Clerk |
| `pnpm clerk:roles:check` | Check Clerk dev roles/permissions against the matrix |
| `pnpm db:test:down` | Stop and wipe the local test PostgreSQL container |

## Documentation

- **Product specification:** [`docs/prds/MVP-PRD.md`](docs/prds/MVP-PRD.md)
- **Domain glossary:** [`CONTEXT.md`](CONTEXT.md)
- **Coding standards & tenancy invariants:** [`CODING_STANDARDS.md`](CODING_STANDARDS.md)
- **Architecture decision records:** [`docs/adr/`](docs/adr/)
- **Operational runbooks:**
  - [Local webhooks](docs/runbooks/local-webhooks.md)
  - [E2E browser testing](docs/runbooks/e2e.md)
  - [Production deployment](docs/runbooks/production-deployment.md)
  - [Scheduled domain re-checks](docs/runbooks/scheduled-domain-rechecks.md)
  - [Scale proof](docs/runbooks/scale-proof.md)
  - [Backup and recovery](docs/runbooks/backup-recovery.md)
