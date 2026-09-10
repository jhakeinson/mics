import Link from "next/link";

import type { BarangayPayload } from "@/app/api/barangays/payload";
import type { UserPayload } from "@/app/api/users/payload";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { barangayApplies, USER_SORTS, type UserListQuery, type UserSort } from "@/modules/users/contract";

import { AssignUserDialog } from "./assignment-dialog";
import { UserActivationDialog } from "./activation-dialog";
import { DroppedScopeWarning } from "./dropped-scope-warning";
import {
  MUNICIPALITY_WIDE_BARANGAY_LABEL,
  roleLabel,
  STATUS_LABELS,
  UNASSIGNED_BARANGAY_LABEL,
} from "./labels";
import { nextDirection, userListSearch } from "./query";

/**
 * §56's table: every member with their role, barangay and status.
 *
 * A server component. The row set arrives already filtered, sorted and paged by
 * the query (CODING_STANDARDS 4.7), and the column headers are *links* rather
 * than click handlers — the sort is part of the address, so the ordered view can
 * be linked and reloaded (§50.1, CODING_STANDARDS 6.5).
 *
 * Both actions are absent for a caller who may not perform them, which is the
 * UX half of §63: the routes refuse them independently, and a row of buttons
 * that always fail is not a useful thing to render (CODING_STANDARDS 1.6). A
 * barangay administrator holds `org:user:read` and neither write, so they see
 * the list and no controls at all.
 *
 * A deactivated account is listed rather than hidden, and carries its
 * reactivation beside it — which is the whole reason §56.2 is a status and not a
 * deletion: somebody on leave has to be findable to be brought back.
 */

/** Which of §56's columns each sort key orders, in the order the table shows them. */
const SORTABLE: Readonly<Record<UserSort, string>> = {
  role: "Role",
  barangay: "Barangay",
  status: "Status",
  joined: "Member since",
};

const STATUS_VARIANT: Record<UserPayload["status"], "default" | "secondary"> = {
  ACTIVE: "default",
  // `secondary` as `INACTIVE` is on the barangay roster: a closed account is a
  // settled state, not something needing attention. The colours resolve through
  // the design tokens, so the municipality's palette re-themes them
  // (CODING_STANDARDS 6.2).
  INACTIVE: "secondary",
};

/** The arrow a sorted column carries, and nothing on the others. */
function SortIndicator({ query, column }: { query: UserListQuery; column: UserSort }) {
  if (query.sort !== column) {
    return null;
  }

  return (
    <span aria-hidden className="ml-1 text-muted-foreground">
      {query.direction === "asc" ? "↑" : "↓"}
    </span>
  );
}

/**
 * What §56's barangay column says, which is three different facts.
 *
 * A municipality-wide role belongs to the municipality; a barangay-scoped one
 * belongs to its barangay; and a barangay-scoped one with nothing assigned is
 * §56.1's newly accepted member, who has no access until an administrator acts
 * (CODING_STANDARDS 1.4). The third is the one worth stating loudly — it is
 * what the screen exists to surface.
 *
 * The unassigned state has a fourth reading beside it rather than instead of
 * it: a member whose invited barangay was deactivated before they accepted is
 * unassigned for a reason the administrator did not choose, and the warning says
 * which barangay it was (#66, `DroppedScopeWarning`). Beside, because the state
 * is the same state and the fix is the same fix — the explanation is an
 * addition, not a different cell.
 */
function BarangayCell({ user }: { user: UserPayload }) {
  if (user.barangayName !== null) {
    return <>{user.barangayName}</>;
  }

  if (!barangayApplies(user.role)) {
    return <span className="text-muted-foreground">{MUNICIPALITY_WIDE_BARANGAY_LABEL}</span>;
  }

  return (
    <span className="flex items-center gap-1.5">
      <span className="font-medium text-destructive">{UNASSIGNED_BARANGAY_LABEL}</span>
      {user.droppedBarangayName === null ? null : (
        <DroppedScopeWarning barangayName={user.droppedBarangayName} />
      )}
    </span>
  );
}

export function UserTable({
  users,
  query,
  barangays,
  mayAssign,
  mayDeactivate,
}: {
  users: readonly UserPayload[];
  query: UserListQuery;
  barangays: readonly BarangayPayload[];
  mayAssign: boolean;
  mayDeactivate: boolean;
}) {
  const actionable = mayAssign || mayDeactivate;

  if (users.length === 0) {
    return (
      <p className="text-muted-foreground">
        No accounts match these filters. Members appear here once they accept
        their invitation.
      </p>
    );
  }

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Account</TableHead>
          {USER_SORTS.map((column) => (
            <TableHead key={column}>
              <Link
                href={userListSearch(query, {
                  sort: column,
                  direction: nextDirection(query, column),
                })}
                aria-label={`Sort by ${SORTABLE[column].toLowerCase()}`}
                className="hover:underline"
              >
                {SORTABLE[column]}
                <SortIndicator query={query} column={column} />
              </Link>
            </TableHead>
          ))}
          {actionable ? <TableHead className="text-right">Actions</TableHead> : null}
        </TableRow>
      </TableHeader>
      <TableBody>
        {users.map((user) => (
          <TableRow key={user.id}>
            {/*
              The mirror holds no name: §16.2 mirrors what Clerk asserts about a
              membership, and the person's name and email are Clerk's own user
              record. The account identifier is what this table can truthfully
              show.
            */}
            <TableCell className="font-mono text-xs">{user.clerkUserId}</TableCell>
            <TableCell className="font-medium">{roleLabel(user.role)}</TableCell>
            <TableCell>
              <BarangayCell user={user} />
            </TableCell>
            <TableCell>
              <Badge variant={STATUS_VARIANT[user.status]}>
                {STATUS_LABELS[user.status]}
              </Badge>
            </TableCell>
            <TableCell>
              {new Date(user.createdAt).toLocaleDateString("en-PH", {
                year: "numeric",
                month: "short",
                day: "numeric",
                timeZone: "Asia/Manila",
              })}
            </TableCell>
            {actionable ? (
              <TableCell>
                <div className="flex justify-end gap-2">
                  {mayAssign ? (
                    <AssignUserDialog user={user} barangays={barangays} />
                  ) : null}
                  {mayDeactivate ? <UserActivationDialog user={user} /> : null}
                </div>
              </TableCell>
            ) : null}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
