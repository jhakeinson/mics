import { z } from "zod";

import { RESIDENT_FIELDS, type ResidentField } from "@/modules/residents/contract";

/**
 * What §53's merge is told, and what a screen has to ask before it can tell it
 * (PRD §44, §53; ADR-0006; #96).
 *
 * Pure, and free of the database, of drizzle and of the OpenFeature SDK, for
 * the reason `./review-contract.ts` gives: the merge screen's field-by-field
 * choices are made by `"use client"` code, and a barrel import would pull the
 * `pg` driver into the browser bundle (CODING_STANDARDS 6.6). What it does
 * import is `@/modules/residents/contract`, which is that module's own pure
 * half and already reaches the browser through the registration form.
 *
 * Separate from `./review-contract.ts` although both are about one candidate,
 * because they describe two acts on two permissions. Recording a decision says
 * *these two records are one person*; merging says *and this is the record
 * that survives, holding these values*. §21.3 gives a barangay employee the
 * first and not the second, so a caller who can name a decision cannot
 * necessarily name a merge — and one schema for both would be one shape
 * authorized two ways.
 */

/**
 * The fields a merge chooses between: §39's own, and exactly those.
 *
 * `RESIDENT_FIELDS` rather than a list written here, which is the coupling
 * that matters: a field added to §39 appears on the merge screen by being
 * added once, and a merge that silently dropped it would leave the survivor
 * holding whichever value it happened to have — invisibly, because a field
 * nobody compares is a field nobody notices was not compared.
 *
 * **What is deliberately not in it is the whole of the ticket's argument.**
 *
 * * `resident_code` is not chosen and cannot be. The survivor keeps its own,
 *   which is ADR-0003's immutability and §53's requirement at once: the code
 *   is what is written on forms and read out over the phone, so moving one
 *   between records would make the paper trail point at the wrong row. It is
 *   the reason the *survivor* is chosen rather than computed — choosing which
 *   record survives is choosing which code survives, and only a person knows
 *   which one is in circulation.
 * * The barangay is not chosen either. A record's barangay is where it is
 *   filed and who may reach it (§22.1), so moving one is a transfer with its
 *   own authorization question and not something to slip into a merge. The
 *   survivor keeps its own, as it keeps its code.
 * * `status`, the soft-delete columns and `merged_into_id` are lifecycle and
 *   not content. A merge writes them on the absorbed record and nowhere else.
 */
export const RESIDENT_MERGE_FIELDS = RESIDENT_FIELDS;

/** One of §39's fields, as a merge names it. */
export type ResidentMergeField = ResidentField;

/**
 * Which record each contested field's value is taken from, by resident id.
 *
 * **Ids and not "A"/"B", and not the values themselves**, and both halves of
 * that are deliberate.
 *
 * Sending values would let a merge write anything into the survivor — a third
 * spelling of the surname that neither record held — which is an *edit*,
 * carrying `org:resident:update`'s authorization under `org:duplicate:merge`'s
 * key. A merge consolidates two records; correcting one afterwards is #74's
 * separate act. Naming the source record makes that structural: the server
 * reads the value off the row it already holds, so there is nothing a caller
 * can put in this body that is not already in the register.
 *
 * Naming the record by *id* rather than by a side makes the body legible on
 * its own — an audit entry replaying these choices says which record each
 * value came from without needing the candidate beside it to decode a letter —
 * and it removes the one way a form and a server can silently disagree, which
 * is about which record "A" was.
 *
 * `partialRecord` and not `record`: zod reads an enum-keyed record as
 * *exhaustive*, and a merge of two records that already agree about everything
 * carries no choices at all. A choice is required only where the two disagree,
 * and which fields those are is the *records'* answer and not the caller's —
 * so it is `mergeDuplicateCandidate` that decides whether this object is
 * complete (`contestedMergeFields` below is the same question, asked by the
 * screen).
 */
export const residentMergeChoices = z.partialRecord(
  z.enum(RESIDENT_MERGE_FIELDS),
  z.uuid("Choose which record each detail comes from."),
);

export type ResidentMergeChoices = Partial<Record<ResidentMergeField, string>>;

/**
 * What a merge is told, and the whole of it (§53).
 *
 * Two fields. `survivorId` is the record that stays in the register, and it is
 * required rather than defaulted: **nothing picks one for the administrator**,
 * not even a tie-break that looks helpful, because the older record and the
 * more complete one are both wrong answers to "which code is on the forms".
 * A default would be the system guessing at something it cannot see, and a
 * guess accepted by a tired administrator is indistinguishable from a choice.
 *
 * There is no candidate id — the candidate is the route's own path segment —
 * no municipality and no barangay, both of which are the hostname's and the
 * actor's (§14, §22.1, CODING_STANDARDS 1.1), and no merged-away id: the
 * candidate names two records and the survivor is one of them, so the other is
 * arithmetic rather than input. A field for it would be a second answer the
 * server would have to check against the first.
 *
 * `.strict()` is deliberately not used and would add nothing: zod strips what
 * the schema does not name, so a field a caller invents takes no part in the
 * write.
 *
 * Parsed by the route **and by the browser**, against this same schema, so the
 * merge form answers a missing survivor where it stands rather than after a
 * round trip (CODING_STANDARDS 2.4, 1.6).
 */
export const mergeDuplicateInput = z.object({
  survivorId: z.uuid("Choose which record survives the merge."),
  choices: residentMergeChoices.default({}),
});

export type MergeDuplicateInput = z.infer<typeof mergeDuplicateInput>;

/**
 * Two records' values for one of §39's fields, as the screen compares them and
 * as the server resolves them.
 *
 * A `null` and an empty string are the same absence here — `optionalDetail`
 * stores a cleared input as `null` and no `""` reaches the column — so the
 * comparison below is over values the register actually holds.
 */
export type MergeFieldValues = Record<ResidentMergeField, string | null>;

/**
 * The fields the two records disagree on: the ones a choice is required for
 * (§53).
 *
 * **Pure, and the single definition of "contested"**, which is what keeps the
 * screen and the server honest about the same set. The form marks these fields
 * as needing an answer and refuses to submit without one; `mergeDuplicateCandidate`
 * refuses a body missing one of them. Two spellings of this predicate would
 * eventually be a form that submits cleanly into a refusal, or worse, a field
 * the form did not ask about being silently resolved by the server.
 *
 * Ordered by `RESIDENT_MERGE_FIELDS` and not by object key order, so the
 * screen asks about a resident's name before their street and the audit entry
 * replays the choices in the order they were made.
 *
 * Equality is exact. Two records holding `"Dela Cruz"` and `"dela Cruz"` are
 * contested and the administrator is asked which is right, which is the point
 * of §53's field-by-field screen: the better-spelled name from one record and
 * the complete address from the other. A comparison that normalized case away
 * would quietly pick one of the two spellings and call them the same value —
 * and the spelling *is* the thing being consolidated (ADR-0007 normalizes for
 * *matching*, never for display).
 */
export function contestedMergeFields(
  one: MergeFieldValues,
  other: MergeFieldValues,
): readonly ResidentMergeField[] {
  return RESIDENT_MERGE_FIELDS.filter((field) => one[field] !== other[field]);
}
