import { describe, expect, it } from "vitest";

import { auditActorOptions, auditActorOptionLabel } from "@/app/audit/actor-options";
import { auditActorFilterValue } from "@/modules/audit/list-contract";

/**
 * Ticket 107 (PRD §46, §22.1, CODING_STANDARDS 8.1): what §46's actor filter
 * offers, and what each option is called.
 *
 * Tested directly rather than through the screen, because the rule in it is not
 * one a rendered page can show: Radix mounts a `<Select>`'s items only when it
 * is opened, so a server-rendered viewer carries no option list at all — and a
 * value with no item is exactly the case this file exists for. The control that
 * consumes these is `src/app/audit/trail-filters.tsx`, and
 * `tests/e2e/audit-filters.spec.ts` is where the trigger's own text is read in
 * a browser.
 */

const ADMIN = { kind: "USER", clerkUserId: "user_2admin", role: "org:municipal_admin" } as const;
const CLERK = { kind: "USER", clerkUserId: "user_2clerk", role: null } as const;
const CAPACITY = { kind: "ROLE", role: "org:municipal_admin" } as const;

describe("the actor filter's options", () => {
  it("is the roster when nothing was asked for", () => {
    expect(auditActorOptions([ADMIN, CAPACITY], undefined).map((option) => option.value)).toEqual([
      auditActorFilterValue(ADMIN),
      auditActorFilterValue(CAPACITY),
    ]);
  });

  it("adds nothing when the address names somebody the roster carries", () => {
    const asked = auditActorFilterValue(ADMIN);

    expect(auditActorOptions([ADMIN, CAPACITY], asked)).toHaveLength(2);
  });

  it("keeps an asked-for actor the roster does not carry", () => {
    /*
      The roster is the actors of *this* reader's scoped trail, so a colleague's
      link can name somebody who acted in the municipality and not in the
      barangay this reader can see. Dropping the option would leave the
      `<Select>` holding a value it has no item for, which renders as an empty
      trigger — a page showing an empty result while no longer saying what was
      asked.
    */
    const asked = auditActorFilterValue({ kind: "USER", clerkUserId: "user_2elsewhere" });
    const options = auditActorOptions([ADMIN], asked);

    expect(options.map((option) => option.value)).toEqual([
      auditActorFilterValue(ADMIN),
      asked,
    ]);
    // And it says why it matches nothing rather than looking like an ordinary
    // choice that happens to be empty.
    expect(options[1]!.label).toContain("user_2elsewhere");
    expect(options[1]!.label).toContain("no entries here");
  });

  it("keeps an asked-for capacity the roster does not carry", () => {
    const asked = auditActorFilterValue({ kind: "ROLE", role: "org:barangay_admin" });
    const options = auditActorOptions([], asked);

    expect(options).toHaveLength(1);
    // The role in the reader's words, not the key the column holds.
    expect(options[0]!.label).toContain("Barangay Admin");
    expect(options[0]!.label).not.toContain("org:barangay_admin");
  });
});

describe("what an option is called", () => {
  it("names a person by the identifier every entry shows, and their capacity", () => {
    // §16.2's mirror holds no name, so the Clerk id is the whole of what can be
    // said — the same identifier `AuditEntryItem` prints (ticket 103).
    expect(auditActorOptionLabel(ADMIN)).toBe("user_2admin · Municipal Admin");
  });

  it("names a person with no recorded capacity by the identifier alone", () => {
    expect(auditActorOptionLabel(CLERK)).toBe("user_2clerk");
  });

  it("says of a bare capacity what the entries under it say", () => {
    // The same words `AuditEntryItem` uses for the entries this option returns,
    // so a reader who picks it recognises what comes back.
    expect(auditActorOptionLabel(CAPACITY)).toBe("Municipal Admin (not identified)");
  });
});
