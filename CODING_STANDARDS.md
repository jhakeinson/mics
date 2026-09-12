# Coding Standards

Rules for writing code in this repository. `/code-review` reads this file and
cites it, so each rule is written to be checkable against a diff.

Two kinds of rule appear here:

* **MUST** — a breach is a defect. Most exist because breaching them creates a
  security or data-integrity hole, not because of taste.
* **PREFER** — a judgement call. Deviate when you can say why.

Anything ESLint, TypeScript or Prettier already enforces is deliberately absent.
Formatting, unused variables, import order and type correctness are tooling's
job; do not restate them in review.

`§` references point to `docs/prds/MVP-PRD.md`.

---

## 1. Tenancy and authorization

These are the rules the platform's safety rests on. Everything in §14, §15 and
§63 reduces to them.

1.1 **MUST** derive the tenant from the hostname on the server. A
municipality id arriving in a query string, request body, route parameter or
client-supplied header is untrusted input, never a tenant.

1.2 **MUST** filter every tenant-owned query by `municipality_id`, and every
barangay-scoped query additionally by `barangay_id` (§61). A query with no
tenant predicate is a cross-tenant leak waiting for a stray id.

The `municipality_id` half has no exception. The `barangay_id` half has exactly
one, and it is named here so a reviewer can tell it from a lapse: a query whose
caller has **already** resolved the subject under the actor's scope, and
answered a not-found indistinguishable from a record that does not exist, may
narrow by that subject alone. `listEntityAuditLogs` in
`src/modules/audit/repository.ts` is the only such query today —
ADR-0024 is the decision and the function's docstring is the local argument. A
second one is a new entry here, in the same diff, or it is a defect.

1.3 **MUST** pass both a permission check and a scope check before a mutation
(§22.1). The permission answers *may this user do this at all*; the scope
answers *to which rows*. One without the other is not authorization.

1.4 **MUST NOT** treat an empty scope as an unrestricted one. A barangay role
with no barangay assigned resolves to no access. Watch for `barangay_id`
comparisons against a nullable value, which silently match everything.

1.5 **MUST NOT** use a feature flag as an authorization check (§33). Flags
decide whether a capability exists for a tenant; permissions decide whether
this user may invoke it. A flag being on never implies a permission.

1.6 **MUST** enforce on the server independently of the UI (§63). Hiding a
button is a UX decision. The route handler still rejects the request.

1.7 **MUST** reconcile the session's active organization against the
hostname-resolved tenant before reading tenant data (§20). The hostname wins;
the active organization is re-scoped to it, never the reverse.

1.8 **MUST** treat `users.status` as the immediate authority on access.
Session claims lag a role change until the token refreshes (§16.5), so
deactivation is checked against the database.

---

## 2. Untrusted input

2.1 **MUST** return a sentinel rather than throw when parsing untrusted input.
A malformed `Host` header is an expected condition, not an exception — see
`normalizeHostname` in `src/lib/tenant/hostname.ts`, which returns `null`.

2.2 **MUST** delete inbound copies of any header the application sets for
itself before setting it. `src/proxy.ts` clears `TENANT_HEADER_NAMES`
first, so a client cannot inject a tenant (§80).

2.3 **MUST** validate a value before it reaches a stylesheet, a query, or a
redirect target. Branding colours are administrator-supplied text and are
validated as colours before being emitted as design tokens (§17.2).

2.4 **PREFER** validating at the boundary with zod and passing typed values
inward, over re-checking the same shape at each layer.

---

## 3. Configuration and secrets

3.1 **MUST** read configuration through `serverEnv()` in `src/lib/env.ts`, not
`process.env` directly, so a misconfigured deployment fails at boot rather than
at the first request. The proxy is the exception: `src/proxy.ts` reads the two
hostname variables directly.

3.2 **MUST NOT** commit a credential. `.env` and `.env.test` are gitignored;
`.env.example` and `.env.test.example` are the tracked templates and carry
blank values. A new variable is added to both the real file and the template.

3.3 **MUST** treat a Clerk secret key, a webhook signing secret and a database
password as secrets. A Clerk *publishable* key is not one — it ships to the
browser by design.

3.4 **PREFER** a named export over a default for configuration objects, so the
grep for a setting finds its definition.

3.5 **MUST** add a new required variable to the integration job's `env:` in
`.github/workflows/ci.yml` as well as to the two templates. `serverEnv()`
validates the whole environment at once, so a variable one suite never reads
still breaks every suite that reaches it — and a populated `.env.test` hides
that locally while CI fails. Use a placeholder, never a secret: the job reads
none, which is what gates a fork's pull request identically.
`tests/unit/ci-workflow.test.ts` checks the job against the schema.

---

## 4. Database

4.1 **MUST** use snake_case for column and table names, and camelCase for the
TypeScript fields Drizzle maps them to. The PRD's schema sketches are the
source of column names.

4.2 **MUST** wrap a mutation and its audit entry in one transaction (§84).
A resident that exists without its audit row is a data-integrity failure, not a
missing nice-to-have.

4.3 **MUST** select the driver explicitly when transactions matter. The
`neon-http` default cannot open one; `src/db/client.ts` takes a `driver`
option and tests force `node-postgres` over a direct endpoint. At request time
the mutation-plus-audit transaction 4.2 requires goes through
`transactionalDb()`, which exists for exactly that reason.

