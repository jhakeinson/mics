"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import type { UserActivationPayload, UserPayload } from "@/app/api/users/payload";
import { reportApiFailure } from "@/components/failure/report-api-failure";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { apiFetch } from "@/lib/api/fetch";

/**
 * Closing an account, or opening it again (PRD §56.2).
 *
 * Confirmed in a dialog rather than on the click, because it takes somebody's
 * access away immediately and that is not obvious from a toggle. The copy says
 * what deactivating actually does: access stops on the next request rather than
 * whenever a token happens to refresh (§16.5), nothing is deleted, the barangay
 * assignment is kept, and it is reversible without a new invitation.
 *
 * One dialog for both directions, matching the one route behind it: a
 * reactivation an administrator cannot find is a deactivation they cannot undo.
 */

/** The copy for each direction, so neither describes the other's consequence. */
const COPY = {
  ACTIVE: {
    action: "Reactivate",
    pending: "Reactivating…",
    title: "Reactivate this account?",
    description:
      "They can sign in again straight away, with the role and barangay they had. No new invitation is needed.",
    confirmed: "The account is active again.",
    variant: "default",
  },
  INACTIVE: {
    action: "Deactivate",
    pending: "Deactivating…",
    title: "Deactivate this account?",
    description:
      "Their access stops on their next request, not whenever their session expires. Nothing is deleted — their barangay assignment and everything they have done is kept — and you can reactivate them at any time.",
    confirmed: "The account is closed. Access stopped immediately.",
    variant: "destructive",
  },
} as const satisfies Record<
  UserPayload["status"],
  { readonly variant: "default" | "destructive" } & Record<string, unknown>
>;

export function UserActivationDialog({ user }: { user: UserPayload }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();

  /** The state this button moves the account to, which is the other one. */
  const status = user.status === "ACTIVE" ? "INACTIVE" : "ACTIVE";
  const copy = COPY[status];

  const submit = () =>
    startTransition(async () => {
      const result = await apiFetch<UserActivationPayload>(
        `/api/users/${user.id}/status`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status }),
        },
      );

      if (!result.ok) {
        reportApiFailure(result.error);

        return;
      }

      if (result.data.membershipApplied) {
        toast.success(copy.confirmed);
      } else {
        /*
         * The half that closes the account held and the half that revokes the
         * Clerk membership did not, which only a deactivation can report
         * (`setUserActivation`). Said as a warning and not an error, because it
         * is not a failure to act: the account is closed to every request. What
         * is left is the convergence, and an operator's `pnpm
         * db:mirror:reconcile` (#62) is what finishes it.
         */
        toast.warning("The account is closed, but its sign-in membership is not revoked.", {
          description:
            "Access has already stopped. Ask an administrator to reconcile the sign-in system.",
        });
      }

      setOpen(false);
      // Re-read rather than patched in place: the row set belongs to the
      // address (CODING_STANDARDS 6.5), and a status filter may no longer
      // match this row.
      router.refresh();
    });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          {copy.action}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => setOpen(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant={copy.variant}
            disabled={pending}
            onClick={submit}
          >
            {pending ? copy.pending : copy.action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
