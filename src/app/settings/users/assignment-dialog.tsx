"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import type { BarangayPayload } from "@/app/api/barangays/payload";
import type { UserPayload } from "@/app/api/users/payload";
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
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { apiFetch } from "@/lib/api/fetch";
import { ORGANIZATION_ROLES, type OrganizationRole } from "@/lib/auth/scope";
import {
  barangayApplies,
  isUserAssignmentField,
  UNASSIGNED_BARANGAY,
  userAssignmentInput,
  type UserAssignmentField,
} from "@/modules/users/contract";

import { ROLE_LABELS } from "./labels";

/**
 * §56.1's one operation, as one dialog: the role and the barangay, set
 * together.
 *
 * The administrator is not shown that two systems are written. There is one
 * form, one submit and one answer — the route decides the order and what a
 * failure of either half leaves behind, and the copy below says what actually
 * held rather than reporting a success the response did not claim.
 *
 * The barangay picker is disabled for a municipality-wide role, and the reason
 * is said rather than implied: such a role already reaches every barangay, so
 * an assignment beside it means nothing and the route refuses one. That is the
 * UX half of the same rule — `assignUserScope` refuses it independently
 * (CODING_STANDARDS 1.6).
 *
 * Assigning a barangay is what gives a barangay-scoped account access at all
 * (§22.1, §56.1), and clearing it is what takes it away, so both are said in
 * the copy: an administrator choosing "No barangay" is choosing to remove
 * somebody's access, and should not discover that afterwards.
 */

type FieldMessages = Partial<Record<UserAssignmentField, string>>;

export function AssignUserDialog({
  user,
  barangays,
}: {
  user: UserPayload;
  /** The municipality's roster. Only the active ones are assignable (§55, §47). */
  barangays: readonly BarangayPayload[];
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [role, setRole] = useState(user.role);
  const [barangayId, setBarangayId] = useState(user.barangayId ?? UNASSIGNED_BARANGAY);
  const [errors, setErrors] = useState<FieldMessages>({});
  const [pending, startTransition] = useTransition();

  const scoped = barangayApplies(role);
  /**
   * A municipality-wide role carries no barangay, whatever the picker last
   * held. `UNASSIGNED_BARANGAY` is the contract's own literal rather than a
   * second one spelled the same: it is the value the list filter uses for the
   * rows with no barangay, and it means the same thing here — no assignment.
   */
  const chosenBarangay = scoped && barangayId !== UNASSIGNED_BARANGAY ? barangayId : null;

  /**
   * A deactivated barangay is listed only while it is the one already assigned,
   * so a row does not silently change its own barangay by being opened; it is
   * not offered as a new choice, because the route refuses it (§47).
   */
  const assignable = barangays.filter(
    (barangay) => barangay.status === "ACTIVE" || barangay.id === user.barangayId,
  );

  const reset = (next: boolean) => {
    setOpen(next);

    if (!next) {
      setRole(user.role);
      setBarangayId(user.barangayId ?? UNASSIGNED_BARANGAY);
      setErrors({});
    }
  };

  const submit = () =>
    startTransition(async () => {
      // The same contract the route parses, so a shape it would refuse never
      // becomes a request. A courtesy, not the check (§63).
      const parsed = userAssignmentInput.safeParse({ role, barangayId: chosenBarangay });

      if (!parsed.success) {
        setErrors({ role: "Choose a role." });

        return;
      }

      setErrors({});

      const result = await apiFetch<UserPayload>(`/api/users/${user.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(parsed.data),
      });

      if (!result.ok) {
        // The refusals the browser could not have produced for itself: a
        // barangay that is not this municipality's, a deactivated one, the last
        // administrator's seat. Each lands on the control that needs correcting
        // (§85, ADR-0015), with the choices left as they were so the fix is one
        // edit rather than a re-entry.
        const blamed = Object.entries(result.error.fieldErrors ?? {}).flatMap(
          ([field, message]) =>
            isUserAssignmentField(field) ? [[field, message] as const] : [],
        );

        if (blamed.length === 0) {
          reportApiFailure(result.error);
        } else {
          setErrors(Object.fromEntries(blamed));
        }

        return;
      }

      toast.success("Their role and barangay are set.", {
        description:
          result.data.barangayId === null && barangayApplies(result.data.role)
            ? "They have no barangay, so they have no access until one is assigned."
            : undefined,
      });
      reset(false);
      // The row set is the server's answer to this address
      // (CODING_STANDARDS 6.5), so the list is re-read rather than patched in
      // place: the change may move the row out of the current filter, and a
      // patched row would keep showing under a filter it no longer matches.
      router.refresh();
    });

  return (
    <Dialog open={open} onOpenChange={reset}>
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          Set role and barangay
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Set role and barangay</DialogTitle>
          <DialogDescription>
            Both are saved together. A barangay role has no access at all until a
            barangay is assigned, and clearing one takes that access away.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-6">
          <Field data-invalid={errors.role === undefined ? undefined : true}>
            <FieldLabel htmlFor="assign-role">Role</FieldLabel>
            <Select value={role} onValueChange={setRole} disabled={pending}>
              <SelectTrigger id="assign-role" aria-invalid={errors.role !== undefined}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ORGANIZATION_ROLES.map((option: OrganizationRole) => (
                  <SelectItem key={option} value={option}>
                    {ROLE_LABELS[option]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldError
              errors={errors.role === undefined ? [] : [{ message: errors.role }]}
            />
          </Field>

          <Field data-invalid={errors.barangayId === undefined ? undefined : true}>
            <FieldLabel htmlFor="assign-barangay">Barangay</FieldLabel>
            <Select
              value={scoped ? barangayId : UNASSIGNED_BARANGAY}
              onValueChange={setBarangayId}
              disabled={pending || !scoped}
            >
              <SelectTrigger
                id="assign-barangay"
                aria-invalid={errors.barangayId !== undefined}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={UNASSIGNED_BARANGAY}>No barangay — no access</SelectItem>
                {assignable.map((barangay) => (
                  <SelectItem key={barangay.id} value={barangay.id}>
                    {barangay.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldError
              errors={
                errors.barangayId === undefined ? [] : [{ message: errors.barangayId }]
              }
            />
            {scoped ? null : (
              <p className="text-sm text-muted-foreground">
                A municipality-wide role already covers every barangay.
              </p>
            )}
          </Field>
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => reset(false)}
          >
            Cancel
          </Button>
          <Button type="button" disabled={pending} onClick={submit}>
            {pending ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
