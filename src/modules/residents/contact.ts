import type { OrganizationPermission } from "@/lib/authorization/permissions";

/**
 * Who may read a resident's contact details (PRD §51, §21.3, §73; #73, #78).
 *
 * One line, in a file of its own, because three surfaces have to agree about
 * it and they sit in three layers: `maySeeMobileNumber` in
 * `src/app/api/residents/authorize.ts` decides whether the number travels on a
 * payload, `src/modules/residents/repository.ts` decides whether a term that
 * looks like one reaches `normalized_phone`, and the registry page decides
 * whether to offer a number as something to type. A repository cannot import
 * from `src/app`, and putting the constant in `./search.ts` would make
 * authorization depend on the search — so it lives on its own, where all three
 * can reach it and none owns it.
 *
 * Free of the database, of zod and of drizzle, so any of those three can name
 * the grant without pulling the others' dependencies in
 * (CODING_STANDARDS 6.6, 8.1).
 */

/**
 * The grant that makes a resident's mobile number readable, and therefore
 * searchable.
 *
 * `org:resident:update`, and the reasoning is §21.3's own shape rather than an
 * analogy: the roles that hold it are the ones that maintain a resident's
 * record — the barangay's own staff and the municipal administrator — and the
 * role that does not is the municipal employee, who reads every barangay for
 * consolidation and has no reason to hold a contact detail. There is no
 * `org:resident:contact:read` in §21.3 to use instead, and inventing one would
 * put a permission in the code that Clerk does not grant, which
 * `permissionsForRole` and `pnpm clerk:roles:check` would then disagree about
 * (ADR-0014).
 *
 * **Seeing a number and confirming one by search are one disclosure**, which
 * is why they are one constant. A caller who may not see a resident's number
 * must not be able to establish it by typing one and watching a row appear
 * (CODING_STANDARDS 7.2).
 */
export const RESIDENT_CONTACT_PERMISSION =
  "org:resident:update" satisfies OrganizationPermission;
