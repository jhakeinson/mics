"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import type { InvitationPayload } from "@/app/api/users/invitations/payload";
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
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { apiFetch } from "@/lib/api/fetch";

import {
  EMPTY_INVITE_VALUES,
  INVITE_ROLE_OPTIONS,
  inviteFieldErrors,
  inviteSubmission,
  type InviteFieldErrors,
  type InviteFormValues,
} from "./invite-form";

/**
 * §56.1's invitation, as the screen a municipal administrator sends it from
 * (PRD §56.1, §21.2, §85; #65).
 *
 * An address and a role, which is the whole of `inviteUserInput`. There is no
 * barangay field and its absence is the point: a new member arrives with a role
 * and no barangay, which is no access at all until the assignment this screen's
 * own copy describes (§22.1, CODING_STANDARDS 1.4). Inviting somebody straight
 * into a scope would invent an assignment nobody made, and the contract has
 * nowhere to put one.
 *
 * There is no way to create a user here either. §21.3 declares no
 * `org:user:create`, and this form does not work around it: it asks Clerk to
 * send an invitation, and the person comes into existence when *they* accept it
 * and set their own credentials. The mirror row follows from the membership
 * webhook (§16.3) and from nothing this dialog does, which is why the toast
 * below says the invitee is not on the list yet rather than implying they are.
 *
 * The state and the pending flag are the component's own — ADR-0001's
 * consequence of writing through `/api/*` rather than a Server Action, so there
 * is no `useActionState` to get them from. The decisions are in
 * `./invite-form`, which is pure.
 *
 * Nothing here says how many colleagues are left to invite, and that is not an
 * oversight: Clerk's free tier caps an organization at five memberships (#60),
 * which is a property of the platform's plan rather than of the municipality,
 * and this build has no count to show. It is worth knowing before a demo — an
 * organization that is already full refuses the invitation at Clerk, and the
 * administrator sees §85's message.
 *
 * Rendering this control at all is the caller's decision, from
 * `./access.ts`'s `mayInvite`. The route refuses the same caller independently
 * (§63, CODING_STANDARDS 1.6) — hiding a control is not what stops anybody.
 */
export function InviteUserDialog() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<InviteFormValues>(EMPTY_INVITE_VALUES);
  const [errors, setErrors] = useState<InviteFieldErrors>({});
  const [pending, startTransition] = useTransition();

  const reset = (next: boolean) => {
    setOpen(next);

    if (!next) {
      setValues(EMPTY_INVITE_VALUES);
      setErrors({});
    }
  };

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    // The same contract the route parses, so a typo is caught before a request.
    // A courtesy, not the check (§63).
    const submission = inviteSubmission(values);

    if (!submission.ok) {
      setErrors(submission.errors);

      return;
    }

    setErrors({});

    startTransition(async () => {
      const result = await apiFetch<InvitationPayload>("/api/users/invitations", {
        method: "POST",
        // No organization and no municipality in the body: the invitation is
        // issued for the hostname's tenant and there is no field that could
        // name another (§14, CODING_STANDARDS 1.1).
        headers: { "content-type": "application/json" },
        body: JSON.stringify(submission.data),
      });

      if (!result.ok) {
        // The refusals the browser could not have produced for itself: an
        // address that is already a member, and one that already has an
        // invitation waiting. Both land on the input the administrator typed,
        // with the values left as they are so the fix is one edit rather than a
        // re-entry (§85, ADR-0015).
        const blamed = inviteFieldErrors(result.error);

        if (blamed === null) {
          reportApiFailure(result.error);
        } else {
          setErrors(blamed);
        }

        return;
      }

      toast.success(`The invitation is on its way to ${result.data.emailAddress}.`, {
        // Said rather than implied. Nothing about the staff list changes until
        // the invitee accepts and the membership webhook mirrors them (§16.3,
        // #58), so a screen that returned an administrator to a list with the
        // invitee on it would be lying about what just happened.
        description:
          "They are not on this list yet. They appear once they accept and set their own password, and they have no access until you assign them a barangay.",
      });
      reset(false);
      // Re-read rather than left as it was: the row set belongs to the address
      // (CODING_STANDARDS 6.5), and this is also what makes the list the
      // administrator lands back on the server's current answer rather than a
      // stale one they might read the invitee's absence into.
      router.refresh();
    });
  };

  const invalid = (field: keyof InviteFieldErrors) => errors[field] !== undefined;

  return (
    <Dialog open={open} onOpenChange={reset}>
      <DialogTrigger asChild>
        <Button type="button">Invite a colleague</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Invite a colleague</DialogTitle>
          <DialogDescription>
            They receive an email, set their own password, and appear on this
            list once they have accepted. You choose their role now and their
            barangay after they arrive.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={submit} className="flex flex-col gap-6">
          <Field data-invalid={invalid("emailAddress") ? true : undefined}>
            <FieldLabel htmlFor="invite-email">Email address</FieldLabel>
            <Input
              id="invite-email"
              name="emailAddress"
              type="email"
              autoComplete="off"
              placeholder="ana.reyes@sanroque.gov.ph"
              value={values.emailAddress}
              aria-invalid={invalid("emailAddress")}
              disabled={pending}
              onChange={(event) =>
                setValues((current) => ({ ...current, emailAddress: event.target.value }))
              }
            />
            <FieldDescription>
              The invitation is sent here. You never set their password — they do.
            </FieldDescription>
            <FieldError>{errors.emailAddress}</FieldError>
          </Field>

          <Field data-invalid={invalid("role") ? true : undefined}>
            <FieldLabel htmlFor="invite-role">Role</FieldLabel>
            {/*
              §21.2's four roles and nothing else — `INVITE_ROLE_OPTIONS` is
              derived from the same closed list the contract enforces and the
              route parses again, so a role Clerk does not define never leaves
              the browser.
            */}
            <Select
              // Controlled throughout, `""` included: Radix shows the
              // placeholder for an empty value, so there is no first pick that
              // quietly turns an uncontrolled select into a controlled one and
              // no reset that turns it back.
              value={values.role}
              onValueChange={(role) => setValues((current) => ({ ...current, role }))}
              disabled={pending}
            >
              <SelectTrigger id="invite-role" aria-invalid={invalid("role")}>
                <SelectValue placeholder="Choose a role" />
              </SelectTrigger>
              <SelectContent>
                {INVITE_ROLE_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription>
              A barangay role arrives with no barangay, so it has no access until
              you assign one.
            </FieldDescription>
            <FieldError>{errors.role}</FieldError>
          </Field>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => reset(false)}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? "Sending…" : "Send invitation"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
