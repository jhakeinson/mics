"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";

import type { BarangayListPayload, BarangayPayload } from "@/app/api/barangays/payload";
import type { MunicipalityPayload } from "@/app/api/municipalities/payload";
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
import { SCOPE_KEY_PARAM } from "@/lib/api/scope-key";
import { barangayApplies, UNASSIGNED_BARANGAY } from "@/modules/users/contract";

// §56's own invitation form, reused rather than restated: the two surfaces
// submit the same three things, and a second `inviteSubmission` would be the
// copy that stopped clearing a barangay when the role changed. It is pure and
// imports only the shared contract, so none of §56's screen follows it here
// (CODING_STANDARDS 6.6).
import {
  EMPTY_INVITE_VALUES,
  INVITE_ROLE_OPTIONS,
  inviteSubmission,
  type InviteFormValues,
} from "@/app/settings/users/invite-form";

import {
  platformInviteFieldErrors,
  type PlatformInviteFieldErrors,
} from "./invite-form";

/**
 * §21.4's invitation, as the screen a platform administrator sends it from
 * (PRD §56.1, §21.4, §85; #68).
 *
 * The same three choices §56's own dialog offers — an address, a role, and for
 * a barangay-level role the barangay the colleague lands in — with the
 * municipality supplied by the row this was opened from rather than by a
 * control. That is the difference the whole ticket is about: a municipal
 * administrator's invitation takes its municipality from the hostname and can
 * take it from nowhere else, and a platform administrator has no hostname, so
 * they name one.
 *
 * Leaving the barangay unchosen stays legal and means no access until somebody
 * assigns one (§56.1, CODING_STANDARDS 1.4). Nothing here turns an absent
 * barangay into a default, and the invitation applies no scope at all: the
 * membership webhook is still the mirror's only writer (§16.3, ADR-0005).
 *
 * The roster is fetched when the dialog opens rather than rendered into every
 * row of the register. A platform deployment has every municipality's barangays
 * between them, and the register is a list of tenants rather than of rosters —
 * loading all of them to populate a picker one of them might use would be a
 * read nobody asked for (§82).
 *
 * Rendering this control at all is the caller's decision, and the route refuses
 * the same actor independently (§63, CODING_STANDARDS 1.6) — hiding a button is
 * not what stops anybody.
 */
/**
 * The roster read, as its three answers rather than as a nullable list: "not
 * read yet", "read, and here it is" — which may legitimately be empty — and
 * "the read failed". The last two are the pair a single `[]` would collapse.
 */
type Roster =
  | { readonly kind: "LOADING" }
  | { readonly kind: "READ"; readonly barangays: readonly BarangayPayload[] }
  | { readonly kind: "UNAVAILABLE" };

/** What the picker says about itself, which depends on why it is empty. */
function barangayHint(scoped: boolean, roster: Roster): string {
  if (!scoped) {
    return "A municipality-wide role already covers every barangay.";
  }

  if (roster.kind === "UNAVAILABLE") {
    return "This municipality's barangays could not be read, so there is none to choose. You can still invite them and assign one later.";
  }

  return "Choose one now, or leave it for later — a barangay role has no access at all until it has a barangay.";
}

