# Reads are cached in the fetch cache, keyed by a verified scope key

Every read is a server-side `fetch` of our own API (ADR-0001), so the Next fetch
cache is the natural place to avoid paying a hop and a query per render. Its key
is the URL plus the fetch options and knows nothing about who asked, which for
resident data — personal information, scoped per barangay — would be a
disclosure rather than a stale value.

`serverApiFetch` therefore appends an opaque `scopeKey`: a hash of the
municipality id, the actor's barangay scope and their role. It widens the cache
key so two scopes cannot collide. The handler does not trust it — it recomputes
the value from the hostname-resolved tenant and the Clerk session and rejects a
mismatch, so the parameter can never widen access (CODING_STANDARDS 1.1).

Invalidation uses coarse tenant tags (`t:<municipalityId>:residents`,
`:dashboard`, `:duplicates`, `:audit`) revalidated when a write commits.
Per-record tags were rejected: a resident row feeds dashboards and reports, so
the set of tags it belongs to is not knowable at the write site.

## Where each part lives, from Phase 2

`src/lib/api/scope-key.ts` owns the hash and the comparison, and nothing else:
both are pure, so the rule is testable without a request, Clerk or a database
(CODING_STANDARDS 8.1). The key covers exactly the fields of `RequestContext` a
response varies by — `municipalityId`, `actorRole`, `scope` — and is derived
from that type rather than restated, so adding a scope dimension to the context
is a compile error here instead of a silent leak. The actor's own id is not one
of the inputs: two employees with the same role and scope are entitled to the
same rows, and keying by user would leave the cache nothing to hit.

`apiRoute` performs the check, after session resolution and before the handler
runs (`src/lib/api/route.ts`). In the wrapper rather than in each handler, for
the same reason the context is resolved there: a read reachable without a key is
a bug, and a per-handler check is one that gets forgotten.
`tests/unit/scope-key-required.test.ts` sweeps `src/app/api` and fails if a read
handler ever answers without one.

`src/lib/api/tenant-cache.ts` owns the tags. Every cached read carries the
tenant-wide tag `t:<municipalityId>` plus a tag per coarse section it draws on,
and `revalidateTenantCache` is how a write invalidates them — named sections,
or the tenant-wide tag when the change belongs to no section. It takes the
resolved `TenantRequestContext` rather than an id, so the tenant whose cache is
flushed cannot be a value a caller supplied. It revalidates with
`{ expire: 0 }`, not a stale-while-revalidate profile: writes are route handlers
(ADR-0001), where `updateTag` is unavailable, and the read after a save has to
reflect the save.

Phase 2 has no write endpoint yet, so `revalidateTenantCache` has no production
caller until the first mutation lands (§62); the helper and its behaviour are
covered by `tests/unit/tenant-cache.test.ts`.

The key is *not* a credential and is not a secret. It hashes values the actor
already knows, so anyone could compute their own — which costs nothing, because
computing it is not what grants access. A key that is not the request's own is
refused exactly as an absent one is, under the same code and the same message,
so a borrowed or forged key is indistinguishable from no key at all and the
refusal never becomes an oracle for which municipality a hostname resolves to
(CODING_STANDARDS 7.2).

The browser cannot compute a key: the inputs are server-side. A page that reads
through `apiFetch` is handed one by its server component (`currentScopeKey`),
which is safe for the same reason — the handler recomputes it and refuses
anything else.

## Consequences

- A read endpoint reachable without a `scopeKey` is a bug; the parameter is required.
- Over-invalidation is accepted. A stale list after a save is not.
- If the hash inputs ever stop covering something the response varies by, the cache leaks. Adding a scope dimension means changing the hash.
- A request whose session resolution refused has no identity to key by, so its read is `no-store` even if the caller asked to cache it. There is no scope-blind entry to serve to the next caller.
- A write is never cached on a caller's behalf, and passes through whatever cache option it was written with.
- Next also keys an entry by the request's headers, so the forwarded session cookie narrows an entry further than the scope key does. That is not relied on: the cookie is a session token whose value changes, and ADR-0004's guarantee has to hold on the URL.
