# REST route handlers are the write surface, not Server Actions

Next.js 16 makes Server Actions the path of least resistance for mutations, so a
reader will wonder why MICS writes through `/api/*` route handlers instead. The
PRD sketches that surface in §62, and municipalities are expected to integrate
other systems against it, so the HTTP API is a product requirement rather than
an artefact of the UI. Every mutation therefore goes through a route handler
that performs the §62 pipeline — authenticate, resolve tenant, authorize,
validate, act — and the browser calls it with `fetch`.

## Consequences

- Validation lives in one place per endpoint (a zod contract) and the UI shares it.
- Forms carry their own submit/pending state rather than getting it from `useActionState`.
- Clerk webhooks, CSV export and cron already needed handlers, so there is one transport, not two.

## Amendment: reads go through the API too

Server components do not call module functions directly; they `fetch` the same
`/api/*` endpoints the browser does. One pipeline enforces tenancy and
authorization for every read and write, and the app exercises its own public API
continuously rather than letting it rot beside a privileged internal path.

The costs are accepted deliberately: each render pays an HTTP hop (a second
serverless invocation on Vercel), and the incoming request's cookies and
tenant headers must be forwarded explicitly or the self-call arrives
unauthenticated and tenant-less.
