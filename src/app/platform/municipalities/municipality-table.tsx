"use client";

import { useState } from "react";

import type { MunicipalityPayload } from "@/app/api/municipalities/payload";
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
import { EditMunicipalityDialog } from "./edit-dialog";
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

export function MunicipalityTable({
  municipalities,
  onChanged,
}: {
  municipalities: MunicipalityPayload[];
  /** A row a retry, an edit or an archive answered with, to replace in place. */
  onChanged: (municipality: MunicipalityPayload) => void;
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
                {/*
                  An archived municipality is read-only here: §21.4 has no
                  permission that restores one, so offering an edit would
                  promise a state the platform cannot return it to. Hiding both
                  is the UX half — the handlers refuse independently (§63,
                  CODING_STANDARDS 1.6).
                */}
                {municipality.status === "ARCHIVED" ? null : (
                  <EditMunicipalityDialog municipality={municipality} onEdited={onChanged} />
                )}
                {municipality.status === "ACTIVE" ? (
                  <ArchiveMunicipalityDialog
                    municipality={municipality}
                    onArchived={onChanged}
                  />
                ) : null}
              </div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
