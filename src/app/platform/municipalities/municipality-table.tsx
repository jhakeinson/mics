"use client";

import { useState } from "react";

import type { DomainPayload, MunicipalityPayload } from "@/app/api/municipalities/payload";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { apiFetch } from "@/lib/api/fetch";

import { ArchiveMunicipalityDialog } from "./archive-dialog";
import { AssignSubdomainDialog } from "./assign-subdomain-dialog";
import { EditMunicipalityDialog } from "./edit-dialog";
import { InviteIntoMunicipalityDialog } from "./invite-dialog";
import { reportProvisioningOutcome } from "./outcome";

/**
 * The register, and the surface ADR-0005's intermediate state is visible on
 * (PRD §57).
 *
 * A `PROVISIONING` row is listed rather than hidden, labelled as unfinished,
 * and carries the retry that completes it — which is the whole reason the
 * state exists: a half-created municipality has to be something an
 * administrator can see and act on, not an orphan in one of two systems.
 */

/**
 * The badge each state reads as. `destructive` for `PROVISIONING` because it
 * is the one that needs attention; the colours resolve through the design
 * tokens, so a municipality's palette re-themes them (CODING_STANDARDS 6.2).
 */
/** Derived from the payload rather than the schema: a client component must
 * not pull the Drizzle table definitions into the browser bundle. */
type MunicipalityState = MunicipalityPayload["status"];

const STATUS_VARIANT: Record<MunicipalityState, "default" | "destructive" | "secondary"> = {
  ACTIVE: "default",
  PROVISIONING: "destructive",
  ARCHIVED: "secondary",
};

const STATUS_LABEL: Record<MunicipalityState, string> = {
  ACTIVE: "Active",
  PROVISIONING: "Unfinished",
  ARCHIVED: "Archived",
};

/**
 * One municipality's hostnames, primary first — the order the register read
 * already returns them in, preserved by filtering rather than re-sorting.
 */
function hostnamesOf(domains: DomainPayload[], municipalityId: string): DomainPayload[] {
  return domains.filter((domain) => domain.municipalityId === municipalityId);
}

/**
 * A municipality with no hostname yet is the row an administrator came here to
 * give one to, so it says so rather than showing an empty cell.
 */
function Hostnames({ domains }: { domains: DomainPayload[] }) {
  if (domains.length === 0) {
    return <span className="text-muted-foreground">Not assigned</span>;
  }

  return (
    <ul>
      {domains.map((domain) => (
        <li key={domain.id}>
          {domain.hostname}
          {domain.isPrimary ? <span className="text-muted-foreground"> · primary</span> : null}
        </li>
      ))}
    </ul>
  );
}

export function MunicipalityTable({
  municipalities,
  domains,
  rootDomain,
  scopeKey,
  onChanged,
  onAssigned,
}: {
  municipalities: MunicipalityPayload[];
  /** Every municipality's hostnames, joined to its row by `municipalityId` (§12). */
  domains: DomainPayload[];
  rootDomain: string;
  /** ADR-0004's key, which the invitation dialog's roster read carries (#68). */
  scopeKey: string | null;
  /** A row a retry, an edit or an archive answered with, to replace in place. */
  onChanged: (municipality: MunicipalityPayload) => void;
  onAssigned: (domain: DomainPayload) => void;
}) {
  /**
   * The row a retry is in flight for, which is both the pending flag and the
   * one button to disable: a second row's retry is a different request, and
   * disabling it would be a claim this component has no reason to make.
   */
  const [retrying, setRetrying] = useState<string | null>(null);

  const retry = async (municipality: MunicipalityPayload) => {
    setRetrying(municipality.id);

    const result = await apiFetch<MunicipalityPayload>(
      `/api/municipalities/${municipality.id}/retry`,
      { method: "POST" },
    );

    setRetrying(null);

    const retried = reportProvisioningOutcome(
      result,
      "Its organization still could not be created. Try again shortly.",
    );

    if (retried !== null) {
      onChanged(retried);
    }
  };

  if (municipalities.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">No municipalities yet.</p>
    );
  }

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Province</TableHead>
          <TableHead>Region</TableHead>
          <TableHead>PSGC</TableHead>
          <TableHead>Status</TableHead>
          <TableHead>Hostnames</TableHead>
          <TableHead>Organization</TableHead>
          <TableHead className="text-right">Actions</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {municipalities.map((municipality) => (
          <TableRow key={municipality.id}>
            <TableCell className="font-medium">{municipality.name}</TableCell>
            <TableCell>{municipality.province}</TableCell>
            <TableCell>{municipality.region}</TableCell>
            <TableCell className="font-mono text-xs">
              {municipality.psgcCode ?? "—"}
            </TableCell>
            <TableCell>
              <Badge variant={STATUS_VARIANT[municipality.status]}>
                {STATUS_LABEL[municipality.status]}
              </Badge>
            </TableCell>
            <TableCell className="font-mono text-xs">
              <Hostnames domains={hostnamesOf(domains, municipality.id)} />
            </TableCell>
            <TableCell className="font-mono text-xs">
              {municipality.clerkOrgId ?? "—"}
            </TableCell>
            <TableCell>
              <div className="flex justify-end gap-2">
                {municipality.status === "PROVISIONING" ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={retrying === municipality.id}
                    onClick={() => void retry(municipality)}
                  >
                    {retrying === municipality.id ? "Retrying…" : "Retry"}
                  </Button>
                ) : null}
                {municipality.status === "ACTIVE" ? (
                  // Only an `ACTIVE` municipality can be served, so only it is
                  // offered a hostname. The route refuses the rest whatever this
                  // renders (§63, CODING_STANDARDS 1.6).
                  <AssignSubdomainDialog
                    municipality={municipality}
                    rootDomain={rootDomain}
                    onAssigned={onAssigned}
                  />
                ) : null}
                {/*
                  §21.4's invitation (#68), offered on the rows that can receive
                  one: an unarchived municipality with an organization to invite
                  into and a hostname to send the invitee to. The route checks
                  all three again and names the missing one, so a row that
                  becomes uninvitable between this render and the click is
                  refused with an explanation rather than silently
                  (§63, CODING_STANDARDS 1.6).
                */}
                {municipality.status !== "ARCHIVED" &&
                municipality.clerkOrgId !== null &&
                hostnamesOf(domains, municipality.id).length > 0 ? (
                  <InviteIntoMunicipalityDialog
                    municipality={municipality}
                    scopeKey={scopeKey}
                  />
                ) : null}
                {/*
                  An archived municipality is the end of the register's story:
                  both operations refuse it, and hiding the buttons is only the
                  UX half of that — the handlers enforce it independently (§63,
                  CODING_STANDARDS 1.6).
                */}
                {municipality.status === "ARCHIVED" ? null : (
                  <>
                    <EditMunicipalityDialog municipality={municipality} onEdited={onChanged} />
                    <ArchiveMunicipalityDialog
                      municipality={municipality}
                      onArchived={onChanged}
                    />
                  </>
                )}
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
