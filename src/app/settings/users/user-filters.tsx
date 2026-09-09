"use client";

import { useRouter } from "next/navigation";

import type { BarangayPayload } from "@/app/api/barangays/payload";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ORGANIZATION_ROLES } from "@/lib/auth/scope";
import {
  UNASSIGNED_BARANGAY,
  USER_STATUSES,
  type UserListQuery,
} from "@/modules/users/contract";

import { ROLE_LABELS, STATUS_LABELS, UNASSIGNED_BARANGAY_LABEL } from "./labels";
import { userListSearch } from "./query";

/**
 * §56's filters: role, barangay and status.
 *
 * Every one of them narrows the *query* — the selection is pushed into the URL
 * and the server answers the new address (CODING_STANDARDS 6.5, 4.7). Nothing
 * here holds a row, and there is no client-side filter over a list already
 * fetched: at §82's scale that would be a page of rows standing in for the
 * whole staff, and the rows it discarded would be rows the caller had already
 * been handed.
 *
 * A client component because a `<select>` is an interaction, not because the
 * state is the client's. `router.push` and not `replace`, so the browser's back
 * button undoes a filter — which is what a person who has narrowed a list too
 * far reaches for.
 *
 * The barangay filter is absent for a caller whose scope is one barangay: every
 * row they can see is already in it, so the control would have one legal value
 * and no effect (§61).
 */

/**
 * The value that means "no filter". Radix's `Select` reserves the empty string
 * for the unselected state, so the unfiltered case needs a value of its own —
 * and it must not collide with `UNASSIGNED_BARANGAY`, which is the opposite
 * request: filter *for* the rows with no barangay.
 */
const ANY = "any";

export function UserFilters({
  query,
  barangays,
  municipalityWide,
}: {
  query: UserListQuery;
  /** The municipality's roster, for the barangay filter. Empty when it is hidden. */
  barangays: readonly BarangayPayload[];
  municipalityWide: boolean;
}) {
  const router = useRouter();

  const narrow = (overrides: Partial<UserListQuery>) =>
    router.push(userListSearch(query, overrides));

  return (
    <div className="flex flex-wrap items-end gap-4">
      <div className="flex flex-col gap-2">
        <Label htmlFor="filter-role">Role</Label>
        <Select
          value={query.role ?? ANY}
          onValueChange={(value) =>
            narrow({ role: value === ANY ? undefined : (value as UserListQuery["role"]) })
          }
        >
          <SelectTrigger id="filter-role" className="w-52">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY}>Any role</SelectItem>
            {ORGANIZATION_ROLES.map((role) => (
              <SelectItem key={role} value={role}>
                {ROLE_LABELS[role]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {municipalityWide ? (
        <div className="flex flex-col gap-2">
          <Label htmlFor="filter-barangay">Barangay</Label>
          <Select
            value={query.barangayId ?? ANY}
            onValueChange={(value) =>
              narrow({ barangayId: value === ANY ? undefined : value })
            }
          >
            <SelectTrigger id="filter-barangay" className="w-64">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ANY}>Any barangay</SelectItem>
              {/*
                The question §56.1 makes this screen worth opening: who has a
                role and no barangay, and therefore no access yet.
              */}
              <SelectItem value={UNASSIGNED_BARANGAY}>
                {UNASSIGNED_BARANGAY_LABEL}
              </SelectItem>
              {barangays.map((barangay) => (
                <SelectItem key={barangay.id} value={barangay.id}>
                  {barangay.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ) : null}

      <div className="flex flex-col gap-2">
        <Label htmlFor="filter-status">Status</Label>
        <Select
          value={query.status ?? ANY}
          onValueChange={(value) =>
            narrow({ status: value === ANY ? undefined : (value as UserListQuery["status"]) })
          }
        >
          <SelectTrigger id="filter-status" className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY}>Any status</SelectItem>
            {USER_STATUSES.map((status) => (
              <SelectItem key={status} value={status}>
                {STATUS_LABELS[status]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}
