"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import type { DomainListPayload, DomainPayload } from "@/app/api/domains/payload";
import { DomainStateBadge } from "@/components/domains/domain-state-badge";
import {
  domainStatePresentation,
  formatDomainTimestamp,
  isGivenUp,
} from "@/components/domains/domain-state";
import { reportApiFailure } from "@/components/failure/report-api-failure";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api/fetch";
import { registerDomainInput } from "@/modules/domains/contract";

import { DnsRecordTable } from "./dns-records";
import { recheckOutcome } from "./recheck";

/**
 * The municipality's domains and the controls over them (PRD §12, §87;
 * ticket 142).
 *
 * Forms over tickets 137–141's routes rather than Server Actions, like every other
 * mutation (ADR-0001). Each response is the row as it now stands, which is put
 * on screen at once; `router.refresh()` then re-renders the server half, whose
 * cached read the route has already flushed with `revalidateTenantCache` *after*
 * its transaction — so the refreshed list is the committed one, not the stale
 * read the page was first rendered from (criterion 3).
 */

/** Which `org:domain:*` controls the page decided this actor may be offered. */
export type DomainControls = {
  readonly register: boolean;
  readonly recheck: boolean;
  readonly makePrimary: boolean;
  readonly remove: boolean;
};

export function DomainManager({
  initial,
  controls,
  minimumIntervalMs,
}: {
  initial: DomainListPayload;
  controls: DomainControls;
  minimumIntervalMs: number;
}) {
  const router = useRouter();
  const [domains, setDomains] = useState(initial);
  // Re-seeded when the server hands down a different list — which is what the
  // `router.refresh()` after every write does — so the optimistic row set here
  // never outlives what the database says.
  const [seeded, setSeeded] = useState(initial);

  if (seeded !== initial) {
    setSeeded(initial);
    setDomains(initial);
  }

  const replace = (next: DomainPayload) =>
    setDomains((current) =>
      current.map((domain) =>
        domain.id === next.id
          ? next
          : // A promotion demotes the incumbent in the same transaction; the
            // response names only the nominee, so the demotion is applied here
            // until the refresh brings the committed list.
            next.isPrimary
            ? { ...domain, isPrimary: false }
            : domain,
      ),
    );

  const live = domains.filter((domain) => domain.removedAt === null);
  const removed = domains.filter((domain) => domain.removedAt !== null);

  return (
    <div className="flex flex-col gap-6">
      {controls.register ? (
        <RegisterDomainForm
          onRegistered={(domain) => {
            setDomains((current) => [...current, domain]);
            router.refresh();
          }}
        />
      ) : null}

      {live.length === 0 ? (
        <p className="text-muted-foreground">This municipality has no domains yet.</p>
      ) : (
        <ul className="flex flex-col gap-6" aria-label="Domains">
          {live.map((domain) => (
            <li key={domain.id}>
              <DomainCard
                domain={domain}
                controls={controls}
                minimumIntervalMs={minimumIntervalMs}
                onChanged={(next) => {
                  replace(next);
                  router.refresh();
                }}
              />
            </li>
          ))}
        </ul>
      )}

      {removed.length > 0 ? (
        <section aria-label="Removed domains" className="flex flex-col gap-2">
          <h2 className="text-lg font-semibold">Removed</h2>
          <p className="text-sm text-muted-foreground">
            Addresses this municipality retired. They no longer serve anything, and their
            history is kept.
          </p>
          <ul className="flex flex-col gap-1 text-sm">
            {removed.map((domain) => (
              <li key={domain.id} className="flex items-center gap-2">
                <span className="font-mono">{domain.hostname}</span>
                <DomainStateBadge label="Removed" tone="RETIRED" />
                <span className="text-muted-foreground">on {formatDomainTimestamp(domain.removedAt!)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

/**
 * Registering a hostname (ticket 137). The browser parses the same zod contract the
 * route parses, and only that: whether the hostname is claimable needs the
 * deployment's configuration and is the server's answer (§63).
 */
function RegisterDomainForm({ onRegistered }: { onRegistered: (domain: DomainPayload) => void }) {
  const [hostname, setHostname] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  const [pending, startTransition] = useTransition();

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const parsed = registerDomainInput.safeParse({ hostname });

    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message);

      return;
    }

    setError(undefined);

    startTransition(async () => {
      const result = await apiFetch<DomainPayload>("/api/domains", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(parsed.data),
      });

      if (!result.ok) {
        // A hostname somebody already holds is a conflict that names nobody —
        // the message is the contract's (CODING_STANDARDS 7.2).
        reportApiFailure(result.error);

        return;
      }

      toast.success(`${result.data.hostname} is registered.`, {
        description: "Create the DNS records shown below, then check it.",
      });
      setHostname("");
      onRegistered(result.data);
    });
  };

  return (
    <Card>
      <form onSubmit={submit}>
        <CardHeader>
          <CardTitle>Add a domain</CardTitle>
          <CardDescription>
            Your municipality&rsquo;s own address, such as portal.yourtown.gov.ph. It serves
            nothing until its DNS records are verified.
          </CardDescription>
        </CardHeader>
        <CardContent className="mt-4">
          <Field data-invalid={error !== undefined}>
            <FieldLabel htmlFor="domain-hostname">Hostname</FieldLabel>
            <Input
              id="domain-hostname"
              name="hostname"
              value={hostname}
              placeholder="portal.yourtown.gov.ph"
              aria-invalid={error !== undefined}
              disabled={pending}
              onChange={(event) => setHostname(event.target.value)}
            />
            <FieldDescription>The whole hostname, with no https:// and no path.</FieldDescription>
            <FieldError>{error}</FieldError>
          </Field>
        </CardContent>
        <CardFooter className="mt-4">
          <Button type="submit" disabled={pending}>
            {pending ? "Adding…" : "Add domain"}
          </Button>
        </CardFooter>
      </form>
    </Card>
  );
}

function DomainCard({
  domain,
  controls,
  minimumIntervalMs,
  onChanged,
}: {
  domain: DomainPayload;
  controls: DomainControls;
  minimumIntervalMs: number;
  onChanged: (domain: DomainPayload) => void;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  // The explanation for a press the minimum interval refused. Cleared by the
  // next press, whatever it does.
  const [tooSoon, setTooSoon] = useState<string | null>(null);
  const state = domainStatePresentation(domain);
  const isCustom = domain.domainType === "CUSTOM_DOMAIN";
  const givenUp = isGivenUp(domain);

  const recheck = () =>
    startTransition(async () => {
      setTooSoon(null);

      const result = await apiFetch<DomainPayload>(`/api/domains/${domain.id}/verify`, {
        method: "POST",
      });

      if (!result.ok) {
        reportApiFailure(result.error);
        // A failure is not proof that nothing moved: the verify route can
        // answer 500 after the DNS proof has committed (`DomainActivationThrew`),
        // and it flushes the tenant's cached reads before it does. Re-reading
        // is what keeps this card from showing the row as it was.
        router.refresh();

        return;
      }

      const outcome = recheckOutcome(domain, result.data, minimumIntervalMs);

      if (outcome.kind === "TOO_SOON") {
        // Criterion 3: refused by the interval, and said so — the route
        // returned the stored result, which would otherwise read as a check
        // that found the same thing again.
        // Worded from the outcome rather than from the interval's current
        // length, so a change to `MINIMUM_VERIFICATION_INTERVAL_MS` cannot make
        // this sentence untrue.
        const what =
          outcome.half === "VERIFICATION"
            ? "This domain's DNS was checked too recently"
            : "The hosting provider was asked about this domain too recently";

        setTooSoon(
          `${what}, so it was not checked again. The result below is from that last ` +
            `attempt. You can check again after ${formatDomainTimestamp(outcome.retryAt)}.`,
        );
      } else {
        toast.success(`${result.data.hostname} was checked.`);
      }

      onChanged(result.data);
    });

  const makePrimary = () =>
    startTransition(async () => {
      const result = await apiFetch<DomainPayload>(`/api/domains/${domain.id}/primary`, {
        method: "POST",
      });

      if (!result.ok) {
        reportApiFailure(result.error);

        return;
      }

      toast.success(`${result.data.hostname} is now your primary address.`);
      onChanged(result.data);
    });

  // Offered only where the route would accept it: a re-check of a domain that
  // is already serving does nothing, promotion needs a verified, serving
  // domain (ticket 141), and a platform subdomain is no custom domain's lifecycle —
  // every one of those routes answers it `NOT_FOUND`.
  const canRecheck = controls.recheck && isCustom && domain.status !== "ACTIVE";
  const canPromote =
    controls.makePrimary && !domain.isPrimary && domain.isVerified && domain.isActive;
  const canRemove = controls.remove && isCustom;
  const records = isCustom && domain.status !== "ACTIVE";

  return (
    <Card aria-label={domain.hostname} data-primary={domain.isPrimary || undefined}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <span className="font-mono">{domain.hostname}</span>
          {domain.isPrimary ? <Badge>Primary</Badge> : null}
        </CardTitle>
        <CardDescription className="flex flex-wrap items-center gap-2">
          <DomainStateBadge label={state.label} tone={state.tone} />
          {domain.verificationCheckedAt !== null ? (
            <span>Last checked {formatDomainTimestamp(domain.verificationCheckedAt)}</span>
          ) : isCustom ? (
            <span>Not checked yet</span>
          ) : null}
          {/* The provider half's own clock, which is what the interval reads
              for a proven, dark domain (ticket 139). */}
          {domain.activationAttemptedAt !== null && domain.status !== "ACTIVE" ? (
            <span>
              Hosting provider last asked {formatDomainTimestamp(domain.activationAttemptedAt)}
            </span>
          ) : null}
        </CardDescription>
        {domain.isPrimary ? (
          <CardAction className="text-sm text-muted-foreground">
            Invitations and links use this address.
          </CardAction>
        ) : null}
      </CardHeader>

      <CardContent className="mt-4 flex flex-col gap-4">
        {state.reasons.length > 0 ? (
          <ul className="flex flex-col gap-1 text-sm" aria-label="Status details">
            {state.reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        ) : null}

        {tooSoon !== null ? (
          <p role="status" className="text-sm font-medium">
            {tooSoon}
          </p>
        ) : null}

        {records && domain.dnsRecords.length > 0 ? (
          <DnsRecordTable
            records={domain.dnsRecords}
            caption="Create these records at your DNS provider."
          />
        ) : null}

        {records && domain.activationRequiredRecords.length > 0 ? (
          <DnsRecordTable
            records={domain.activationRequiredRecords}
            caption="The hosting provider also requires these records."
          />
        ) : null}

        {isCustom && domain.status === "ACTIVE" && domain.dnsRecords.length > 0 ? (
          <details className="text-sm">
            <summary className="cursor-pointer text-muted-foreground">
              DNS records (keep these in place)
            </summary>
            <div className="mt-2">
              <DnsRecordTable records={domain.dnsRecords} caption="This domain's records." />
            </div>
          </details>
        ) : null}
      </CardContent>

      {canRecheck || canPromote || canRemove ? (
        <CardFooter className="mt-4 flex flex-wrap gap-2">
          {canRecheck ? (
            <Button type="button" disabled={pending} onClick={recheck}>
              {pending ? "Checking…" : givenUp ? "Check now and resume checks" : "Check again"}
            </Button>
          ) : null}
          {canPromote ? (
            <Button type="button" variant="outline" disabled={pending} onClick={makePrimary}>
              Make primary
            </Button>
          ) : null}
          {canRemove ? <RemoveDomainDialog domain={domain} onRemoved={onChanged} /> : null}
        </CardFooter>
      ) : null}
    </Card>
  );
}

/**
 * Retiring an address (ticket 141). Confirmed in a dialog, because it is the one
 * control here a mistake is not undoable from: the row stays, but a retired
 * hostname cannot be registered again (ticket 143).
 */
function RemoveDomainDialog({
  domain,
  onRemoved,
}: {
  domain: DomainPayload;
  onRemoved: (domain: DomainPayload) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();

  const remove = () =>
    startTransition(async () => {
      const result = await apiFetch<DomainPayload>(`/api/domains/${domain.id}`, {
        method: "DELETE",
      });

      if (!result.ok) {
        reportApiFailure(result.error);

        return;
      }

      toast.success(`${result.data.hostname} is removed.`, {
        description: "It no longer serves this municipality.",
      });
      onRemoved(result.data);
      setOpen(false);
    });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline">
          Remove
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Remove {domain.hostname}?</DialogTitle>
          <DialogDescription>
            It stops serving your municipality straight away, and anyone using it will no
            longer reach you there. Its history is kept, but the address cannot be added back.
            {domain.isPrimary
              ? " It is your primary address; choose another one as primary afterwards."
              : ""}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" disabled={pending} onClick={remove}>
            {pending ? "Removing…" : "Remove domain"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
