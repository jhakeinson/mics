# Running the browser suite

`pnpm test:e2e` against the Clerk **development** instance. Read this before a
run: the authenticated specs need state that lives in Clerk and in the dev
database rather than in the repository, and a run made without it does not fail
— it **skips**, or worse, passes against stale data.

The nightly workflow (`.github/workflows/e2e.yml`) holds no credential on
purpose and exercises only the public specs. Everything below is for a local
run.

## Do not hard-code the identifiers

There is no fixed set of values that is correct for every run. What a spec needs
depends on the spec, and what satisfies it depends on the instance in front of
you — a Clerk user id is minted by the instance and changes when it is rebuilt,
an organization is linked by a `clerk_org_id` some environments have not set,
and a mirror row exists only if a webhook wrote it.

So the sequence is always **discover, verify, then run** — never "paste the ids
that worked last time". A stale id does not stop the run: the browser signs in,
the session is refused, and the failure reads like an application bug. A stale
*mirror row* is worse, because the run may pass while asserting against a
membership Clerk no longer has.

`E2E_CLERK_USER_EMAIL` exists for this reason: an address is chosen by whoever
made the account, so it survives an instance rebuild, and `actorUserId`
(`tests/e2e/fixtures/clerk-session.ts`) resolves it to an id per run and says
plainly when nobody has it. Prefer it to `E2E_CLERK_USER_ID`, which is still
honoured.

## 1. Find out what this run actually needs

**Read the header of the spec you are about to run.** Every authenticated spec
carries a numbered "What it needs" list, and the lists differ:

| Spec | Needs |
| --- | --- |
| `user-management.spec.ts` | an `org:municipal_admin` of one municipality, **mirrored** |
| `user-invitation.spec.ts` | the same, plus bot protection off (it drives Clerk's `<SignUp/>`) |
| `feature-flag-gating.spec.ts` | a `super_admin` (§21.1) *and* `org:municipal_admin` of **two** municipalities |
| `resident-registration.spec.ts` | the same `super_admin`, to switch `resident_registry` on, **plus a second account** (`E2E_BARANGAY_CLERK_USER_EMAIL`): an `org:barangay_employee` of the enabled municipality whose mirror row carries a `barangay_id` |
| `duplicate-dialog.spec.ts` | the same two accounts; it switches **both** `resident_registry` and `duplicate_detection` on, and turns the second back off to prove §33's other half |
| `resident-history.spec.ts` | the same `super_admin`, the same `org:barangay_employee`, **and a third account** (`E2E_BARANGAY_ADMIN_CLERK_USER_EMAIL`): an `org:barangay_admin` of the enabled municipality whose mirror row carries a `barangay_id` |
| `audit-filters.spec.ts` | the same `super_admin` and the same `org:barangay_admin` — no fourth account. It registers a resident and then narrows §46's viewer by that actor and by the day, so it needs the one role holding both `org:resident:create` with a barangay scope and `org:audit:read` |
| `dashboard.spec.ts` | the same `super_admin` *and* `org:municipal_admin` of **two** municipalities, **plus the `org:barangay_employee` above** (`E2E_BARANGAY_CLERK_USER_EMAIL`, mirrored **and carrying a `barangay_id`**) — no extra account, and **no hand-seeded residents**. `pnpm db:seed` writes none, so the file registers the register it asserts on: it posts that one account to two of the enabled municipality's **three active barangays** in turn through §56.1, registers a share in each, corrects one record, archives another, leaves the third barangay empty, and then deletes every record it wrote and puts the account back in the barangay it found it in. It switches **both** `dashboard` and `resident_registry` on for the enabled one (the figure links at §50's list, and a 404 there would read as a broken link), reads §48's figures as an ordinary member, and turns both back off. Since ticket 122 it also signs in **as that barangay employee** to read §49's composition — the same page, scoped to one barangay — so the account's mirror row has to name a barangay *at read time* and not only while the fixture is moving it: §22.1's scope is MICS's rather than Clerk's, and an unscoped actor reaches no rows, which renders the page's failure state and fails the spec as a locator timeout. `postingFor` refuses the run with that sentence rather than letting it read as an application fault. **Run it on its own** — it moves that account and toggles the tenant's capabilities, and `fullyParallel` would let another spec file see either mid-flight |

