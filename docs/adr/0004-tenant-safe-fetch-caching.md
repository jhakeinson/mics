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
`:dashboard`, `:duplicates`) revalidated when a write commits. Per-record tags
were rejected: a resident row feeds dashboards and reports, so the set of tags
it belongs to is not knowable at the write site.

## Consequences

- A read endpoint reachable without a `scopeKey` is a bug; the parameter is required.
- Over-invalidation is accepted. A stale list after a save is not.
- If the hash inputs ever stop covering something the response varies by, the cache leaks. Adding a scope dimension means changing the hash.
