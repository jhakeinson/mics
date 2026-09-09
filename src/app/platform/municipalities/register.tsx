"use client";

import { useState } from "react";

import type { MunicipalityPayload } from "@/app/api/municipalities/payload";

import { CreateMunicipalityForm } from "./create-form";
import { MunicipalityTable } from "./municipality-table";

/**
 * The register's client state, so the row a create or a retry answers with
 * replaces the one on screen without a round trip through the server render.
 *
 * The list is seeded from the server's own read of `/api/municipalities`
 * (ADR-0001's amendment), so the first paint is the authorized answer rather
 * than a loading state.
 */
export function MunicipalityRegister({ initial }: { initial: MunicipalityPayload[] }) {
  const [municipalities, setMunicipalities] = useState(initial);

  /** Newest first, matching the order the repository returns. */
  const upsert = (municipality: MunicipalityPayload) =>
    setMunicipalities((current) => [
      municipality,
      ...current.filter((row) => row.id !== municipality.id),
    ]);

  return (
    <>
      <CreateMunicipalityForm onProvisioned={upsert} />
      <MunicipalityTable municipalities={municipalities} onRetried={upsert} />
    </>
  );
}