| `custom-domain.spec.ts` | **no Clerk account at all** — only the seed (`pnpm db:seed`) and the resolver rule in `playwright.config.ts`. It does **not** skip: see [A tenant's custom domain](#4c-a-tenants-custom-domain-142) |
| `domain-settings.spec.ts` | `E2E_CLERK_USER_EMAIL` only, naming an account that is **both** a `super_admin` **and** an `org:municipal_admin` of **San Roque** (the municipality that owns the seeded custom domain), **mirrored**. The same account `feature-flag-gating.spec.ts` uses satisfies it. It **skips** when the variable is unset |

A spec added later will have its own list. The variables the harness reads are
`clerkSessionConfig`'s, and a spec skips — rather than fails — when any is
unset, which is why an unconfigured run looks like a green one.

Confirm the CLI is pointed at the right place before anything else:

```bash
clerk whoami                 # the linked app, and the dev/prod instance ids
```

## 2. The database the app under test will use

Playwright starts the application itself, so it reads `.env` — the Neon **dev**
branch, not the test container. Two things follow:

```bash
pnpm db:migrate              # the dev branch must have every committed migration
pnpm db:seed                 # idempotent; municipalities and barangays
```

A missing migration is a 500 at the first request that touches the new table,
and it will look like the feature being broken. (This is not hypothetical: #66
added `pending_invitations`, and the invite route 500'd until the dev branch had
it.)

The seed leaves `clerk_org_id` **null**, and §20 refuses a tenant that has none.
Check, and attach the organization if it is missing:

```bash
psql "$DATABASE_URL_UNPOOLED" -c \
  "select m.name, m.clerk_org_id, d.hostname
     from municipalities m
     left join municipality_domains d on d.municipality_id = m.id
    order by m.name"
```

## 3. The actor: find one, or make one

Never invent an id. Look for a user that already satisfies the spec's list:

```bash
clerk users list --instance dev                      # addresses and public_metadata
clerk api "/users?email_address=<addr>" --instance dev
clerk api "/users/<user_id>/organization_memberships" --instance dev
```

What to check, against the spec's own list:

- **Platform role** — §21.1 lives in Clerk user metadata:
  `public_metadata.micsPlatformRole == "super_admin"`.
- **Organization role** — a membership of each organization the spec names,
  with the right `org:` role (§21.2).
- **Mirror row** — a tenant request whose actor has no `users` row is refused as
  `NOT_MIRRORED` before the spec's own assertions are reached.

If no such user exists, make one rather than weakening the spec:

```bash
# The dev instance requires a password; omitting it fails as form_data_missing.
clerk users create --instance dev --email <addr> --password <pw> --yes

# §21.1's platform role, which nothing in the application grants (see
# src/modules/auth/super-admin.ts).
clerk api /users/<user_id>/metadata -X PATCH --instance dev --yes \
  -d '{"public_metadata":{"micsPlatformRole":"super_admin"}}'

# §21.2's organization role, one call per municipality the spec needs.
clerk api /organizations/<org_id>/memberships -X POST --instance dev --yes \
  -d '{"user_id":"<user_id>","role":"org:municipal_admin"}'
```

Add `--dry-run` to any of those to see the request without sending it.

Then give the membership a mirror row. Adding it through the API emits
`organizationMembership.created`, so with the relay running (step 4) the webhook
writes it for you — which is the path production uses. Otherwise converge it by
hand:

```bash
pnpm db:mirror:check --municipality <id>       # reports drift, writes nothing
pnpm db:mirror:reconcile --municipality <id>   # the same plan, applied
```

A **barangay** actor then needs one thing more, and it is the one thing neither
the CLI nor the webhook can supply: §22.1's scope is MICS's rather than Clerk's,
so the mirror row has to name a barangay or the account resolves to no access at
all — which denies rather than widens, and reads as a broken page
(CODING_STANDARDS 1.4, §56.1). Assign it through §56.1's screen at
`/settings/users`, or directly:

```bash
psql "$DATABASE_URL_UNPOOLED" -c \
  "update users set barangay_id = (
       select id from barangays
        where municipality_id = users.municipality_id and status = 'ACTIVE'
        order by name limit 1)
     where clerk_user_id = '<user_id>'"
```

That one-liner puts *every* barangay account in the same unit, and
`resident-history.spec.ts` depends on it: its barangay administrator registers a
record and its barangay employee opens it, which is a `200` only while the two
share a barangay. `dashboard.spec.ts` needs two barangays with different
populations, so it moves the **employee** between them for the length of its
`beforeAll` — carrying the role the mirror already holds, so nothing is written
to the shared Clerk instance — and puts it back where it found it. Nothing it
does outlives the run.

## 4. Always run the relay beside the suite

```bash
pnpm webhooks                # in its own terminal, and leave it up
```

**Do this even when the spec under test has nothing to do with memberships.**
`/api/webhooks/clerk` is the users mirror's only writer and Clerk cannot reach
`localhost`, so without the relay every membership change made during a run —
by the suite, by the CLI, by a colleague — is simply lost. Nothing reports an
error. The mirror silently falls behind, and the *next* run reads a stale row
and can pass or fail for reasons that have nothing to do with the code under
test. That is the false result this runbook exists to prevent, and it costs one
terminal to avoid.

`docs/runbooks/local-webhooks.md` is the relay's own runbook: the pinned inbox,
why the token must not be a throwaway, and how to tell a bad signature from an
absent secret. Only one checkout should run it at a time — two listeners on one
inbox split the deliveries between them.

## 4b. Custom domains need no provider credentials (#139)

Nothing in the browser suite needs `VERCEL_API_TOKEN`, and nothing should be
given one. Activation goes through a single injected boundary whose
implementation is chosen by `selectDomainRegistrar`, and outside production a
deployment with no credentials gets a provider that **activates the row without
calling Vercel** and logs a `warn` saying so. That is what lets a worktree — and
`.github/workflows/e2e.yml`, which builds the production output and reads no
secret at all — exercise the whole path from registration to a hostname that
serves its tenant.

"Outside production" is `VERCEL_ENV`, not `NODE_ENV`: the latter is `production`
for every `next start`, including the workflow's, and reading it would turn that
run's first activation into a loud failure. Leave `VERCEL_ENV` blank and it
reads as `development`.

So a spec that activates a domain needs no new variable. What it does need is
the DNS proof to pass first, which is a real TXT lookup at `_vercel.<hostname>`
— so a browser journey that goes all the way to a serving hostname must use a
hostname whose zone you actually control, or stop at the verified-and-dark
state. There is no way to fake the lookup from outside the process.

## 4c. A tenant's custom domain (#142)

Two specs browse a municipality on a domain of its *own* rather than on a
platform subdomain. That needs a hostname the browser can reach locally and the
application classifies as `CUSTOM_DOMAIN`, and neither half is free:

- **It cannot be a `.localhost` name.** `resolveHostname` classifies every name
  under the root domain as `PLATFORM_SUBDOMAIN` (or `PLATFORM`, for a reserved
  or multi-label slug), so `portal.sanroque.localhost` would never be the case
  Phase 11 exists for.
- **It must not go in `PLATFORM_HOSTNAMES`.** That list is §8.1's hostnames that
  *are* the platform; a custom domain in it resolves as `PLATFORM` and serves no
  tenant at all.

So the hostname is **`portal.sanroque.test`** — under RFC 2606's reserved
`.test`, which no registry delegates and nothing on the internet resolves — and
it reaches this machine in three pieces:

| Piece | Where | What it does |
| --- | --- | --- |
| The row | `DEMO_CUSTOM_DOMAIN` in `src/db/seed.ts`, written by `pnpm db:seed` | San Roque's `CUSTOM_DOMAIN`, seeded **`ACTIVE`** (`is_verified` and `is_active` both true, a `verified_at` and a token) beside `sanroque.localhost`. Not primary. Idempotent on the hostname, so a re-seed leaves an existing row alone |
| The resolution | `--host-resolver-rules=MAP portal.sanroque.test 127.0.0.1` in `playwright.config.ts`'s Chromium launch arguments | Chromium resolves the name to loopback itself — no `/etc/hosts` entry, no root, the same on the nightly runner. It maps the host only; the **port is the run's own** (`withPlatformPort`), so each worktree reaches its own server |
| The dev server's consent | `allowedDevOrigins: ["**.test"]` in `next.config.ts` | `next dev` refuses its HMR socket and dev resources to any origin but `**.localhost`; this lets it answer the `.test` name the same way. No effect on a production build |

`tenantBaseUrl` serves `.test` over **http**, as it does `.localhost`: both are
served by the local server, never by a TLS-terminating host.

Why the row is seeded `ACTIVE` rather than driven there: the real path proves
the zone with a TXT lookup at `_vercel.portal.sanroque.test`, and nobody can
publish a record in a reserved zone — so no run could ever reach `ACTIVE`
through it (see 4b). Activation itself still needs no Vercel credential.

**To browse it by hand**, start a Chromium with the same rule and your
worktree's port (from `PLATFORM_HOSTNAMES`):

```bash
chromium --host-resolver-rules="MAP portal.sanroque.test 127.0.0.1" \
  http://portal.sanroque.test:<port>/
```

or add `127.0.0.1 portal.sanroque.test` to `/etc/hosts` if you would rather
every browser resolved it.

What each spec needs:

- **`custom-domain.spec.ts`** — `pnpm db:migrate && pnpm db:seed`, nothing else.
  It signs nobody in (the landing page and `/sign-in` are both public), so it
  needs **no Clerk fixture user**, and it **does not skip**: a missing seed row
  makes the custom domain answer the neutral 404 and the spec **fails**, which
  is the honest result for the phase's central claim.
- **`domain-settings.spec.ts`** — the seed, **plus** `E2E_CLERK_USER_EMAIL`
  naming an account that is a `super_admin` **and** an `org:municipal_admin` of
  San Roque, with a mirror row in the database `.env` names, and San Roque
  linked to its organization (step 2). With the variable unset **every test in
  it skips** — the nightly workflow's case, and a misconfigured local run's.
  It registers a fresh `e2e-<random>.sanroque.test` per run (so the first
  re-check always performs a lookup rather than meeting the minimum interval),
  re-checks it, and removes it; the retained row lists under "Removed" on
  `/settings/domains` afterwards, which is #141's retention and harmless.

A worktree's dev database starts with an **empty users mirror**, so the
municipal administrator has no row until a webhook writes one. Converge it for
San Roque before the run:

```bash
pnpm db:mirror:check --municipality <san roque's id>
pnpm db:mirror:reconcile --municipality <san roque's id>
```

## 5. Set the variables, then run

Write what you just verified into `.env` (gitignored; `.env.example` carries the
keys blank). Hostnames are as `municipality_domains` stores them — no scheme, no
port:

```bash
E2E_CLERK_USER_EMAIL=<the address you verified>
E2E_ENABLED_TENANT_HOSTNAME=<hostname>
E2E_DISABLED_TENANT_HOSTNAME=<a second hostname>
# Read by `resident-registration.spec.ts`, `duplicate-dialog.spec.ts` and
# `dashboard.spec.ts`.
E2E_BARANGAY_CLERK_USER_EMAIL=<a barangay employee of the enabled municipality>
# Read by `resident-history.spec.ts` and `audit-filters.spec.ts`, which need
# the one role that both registers a resident and reads §46's trail — see the
# note below.
E2E_BARANGAY_ADMIN_CLERK_USER_EMAIL=<a barangay administrator of the same municipality>
```

`resident-history.spec.ts` and `audit-filters.spec.ts` need a **third** account
rather than a second role on either of the two above, and §21.3's matrix is
why. Registering a resident
requires a scope naming a single barangay, so a `municipal_admin` is refused;
reading the trail requires `org:audit:read`, which an `org:barangay_employee`
does not hold. The barangay administrator is the only role that holds both, and
their mirror row needs a `barangay_id` like the employee's:

```bash
clerk api /organizations/<org_id>/memberships -X POST --instance dev --yes \
  -d '{"user_id":"<user_id>","role":"org:barangay_admin"}'
```

None of the three is a secret (CODING_STANDARDS 3.3): the impersonation ticket
is minted per sign-in by the authenticated CLI and expires on its own.

```bash
pnpm exec playwright install chromium    # once per machine
pnpm test:e2e                            # or: pnpm test:e2e tests/e2e/<spec>
pnpm test:e2e:headed                     # the same run, visible
pnpm test:e2e:report                     # the last run's HTML report
```

Read the summary rather than the exit code alone. **`N skipped` means the run
proved nothing about those specs** — it is the expected outcome in CI and a
misconfiguration locally.

## Bot protection, for a spec that signs somebody up

`user-invitation.spec.ts` drives Clerk's own `<SignUp/>`, and Clerk renders an
interactive Cloudflare challenge no test can solve. The testing token does not
help — it leaves `captcha_bypass` false. The instance setting is the switch:

```bash
clerk config pull --instance dev | jq '.auth_attack_protection.bot_protection'
clerk config patch --instance dev --yes \
  --json '{"auth_attack_protection":{"bot_protection":{"captcha_enabled":false}}}'
```

A **development**-instance setting only. Turn it back on afterwards. The
production instance is §Phase 12's and is never touched by a test run.

## After a run

- The suite deletes the accounts it creates. A crashed run may leave one behind:
  its address ends in `+clerk_test@example.com`, so it is safe to delete.
- A `pending_invitations` row may survive a run whose invitation was revoked
  while the relay was down (#66, ADR-0017). It scopes nobody — every read is
  bounded by `expires_at` — and the next invitation's prune removes it.
- If the relay was down for any part of the run, converge the mirror before
  trusting the next one: `pnpm db:mirror:check --municipality <id>`.
