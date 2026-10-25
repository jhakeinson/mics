import type { Metadata } from "next";

import type {
  DomainRegisterEntryPayload,
  DomainRegisterPayload,
} from "@/app/api/platform/domains/payload";
import { DomainStateBadge } from "@/components/domains/domain-state-badge";
import {
  domainStatePresentation,
  formatDomainTimestamp,
} from "@/components/domains/domain-state";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { serverApiFetch } from "@/lib/api/server-fetch";

import { domainRegisterAccess } from "./access";

export const metadata: Metadata = {
  title: "Domains",
  description: "Every municipality's addresses, and where each one is in setup.",
};

/**
 * The platform's domain register (PRD §12, §57, §87; ticket 142, criteria 7
 * and 8): every tenant's hostnames in one place, so platform-wide onboarding is
 * manageable without visiting each municipality.
 *
 * A server component that queries nothing of its own: it reads
 * `/api/platform/domains` as the signed-in user, so §21.4's check governs the
 * page exactly as it governs the route (ADR-0001's amendment). Read-only on
 * purpose — a municipality's own domain is its administrators' to verify,
 * promote and retire, and the platform's write is assigning a subdomain, which
 * `/platform/municipalities` already offers.
 *
 * There is no navigation shell yet (ticket 45), so this page is reached by its
 * address.
 */
export default async function DomainRegisterPage() {
  if (!(await domainRegisterAccess())) {
    // An organization member lands here — a municipal administrator holding
    // every `org:domain:*` key included — and so does a signed-in user with no
    // platform grant. Both are told the same thing, and it names nothing behind
    // it (§15, §21.4, CODING_STANDARDS 7.2). `/api/platform/domains` refuses
    // them independently either way (§63, CODING_STANDARDS 1.6).
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot read the platform's domain register. Ask a platform administrator if you need to."
      />
    );
  }

  // `no-store`: the rows move on *tenants'* writes — a verify, a removal, the
  // scheduled re-check — and those flush the tenant's own cached reads, not
  // this one's (ADR-0004). A cached register would be wrong as soon as any
  // municipality pressed anything.
  const result = await serverApiFetch<DomainRegisterPayload>("/api/platform/domains", {
    cache: "no-store",
  });

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Domains</h1>
        <p className="text-muted-foreground">
          Every municipality&rsquo;s addresses and where each is in setup. A
          municipality&rsquo;s own domain is managed by its administrators from its own
          domain settings.
        </p>
      </header>

      {result.ok ? (
        result.data.length === 0 ? (
          <p className="text-muted-foreground">No municipality has a domain yet.</p>
        ) : (
          <DomainRegisterTable entries={result.data} />
        )
      ) : (
        <ApiErrorAlert error={result.error} />
      )}
    </main>
  );
}

function DomainRegisterTable({ entries }: { entries: DomainRegisterEntryPayload[] }) {
  return (
    <Table aria-label="Domain register">
      <TableHeader>
        <TableRow>
          <TableHead>Municipality</TableHead>
          <TableHead>Hostname</TableHead>
          <TableHead>Type</TableHead>
          <TableHead>State</TableHead>
          <TableHead>Last checked</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {entries.map((entry) => {
          const state = domainStatePresentation(entry);

          return (
            <TableRow key={entry.id} aria-label={entry.hostname}>
              <TableCell>{entry.municipalityName}</TableCell>
              <TableCell className="font-mono">
                {entry.hostname}
                {entry.isPrimary ? (
                  <Badge variant="outline" className="ml-2 font-sans">
                    Primary
                  </Badge>
                ) : null}
              </TableCell>
              <TableCell>
                {entry.domainType === "PLATFORM_SUBDOMAIN" ? "Platform subdomain" : "Custom domain"}
              </TableCell>
              <TableCell className="whitespace-normal">
                <DomainStateBadge label={state.label} tone={state.tone} />
                {/* The platform subdomain's sentence is the type column's, said again. */}
                {entry.domainType === "CUSTOM_DOMAIN" && state.reasons.length > 0 ? (
                  <ul className="mt-1 text-xs text-muted-foreground">
                    {state.reasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                ) : null}
              </TableCell>
              <TableCell className="text-muted-foreground">
                {entry.verificationCheckedAt === null
                  ? "—"
                  : formatDomainTimestamp(entry.verificationCheckedAt)}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
