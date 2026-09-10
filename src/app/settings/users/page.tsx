import type { Metadata } from "next";

import type { BarangayListPayload } from "@/app/api/barangays/payload";
import type { UserListPayload } from "@/app/api/users/payload";
import { ApiErrorAlert } from "@/components/failure/api-error-alert";
import { FailureState } from "@/components/failure/failure-state";
import { serverApiFetch } from "@/lib/api/server-fetch";
import { DEFAULT_USER_PAGE_SIZE, userListQuery } from "@/modules/users/contract";

import { userAccess } from "./access";
import { InviteUserDialog } from "./invite-dialog";
import { UserFilters } from "./user-filters";
import { UserPagination } from "./user-pagination";
import { UserTable } from "./user-table";
import { userListParams } from "./query";

export const metadata: Metadata = {
  title: "Users",
  description: "The people who work in this municipality's system, and what they can reach.",
};

/**
 * The screen a municipal administrator runs their staff from (PRD §56, §21.3;
 * #61).
 *
 * A server component that queries nothing of its own: it reads `/api/users` as
 * the signed-in user, so the §21.3 checks governing that route govern the page
 * too and there is no privileged internal path beside it (ADR-0001's
 * amendment). Every write goes back through the same routes, which refuse the
 * caller independently of what this page rendered (§63,
 * CODING_STANDARDS 1.6).
 *
 * The municipality is the hostname's throughout. There is no id in the path,
 * none in the read and none in any write — the repository builds the predicate
 * from the resolved context (§61, CODING_STANDARDS 1.1) — so this screen has no
 * way to spell another municipality's staff.
 *
 * The filter, sort and page are parsed from the URL and passed on to the API
 * unchanged, which is what keeps them in one place: the address is the state
 * (§50.1, CODING_STANDARDS 6.5), the query does the work (4.7), and a reload or
 * a shared link comes back as the same view. The parse here is also what stops
 * an unparseable address becoming a 500 — zod's defaults turn a missing or
 * malformed parameter into the first page (CODING_STANDARDS 2.1) — and the
 * route parses the same schema again for itself.
 */
export default async function UsersPage({
  searchParams,
}: PageProps<"/settings/users">) {
  const access = await userAccess();

  if (access === null) {
    return (
      <FailureState
        title="This page is not available"
        message="Your account cannot see this municipality's users. Ask a municipal administrator if you need to."
      />
    );
  }

  // `catch` rather than `parse`: the address is untrusted input, and an
  // administrator who hand-edited a parameter should get the first page rather
  // than an error boundary (CODING_STANDARDS 2.1).
  const query = userListQuery
    .catch({
      sort: "role",
      direction: "asc",
      limit: DEFAULT_USER_PAGE_SIZE,
      offset: 0,
    })
    .parse(await searchParams);

  const [list, roster] = await Promise.all([
    // `no-store`: ADR-0004's cache key is the tenant and the actor's scope, and
    // the staff list is not one of its declared sections, so a cached page
    // would outlive the assignment or the deactivation that changed it and keep
    // showing somebody as active after their access stopped.
    serverApiFetch<UserListPayload>(`/api/users${userListParams(query)}`, {
      cache: "no-store",
    }),
    // Only for a municipality-wide caller: `org:barangay:read` is not granted
    // to a barangay administrator (§21.3), so asking on their behalf would be a
    // read we know will be refused. Without it they get the list and no
    // barangay filter, which is right — every row they can see is in their own
    // barangay already.
    access.municipalityWide
      ? serverApiFetch<BarangayListPayload>("/api/barangays", { cache: "no-store" })
      : null,
  ]);

  // A refused roster is not a refused page. The list is what this screen is
  // for; the roster only fills the barangay controls, and an administrator who
  // can still see and deactivate their staff is better served than one shown an
  // error because a second read failed.
  const barangays = roster?.ok ? roster.data.barangays : [];

  return (
    <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex flex-col gap-2">
          <h1 className="text-3xl font-semibold tracking-tight">Users</h1>
          <p className="text-muted-foreground">
            {access.municipalityWide
              ? "Everyone who works in this municipality's system. A barangay role has no access at all until a barangay is assigned, so anyone marked as having none is still waiting on you."
              : "Everyone working in your barangay. Roles and access are the municipality's to change."}
          </p>
        </div>
        {/*
          Beside the heading rather than in the table, because §56.1's
          invitation is the screen's action and not a row's — and because it
          leaves the administrator looking at the sentence above, which is where
          the colleague they just invited will land. Who sees it is
          `userManagementAccess`'s answer, not a second reading of the grants.

          The roster is the same one the assignment dialog is built from, read
          once for the page: the invitation now offers a barangay too (#66), and
          a second read on the client would be the same rows twice.
        */}
        {access.mayInvite ? <InviteUserDialog barangays={barangays} /> : null}
      </header>

      <UserFilters
        query={query}
        barangays={barangays}
        municipalityWide={access.municipalityWide}
      />

      {list.ok ? (
        <>
          <UserTable
            users={list.data.users}
            query={query}
            barangays={barangays}
            mayAssign={access.mayAssign}
            mayDeactivate={access.mayDeactivate}
          />
          <UserPagination
            query={query}
            total={list.data.total}
            shown={list.data.users.length}
          />
        </>
      ) : (
        <ApiErrorAlert error={list.error} />
      )}
    </main>
  );
}