4.4 **MUST** run DDL and multi-statement transactions over the unpooled
connection. `DATABASE_URL` is pooled for request-time queries;
`DATABASE_URL_UNPOOLED` exists for migrations.

4.5 **MUST** soft-delete resident records — `deleted_at`, `deleted_by`,
`deletion_reason`, status `ARCHIVED` (§47). A hard `DELETE` on tenant data
needs an explicit reason in review.

4.6 **MUST NOT** update, delete or truncate an audit row through application
code (§46). Audit is append-only. **A mislabelled or mistaken entry is
corrected by appending a compensating entry, never by editing the one that
recorded the mistake** — the trail is a record of what was done, including what
was done wrongly, and an edit destroys the only evidence that it was. The
database refuses the edit as well: `0018_audit_logs_append_only.sql` revokes
`UPDATE` and `DELETE` on `audit_logs` and puts a statement-level trigger behind
the revocation, because a superuser bypasses a revoked grant and the local and
CI databases both run as one. `TRUNCATE` is covered by neither and by the
source scan alone, which is why it is in the rule above. That migration's
comment is the honest account of what each layer does and does not cover;
`tests/unit/audit-append-only-contract.test.ts` and
`tests/integration/audit-append-only.test.ts` are the proof (#109).

4.7 **PREFER** paginating in the database. Fetching a tenant's rows and slicing
in memory fails at the scale §82 specifies, and returns rows the user may not
be entitled to see.

---

## 5. Feature flags

5.1 **MUST** read flags through the OpenFeature client, never by querying
`feature_flags` directly (§68). The storage is an implementation detail we
intend to be able to replace.

5.2 **MUST** give every flag a safe default of `false` unless the feature is
genuinely core, so a provider failure or an unknown key cannot activate
something (§35).

5.3 **MUST** audit a flag change with before and after values (§37).

---

## 6. UI

6.1 **MUST** treat `src/components/ui` as owned source. shadcn/ui generates it
into the repo; edit it deliberately and review the diff (§17.1). Re-generating
a component is a reviewable change, not a dependency bump.

6.2 **MUST** resolve colour through design tokens, not literals. A hard-coded
hex or a Tailwind palette class in a component breaks white-labelling, because
the tenant's palette arrives as token values (§17.2).

6.3 **MUST** pair a background token with a readable foreground token. A
tenant may choose a pale primary; white text on it is unreadable.

6.4 **MUST** apply tenant tokens during server rendering (§64.1). Applying
them after hydration flashes the platform theme, which on a white-labelled
portal shows the wrong municipality's branding.

6.5 **MUST** keep pagination, sorting and filtering in manual mode, with state
in the URL (§50.1). Column visibility may live in client state; the row set may
not.

6.6 **MUST NOT** import a server module's barrel from a `"use client"` file.
`@/modules/<name>` re-exports its repository, so the import pulls the database
client and the `pg` driver into the browser bundle and `pnpm build` fails on a
module-not-found for `fs`. Import the narrow file that holds what the component
needs — a `contract.ts` of schemas and types — or take it as a prop.
`tests/unit/client-server-boundary.test.ts` pins this, because the build is not
in the pull-request gate.

---

## 7. Errors and logging

7.1 **MUST** show users a plain-language message and log the technical detail
server-side (§85). A stack trace or a database error string is not a user
message.

7.2 **MUST NOT** disclose whether a record exists in another tenant. A
cross-tenant request is refused without confirming the target (§15, §79).

7.3 **PREFER** logging with a correlation id, so one request's failures can be
read together (§86).

---

## 8. Tests

8.1 **MUST** unit-test pure logic directly. Age classification, name
normalization, duplicate scoring and hostname parsing are pure by design so
they can be tested without a database (§78).

8.2 **MUST** cover a new authorization rule with a denial test, not only an
approval test. §78's authorization matrix is the checklist.

8.3 **MUST** keep integration tests on the local Postgres from
`docker-compose.yml`, reached through `testDb()` in `tests/helpers/db.ts`.
Tests truncate and reseed freely, which is why they do not run against a shared
database.

8.4 **PREFER** asserting behaviour over implementation. A test that breaks on a
rename without a behaviour change is a maintenance cost.

8.5 **MUST** update a pinned assertion deliberately rather than widening it.
Some tests exist to fail: the exact set of files allowed to import Clerk's
server SDK, the routes allowed to answer without a session, the proxy's
ungated route patterns, the integration job's environment. Each pins a
decision that is invisible in a diff otherwise, so a failure is the tripwire
working. Change the pinned value in the same commit as the change it records,
and say why; relaxing the assertion to make it pass discards the only warning
the next phase gets.

---

## 9. Comments and naming

9.1 **MUST** write comments that explain *why*, and cite the PRD section or the
constraint when one drove the decision. The comment that earns its place is the
one recording something the code cannot say — see the driver-selection comment
in `src/db/client.ts`.

9.2 **MUST NOT** narrate what the code already states. A comment restating the
line below it is deleted in review.

9.3 **MUST** name things after the domain, using the PRD's vocabulary. §91
fixes the terms: *tenant*, *scope hierarchy*, *feature flag*, *resident*.
"Organization" means the Clerk object, never the municipality-barangay
hierarchy.

9.4 **PREFER** a name that makes a comment unnecessary.
