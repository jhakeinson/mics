"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";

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
  onRetried,
}: {
  municipalities: MunicipalityPayload[];
  onRetried: (municipality: MunicipalityPayload) => void;
}) {
  const [retrying, setRetrying] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const retry = (municipality: MunicipalityPayload) => {
    setRetrying(municipality.id);

    startTransition(async () => {
      const result = await apiFetch<MunicipalityPayload>(
        `/api/municipalities/${municipality.id}/retry`,
        { method: "POST" },
      );

      setRetrying(null);

      if (!result.ok) {
        toast.error(result.error.message, {
          description: `Reference ${result.error.correlationId}`,
        });

        return;
      }

      onRetried(result.data);

      if (result.data.status === "ACTIVE") {
        toast.success(`${result.data.name} is active.`);
      } else {
        toast.warning(`${result.data.name} is still unfinished.`, {
          description: "Its organization could not be created. Try again shortly.",
        });
      }
    });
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
          <TableHead className="text-right">Action</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {municipalities.map((municipality) => (
          <TableRow key={municipality.id}>
            <TableCell className="font-medium">{municipality.name}</TableCell>
            <TableCell>{municipality.province}</TableCell>
            <TableCell>{municipality.region}</TableCell>
            <TableCell className="font-mono text-xs">{municipality.psgcCode}</TableCell>
            <TableCell>
              <Badge variant={STATUS_VARIANT[municipality.status]}>
                {STATUS_LABEL[municipality.status]}
              </Badge>
            </TableCell>
            <TableCell className="font-mono text-xs">
              {municipality.clerkOrgId ?? "—"}
            </TableCell>
            <TableCell className="text-right">
              {municipality.status === "PROVISIONING" ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() => retry(municipality)}
                >
                  {retrying === municipality.id ? "Retrying…" : "Retry"}
                </Button>
              ) : null}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
