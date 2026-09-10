import { ORGANIZATION_ROLES, type OrganizationRole } from "@/lib/auth/scope";

import { USER_STATUSES } from "@/modules/users/contract";

/**
 * The words §56's table uses for a role and a status, and the one place they are
 * written (PRD §56, §91).
 *
 * Clerk's keys are `org:barangay_employee`; §56's own example table says
 * "Barangay Employee". Both are the domain's vocabulary — one is the identifier
 * and the other is what a municipal administrator reads — and mapping between
 * them belongs beside the screen that shows it rather than in the contract the
 * route parses.
 *
 * Total over the closed sets, so a fifth role added to §21.2 is a compile error
 * here rather than a row rendering a raw Clerk key.
 *
 * A separate file from the table, and importing nothing but the two closed sets,
 * so both the server-rendered table and the `"use client"` dialogs can use it
 * without either pulling the other's dependencies (CODING_STANDARDS 6.6).
 */

export const ROLE_LABELS: Readonly<Record<OrganizationRole, string>> = {
  "org:municipal_admin": "Municipal Admin",
  "org:municipal_employee": "Municipal Employee",
  "org:barangay_admin": "Barangay Admin",
  "org:barangay_employee": "Barangay Employee",
};

const ROLE_LABEL_SET: ReadonlySet<string> = new Set(ORGANIZATION_ROLES);

/**
 * A role as a person reads it, or the key itself.
 *
 * The fallback is not dead code. The role set is Clerk's and instance-wide
 * (§16.4), so a role added there before it is added here reaches the mirror and
 * therefore this table — and showing the key is more use to an administrator
 * than showing nothing (CODING_STANDARDS 2.1). `resolveScope` already reads
 * such a role as no access, so nothing is granted by displaying it.
 */
export function roleLabel(role: string): string {
  return ROLE_LABEL_SET.has(role) ? ROLE_LABELS[role as OrganizationRole] : role;
}

/**
 * §56's own column, in §56.2's terms rather than the column's. "Active" and
 * "Inactive" are what the PRD's example table shows.
 */
export const STATUS_LABELS: Readonly<Record<(typeof USER_STATUSES)[number], string>> = {
  ACTIVE: "Active",
  INACTIVE: "Inactive",
};

/**
 * What the barangay column says for a user who has none, which is two different
 * facts §56 shows in one column.
 *
 * A municipality-wide role belongs to the municipality — §56's example table
 * writes "Municipality" in that cell. A barangay-scoped role with nothing
 * assigned is §56.1's newly accepted member, and saying so is the whole point
 * of the screen: until a barangay is assigned they have no access
 * (CODING_STANDARDS 1.4), and an administrator has to be able to see who is
 * waiting.
 */
export const MUNICIPALITY_WIDE_BARANGAY_LABEL = "Municipality";
export const UNASSIGNED_BARANGAY_LABEL = "No barangay yet — no access";
