"use client";

import { useState } from "react";

import type {
  DomainPayload,
  MunicipalityListPayload,
  MunicipalityPayload,
} from "@/app/api/municipalities/payload";

import { CreateMunicipalityForm } from "./create-form";
import { MunicipalityTable } from "./municipality-table";

/**
 * The register's client state, so the row a create or a retry answers with —
 * and the hostname an assignment answers with (#31) — replaces the one on
 * screen without a round trip through the server render.
 *
 * The list is seeded from the server's own read of `/api/municipalities`
 * (ADR-0001's amendment), so the first paint is the authorized answer rather
 * than a loading state.
 */
export function MunicipalityRegister({
  initial,
  rootDomain,
  scopeKey,
}: {
  initial: MunicipalityListPayload;
  /** This deployment's root domain, read from the environment on the server (§8.2). */
  rootDomain: string;
  /** ADR-0004's key, for the one read the invitation dialog makes (#68). */
  scopeKey: string | null;
}) {
  const [municipalities, setMunicipalities] = useState(initial.municipalities);
  const [domains, setDomains] = useState(initial.domains);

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

  /**
   * A newly assigned hostname is appended, and the one it replaces — there is
   * none, because assigning is the only thing that writes here — is not looked
   * for. Prepending would contradict the read's primary-first order.
   */
  const addDomain = (domain: DomainPayload) =>
    setDomains((current) => [...current, domain]);

  return (
    <>
      <CreateMunicipalityForm onProvisioned={upsert} />
      <MunicipalityTable
        municipalities={municipalities}
        domains={domains}
        rootDomain={rootDomain}
        scopeKey={scopeKey}
        onChanged={upsert}
        onAssigned={addDomain}
      />
    </>
  );
}
