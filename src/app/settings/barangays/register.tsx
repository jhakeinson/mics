"use client";

import { useState } from "react";

import type {
  BarangayListPayload,
  BarangayPayload,
} from "@/app/api/barangays/payload";

import { BarangayTable } from "./barangay-table";
import { CreateBarangayForm } from "./create-form";

/**
 * The roster's client state, so the row a create, an edit or an activation
 * change answers with replaces the one on screen without a round trip through
 * the server render.
 *
 * The list is seeded from the server's own read of `/api/barangays`
 * (ADR-0001's amendment), so the first paint is the authorized answer rather
 * than a loading state.
 *
 * The form is rendered only for a caller who may submit it (§63,
 * CODING_STANDARDS 1.6). That is the UX half; `POST /api/barangays` checks
 * `org:barangay:create` for itself.
 */
export function BarangayRegister({
  initial,
  mayCreate,
  mayUpdate,
}: {
  initial: BarangayListPayload;
  mayCreate: boolean;
  mayUpdate: boolean;
}) {
  const [barangays, setBarangays] = useState(initial.barangays);

  /**
   * A row already on screen is replaced where it is. A row that is not there
   * yet is the one just created, and it is inserted by name rather than
   * appended, because the read is ordered by name and a new barangay appearing
   * at the bottom would contradict that the next time the page is loaded.
   */
  const upsert = (barangay: BarangayPayload) =>
    setBarangays((current) =>
      current.some((row) => row.id === barangay.id)
        ? current.map((row) => (row.id === barangay.id ? barangay : row))
        : [...current, barangay].sort((a, b) => a.name.localeCompare(b.name)),
    );

  return (
    <>
      {mayCreate ? <CreateBarangayForm onCreated={upsert} /> : null}
      <BarangayTable
        barangays={barangays}
        mayUpdate={mayUpdate}
        onChanged={upsert}
      />
    </>
  );
}
