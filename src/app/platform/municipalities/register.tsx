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

  /**
   * A row already on screen is replaced where it is — a retry, an edit or an
   * archive changes its state, not its age, and moving it would contradict the
   * repository's newest-first order. A row that is not there yet is the one
   * just created, which is the newest there is.
   */
  const upsert = (municipality: MunicipalityPayload) =>
    setMunicipalities((current) =>
      current.some((row) => row.id === municipality.id)
        ? current.map((row) => (row.id === municipality.id ? municipality : row))
        : [municipality, ...current],
    );

  return (
    <>
      <CreateMunicipalityForm onProvisioned={upsert} />
      <MunicipalityTable municipalities={municipalities} onChanged={upsert} />
    </>
  );
}
