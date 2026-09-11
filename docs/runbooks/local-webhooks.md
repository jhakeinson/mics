# Runbook: Clerk webhooks against a local dev server

The `users` mirror has exactly one writer — the membership webhook at
`/api/webhooks/clerk` (#58, §16.3, ADR-0005). Clerk cannot reach `localhost`,
so on a development machine that writer is **silent by default**: invitations
are accepted, memberships appear in Clerk, and the mirror never learns. Nothing
errors. The staff list simply stays wrong.

This runbook is how to make it not silent, and what to do when it has been.

## When you need this

Treat starting the relay as part of starting the dev server, always — not only
for work that changes a membership. It is cheap, and the alternative is a guess:
an event that arrives while nothing is consuming the inbox is dropped rather
than queued (measured — `parallel-worktrees.md`), so a task that turned out to
touch a membership after all leaves a gap nothing reports. `pnpm
db:mirror:reconcile` repairs such a gap, but only for somebody who knows it
happened.

**If this machine has git worktrees, do not start a relay here.** The inbox has
a single consumer, so one `pnpm webhooks:fanout` in the main checkout serves
every worktree; a second listener on the same token splits the deliveries
between the two in silence. `parallel-worktrees.md` is that arrangement, and
`agent-orchestration.md` is who starts it.

## One-time setup (already done for the `dev` instance)

1. **A Svix endpoint** on the Clerk dev instance, pointed at a *pinned* relay
   inbox and subscribed to `organizationMembership.created`, `.updated` and
   `.deleted`, plus `organizationInvitation.revoked`. Clerk's API cannot create
   it; it is made in the Svix dashboard, reachable with:

   ```bash
   clerk api /webhooks/svix_url -X POST -d '{}' --yes --instance dev
   ```

   That returns a one-time login URL. Add Endpoint → paste the relay inbox
   (below) → subscribe to the three `organizationMembership.*` events and to
   `organizationInvitation.revoked` → Create.

   The invitation event is the smaller half and does not touch the mirror: it
   deletes the `pending_invitations` row holding the barangay an administrator
   chose at invite time (#66, ADR-0017). Without it a revoked invitation's row
   waits for its own expiry instead, which is correct — nothing can be scoped by
   an expired invitation — but leaves rows behind that need not be there.

2. **The signing secret.** Reveal it on that endpoint's page and put it in
   `.env` as `CLERK_WEBHOOK_SIGNING_SECRET`. It is a real credential: it never
   goes in a commit, a chat message, or a log line. `.env` is gitignored and
   `.env.example` carries the key with an empty value.

3. **The relay token.** `CLERK_WEBHOOK_RELAY_TOKEN` in `.env`, generated once
   with `clerk webhooks token`. See the trap below for why this matters more
   than it looks.

## Every session

```bash
pnpm dev            # in one terminal
pnpm webhooks       # in another — forwards Clerk's deliveries to it
```

`pnpm webhooks` fails loudly if `CLERK_WEBHOOK_RELAY_TOKEN` is unset rather than
starting a relay nobody is listening to.

## The trap: an unpinned token

`clerk webhooks listen` **without** `--token` mints a throwaway inbox for that
process. The Svix endpoint keeps posting to the inbox it was configured with,
so the moment you restart the relay plainly:

- deliveries stop arriving,
- nothing in the application errors,
- the mirror silently stops updating,
- and after enough consecutive failures **Svix disables the endpoint**.

Always pass the pinned token. `pnpm webhooks` does. If deliveries stop even with
the relay running, check the endpoint is not disabled in the Svix dashboard
before looking for a fault in the code.

## Verifying it works

A membership change should show a `200` in the relay's output:

```
{"type":"event","event_type":"organizationMembership.updated","forward_status":200}
```

`401` means the signature did not verify — the secret in `.env` does not match
the endpoint's. Check it offline, without printing it:

```bash
clerk webhooks verify --secret "$(grep -E '^CLERK_WEBHOOK_SIGNING_SECRET=' .env | cut -d= -f2-)" \
  --delivery @event.json
```

`{"valid":true}` means the secret is right and the fault is in our handling;
`500` with `WEBHOOK_SECRET_ABSENT` means the secret is missing entirely, which
is a misconfiguration rather than a refusal and is reported as one on purpose.

## Repairing a mirror that drifted

Any period without the relay leaves the mirror behind Clerk. That is expected,
not damage:

```bash
pnpm db:mirror:check --municipality <id>       # reports, writes nothing
pnpm db:mirror:reconcile --municipality <id>   # converges it
```

It converges only what Clerk owns — the membership and the role. It never
clears `users.barangay_id` (§22.1) and never returns a MICS-deactivated user to
active (§56.2), so it repairs a mirror without reinstating a closed account.

## Exercising the whole invitation journey

The invitee's half needs a human: Clerk's dev instance renders a Cloudflare
Turnstile on sign-up, and an agent must not complete a CAPTCHA. Turning bot
protection off is a change to a shared instance — if a run genuinely needs it,
turn it off, do the run, turn it straight back on and confirm by read-back:

```bash
clerk config patch --instance dev --json '{"auth_attack_protection":{"bot_protection":{"captcha_enabled":false}}}' --yes
# ... run ...
clerk config patch --instance dev --json '{"auth_attack_protection":{"bot_protection":{"captcha_enabled":true}}}' --yes
```

Two things that will otherwise waste an hour:

- **The invited address must be typed exactly.** A ticket that has not attached
  shows a full "Create your account" form with an empty email; a ticket that
  has shows "Fill in missing fields" and asks only for a password. The first
  spelling creates an unrelated user outside the organization and leaves the
  invitation pending.
- **Use a separate browser profile for the invitee.** Clerk will not show
  sign-up to a browser that already holds an administrator's session.

`+clerk_test@example.com` addresses are accepted by a development instance
without a real mailbox, which is what `tests/e2e/fixtures/clerk-invitation.ts`
uses.

## Why the API will not hand you the accept link

`POST /api/users/invitations` deliberately does not return Clerk's ticket URL:
returning it would let whoever *sent* the invitation join as the person who
received it, and §56.1's whole point is that the invitee sets their own
credentials. Test harnesses read the ticket from Clerk's own API instead, which
is the seam a test may reach around and a route may not.
