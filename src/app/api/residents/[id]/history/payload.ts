import type { AuditEntryPayload } from "@/app/api/audit-logs/payload";

/**
 * One resident's change history on the wire (PRD §46, §82; #105).
 *
 * A file of its own rather than an export of `./route.ts`, as
 * `../../payload.ts` is: a route module's exports are Next's, and the record's
 * page has to name this shape to render it.
 *
 * The entries are `AuditEntryPayload` unchanged — the audit trail's own
 * serialisation, where §73's restriction is applied and #104's labelling
 * happens — so an entry read here and the same entry read through
 * `/api/audit-logs` cannot say different things.
 */
export type ResidentHistoryPayload = {
  /** The entries, newest first. */
  entries: readonly AuditEntryPayload[];
  /**
   * How many entries this record's history holds for this reader, not how many
   * this page does — counted in the database beside the window, so the screen
   * can say whether there is another page (CODING_STANDARDS 4.7).
   */
  total: number;
  limit: number;
  offset: number;
};