export function InviteIntoMunicipalityDialog({
  municipality,
  scopeKey,
}: {
  municipality: MunicipalityPayload;
  /**
   * ADR-0004's discriminator, minted on the server for this actor and handed
   * down (`/diagnostics` does the same). The roster below is a cacheable read
   * and `apiRoute` refuses one without a key — the browser cannot compute it,
   * because it is a hash of the resolved tenant, role, permissions and scope.
   * It is not a credential: the handler recomputes it and refuses anything
   * else, so a forged or borrowed key buys nothing (CODING_STANDARDS 1.1).
   */
  scopeKey: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<InviteFormValues>(EMPTY_INVITE_VALUES);
  const [errors, setErrors] = useState<PlatformInviteFieldErrors>({});
  const [roster, setRoster] = useState<Roster>({ kind: "LOADING" });
  const [pending, startTransition] = useTransition();

  /** Opening reads the roster; closing forgets what was typed. */
  const onOpenChange = (next: boolean) => {
    setOpen(next);

    if (next) {
      void loadRoster();

      return;
    }

    setValues(EMPTY_INVITE_VALUES);
    setErrors({});
    setRoster({ kind: "LOADING" });
  };

  /**
   * The municipality's roster, read once per opening.
   *
   * A refusal does not fail the dialog: choosing a barangay is a convenience
   * and the invitation is legal without one, so the picker falls back to "no
   * barangay" rather than the whole surface refusing
   * (CODING_STANDARDS 2.1). It does say so, though — a read that failed and a
   * municipality with no barangays would otherwise render identically, and an
   * operator who could not see the difference might read "there are none" into
   * a request that never landed.
   */
  const loadRoster = async () => {
    const query =
      scopeKey === null
        ? ""
        : `?${new URLSearchParams({ [SCOPE_KEY_PARAM]: scopeKey }).toString()}`;
    const result = await apiFetch<BarangayListPayload>(
      `/api/municipalities/${municipality.id}/barangays${query}`,
    );

    setRoster(
      result.ok ? { kind: "READ", barangays: result.data.barangays } : { kind: "UNAVAILABLE" },
    );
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
      const result = await apiFetch<InvitationPayload>(
        // The municipality in the path and nowhere in the body: naming it twice
        // would be two authorities for one fact, and the body's contract has no
        // field for it (§14).
        `/api/municipalities/${municipality.id}/invitations`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(submission.data),
        },
      );

      if (!result.ok) {
        const blamed = platformInviteFieldErrors(result.error);

        if (blamed === null) {
          reportApiFailure(result.error);
        } else {
          setErrors(blamed);
        }

        return;
      }

      toast.success(
        `The invitation is on its way to ${result.data.emailAddress}.`,
        {
          description:
            submission.data.barangayId === null
              ? `They join ${municipality.name} once they accept and set their own password, and they have no access until somebody assigns them a barangay.`
              : `They join ${municipality.name} once they accept and set their own password, and they arrive in the barangay you chose.`,
        },
      );
      onOpenChange(false);
    });
  };

  const invalid = (field: keyof PlatformInviteFieldErrors) => errors[field] !== undefined;

  /**
   * Whether a barangay means anything for the role as it stands —
   * `barangayApplies`, the same predicate the contract refines on and the route
   * enforces (§22.1). An unchosen role is not a barangay-level one, so the
   * picker starts disabled and the administrator picks a role first.
   */
  const scoped = barangayApplies(values.role);
  const assignable =
    roster.kind === "READ"
      ? roster.barangays.filter((barangay) => barangay.status === "ACTIVE")
      : [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button type="button" size="sm" variant="outline">
          Invite
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Invite into {municipality.name}</DialogTitle>
          <DialogDescription>
            They receive an email, set their own password, and join{" "}
            {municipality.name} — not the platform. You choose their role and
            barangay now, and both take effect the moment they arrive.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={submit} className="flex flex-col gap-6">
          {/*
            The refusals about the municipality itself: archived, no Clerk
            organization, no hostname. There is no control to attach them to —
            the municipality came from the row — so they are shown as what they
            are, a statement about the row this dialog was opened for, each
            naming the operator action that fixes it (§85).
          */}
          {errors.municipalityId === undefined ? null : (
            <p role="alert" className="text-sm text-destructive">
              {errors.municipalityId}
            </p>
          )}

          <Field data-invalid={invalid("emailAddress") ? true : undefined}>
            <FieldLabel htmlFor="platform-invite-email">Email address</FieldLabel>
            <Input
              id="platform-invite-email"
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
            <FieldLabel htmlFor="platform-invite-role">Role</FieldLabel>
            {/*
              §21.2's four roles and nothing else. `super_admin` is not among
              them and could not be: it is a platform role held in Clerk user
              metadata, not an organization role, so there is nothing here that
              could invite somebody into the platform's own authority (§21.1).
            */}
            <Select
              value={values.role}
              onValueChange={(role) => setValues((current) => ({ ...current, role }))}
              disabled={pending}
            >
              <SelectTrigger id="platform-invite-role" aria-invalid={invalid("role")}>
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
            <FieldError>{errors.role}</FieldError>
          </Field>

          <Field data-invalid={invalid("barangayId") ? true : undefined}>
            <FieldLabel htmlFor="platform-invite-barangay">Barangay</FieldLabel>
            <Select
              value={scoped ? values.barangayId : UNASSIGNED_BARANGAY}
              onValueChange={(barangayId) =>
                setValues((current) => ({ ...current, barangayId }))
              }
              disabled={pending || !scoped}
            >
              <SelectTrigger
                id="platform-invite-barangay"
                aria-invalid={invalid("barangayId")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={UNASSIGNED_BARANGAY}>
                  No barangay yet — assign later
                </SelectItem>
                {assignable.map((barangay) => (
                  <SelectItem key={barangay.id} value={barangay.id}>
                    {barangay.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription>{barangayHint(scoped, roster)}</FieldDescription>
            <FieldError>{errors.barangayId}</FieldError>
          </Field>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => onOpenChange(false)}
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
