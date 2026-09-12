"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import type {
  DuplicateMergePayload,
  DuplicateMergeRecordPayload,
  DuplicateMergeResultPayload,
} from "@/app/api/duplicates/merge-payload";
import {
  MERGE_SURVIVOR_FIELD,
  RESIDENT_MERGE_FIELD_LABELS,
  isMergeFormField,
  mergeFieldDisplay,
  type MergeFormField,
} from "@/app/duplicates/merge-labels";
import { reportWriteFailure } from "@/components/failure/field-errors";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field";
import { apiFetch } from "@/lib/api/fetch";
import {
  RESIDENT_MERGE_FIELDS,
  contestedMergeFields,
  mergeDuplicateInput,
  type ResidentMergeChoices,
  type ResidentMergeField,
} from "@/modules/duplicates/merge-contract";

/**
 * §53's consolidation, as the screen that asks for every choice it needs
 * (PRD §44, §53, §63, §85; ADR-0006; #96).
 *
 * **Nothing is selected when this loads, and that is the ticket's whole
 * argument.** No survivor is proposed and no field is pre-answered — not the
 * older record, not the more complete one, not "the first one" as a harmless
 * default. The surviving resident code is what is written on forms and read
 * out over the phone, and only a person knows which that is; a default is the
 * system guessing at it, and a guess accepted by a tired administrator on a
 * Friday afternoon is indistinguishable from a choice.
 *
 * **A choice is required wherever the two records disagree**, and the fields
 * that disagree are found with `contestedMergeFields` — the same pure function
 * `mergeDuplicateCandidate` refuses a missing choice with. One definition, so
 * this form cannot submit cleanly into a refusal and cannot leave a field
 * unanswered that the server resolves for itself (CODING_STANDARDS 2.4, 1.6).
 * Where the two agree there is no control, because there is nothing to decide.
 *
 * **The choice names a record, never a value.** Each radio's value is a
 * resident id, so what is sent is "take the surname from this record" rather
 * than a surname — which is what keeps the merge a consolidation rather than
 * an edit performed under §21.3's merge key. Correcting a spelling neither
 * record holds is #74's separate act on the survivor afterwards.
 *
 * The whole body is parsed against `mergeDuplicateInput` before anything
 * leaves the browser, and the route parses it again: this is the form's
 * convenience and the server's enforcement, and neither stands in for the
 * other (§63, CODING_STANDARDS 1.6).
 */
export function DuplicateMergeForm({ merge }: { merge: DuplicateMergePayload }) {
  const router = useRouter();
  const [survivorId, setSurvivorId] = useState<string | null>(null);
  const [choices, setChoices] = useState<ResidentMergeChoices>({});
  const [errors, setErrors] = useState<Partial<Record<MergeFormField, string>>>({});
  const [inFlight, startTransition] = useTransition();

  const records = [merge.residentA, merge.residentB];
  const contested = contestedMergeFields(
    merge.residentA.values,
    merge.residentB.values,
  );
  const contestedSet = new Set<ResidentMergeField>(contested);

  const choose = (field: ResidentMergeField, residentId: string) => {
    setChoices((current) => ({ ...current, [field]: residentId }));
    setErrors((current) => ({ ...current, [field]: undefined }));
  };

  const submit = () =>
    startTransition(async () => {
      /*
        Parsed here so a merge with no survivor, or with a contested field left
        alone, is answered against the control that has to change rather than
        after a round trip. The unanswered fields are collected first, because
        the schema cannot see them: whether a choice was *required* is a
        question about two records, and the schema is about one body.
      */
      const unanswered = contested.filter((field) => choices[field] === undefined);

      if (survivorId === null || unanswered.length > 0) {
        setErrors({
          ...(survivorId === null
            ? { [MERGE_SURVIVOR_FIELD]: "Choose which record survives the merge." }
            : {}),
          ...Object.fromEntries(
            unanswered.map((field) => [
              field,
              "Choose which record this detail comes from.",
            ]),
          ),
        });

        return;
      }

      const body = mergeDuplicateInput.safeParse({ survivorId, choices });

      if (!body.success) {
        // No field of this form can produce this: every value is an id this
        // component put there. It is a bug rather than something to put beside
        // an input, so it is reported the way §85's other unattributable
        // failures are.
        setErrors({ [MERGE_SURVIVOR_FIELD]: "This merge could not be prepared." });

        return;
      }

      setErrors({});

      const result = await apiFetch<DuplicateMergeResultPayload>(
        `/api/duplicates/${merge.id}/merge`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body.data),
        },
      );

      if (!result.ok) {
        // A `CONFLICT` — somebody merged this pair, or un-confirmed it, while
        // this page was open — blames no input and reaches §85's toast. A
        // field-level refusal lands on the row it is about.
        reportWriteFailure(result.error, isMergeFormField, setErrors);

        return;
      }

      /*
        To the surviving record, which is what the administrator was working
        towards and the one place the outcome is legible. `push` and not
        `replace`: going back reaches this screen, which now answers 404 —
        the candidate is `MERGED` and has no merge page — and that is the
        honest thing for a merge that has already happened to say.
      */
      router.push(`/residents/${result.data.survivorId}`);
      router.refresh();
    });

  return (
    <div className="flex flex-col gap-8">
      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold">Which record survives?</h2>
        <p className="text-sm text-muted-foreground">
          {/*
            The consequence, stated where the choice is made. The resident code
            is the reason this is a person's decision and not a rule, so the
            sentence names it rather than saying "choose one" (ADR-0003,
            ADR-0006).
          */}
          The surviving record keeps its own resident code and its barangay. The
          other record is kept and marked as merged — nothing is deleted, and
          its resident code still leads to the surviving record.
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          {records.map((record) => (
            <SurvivorChoice
              key={record.id}
              record={record}
              checked={survivorId === record.id}
              disabled={inFlight}
              onChoose={() => {
                setSurvivorId(record.id);
                setErrors((current) => ({
                  ...current,
                  [MERGE_SURVIVOR_FIELD]: undefined,
                }));
              }}
            />
          ))}
        </div>
        {errors[MERGE_SURVIVOR_FIELD] === undefined ? null : (
          <FieldError errors={[{ message: errors[MERGE_SURVIVOR_FIELD] }]} />
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="text-lg font-semibold">What the merged record holds</h2>
        <p className="text-sm text-muted-foreground">
          {contested.length === 0
            ? "These two records agree about every detail, so there is nothing to choose."
            : `These two records disagree about ${contested.length} ${
                contested.length === 1 ? "detail" : "details"
              }. Choose which one to keep for each.`}
        </p>
        <dl className="flex flex-col divide-y rounded-md border">
          {RESIDENT_MERGE_FIELDS.map((field) => (
            <MergeFieldRow
              key={field}
              field={field}
              records={records}
              contested={contestedSet.has(field)}
              chosen={choices[field]}
              error={errors[field]}
              disabled={inFlight}
              onChoose={choose}
            />
          ))}
        </dl>
      </section>

      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" onClick={submit} disabled={inFlight}>
          {inFlight ? "Merging…" : "Merge these records"}
        </Button>
        <p className="text-sm text-muted-foreground">
          This cannot be undone from here.
        </p>
      </div>
    </div>
  );
}

/** One record, offered as the one that stays in the register. */
function SurvivorChoice({
  record,
  checked,
  disabled,
  onChoose,
}: {
  record: DuplicateMergeRecordPayload;
  checked: boolean;
  disabled: boolean;
  onChoose: () => void;
}) {
  return (
    <label
      className="flex cursor-pointer items-start gap-3 rounded-md border p-4 data-[checked=true]:border-primary"
      data-checked={checked}
    >
      <input
        type="radio"
        name={MERGE_SURVIVOR_FIELD}
        value={record.id}
        checked={checked}
        disabled={disabled}
        onChange={onChoose}
        className="mt-1"
      />
      <span className="flex flex-col gap-1">
        <span className="font-medium tabular-nums">{record.residentCode}</span>
        <span className="text-sm text-muted-foreground">
          {record.barangayName}
        </span>
      </span>
    </label>
  );
}

/**
 * One of §39's fields across both records.
 *
 * A row whether or not the two agree, because the screen's promise is that the
 * administrator has seen the whole of both records before consolidating them —
 * a table that listed only the differences would be a diff, and a merge is not
 * one. What differs is whether there is anything to press: an agreed field is
 * printed once, and a contested one is two radios.
 */
function MergeFieldRow({
  field,
  records,
  contested,
  chosen,
  error,
  disabled,
  onChoose,
}: {
  field: ResidentMergeField;
  records: readonly DuplicateMergeRecordPayload[];
  contested: boolean;
  chosen: string | undefined;
  error: string | undefined;
  disabled: boolean;
  onChoose: (field: ResidentMergeField, residentId: string) => void;
}) {
  const label = RESIDENT_MERGE_FIELD_LABELS[field];

  return (
    <div className="flex flex-col gap-2 p-4">
      <div className="flex items-center gap-2">
        <dt className="text-sm font-medium">{label}</dt>
        {contested ? <Badge variant="secondary">Choose one</Badge> : null}
      </div>
      {contested ? (
        <dd className="grid gap-2 sm:grid-cols-2">
          {records.map((record) => (
            <label
              key={record.id}
              className="flex cursor-pointer items-start gap-3 rounded-md border p-3 data-[checked=true]:border-primary"
              data-checked={chosen === record.id}
            >
              <input
                type="radio"
                name={`merge-${field}`}
                value={record.id}
                checked={chosen === record.id}
                disabled={disabled}
                onChange={() => onChoose(field, record.id)}
                className="mt-1"
              />
              <span className="flex flex-col gap-1">
                <span className="text-sm">
                  {mergeFieldDisplay(field, record.values[field])}
                </span>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {record.residentCode}
                </span>
              </span>
            </label>
          ))}
        </dd>
      ) : (
        // Printed once, from the first record: the two hold the same value, so
        // a second column would be the screen asking about a choice that does
        // not exist.
        <dd className="text-sm text-muted-foreground">
          {mergeFieldDisplay(field, records[0]?.values[field] ?? null)}
        </dd>
      )}
      {error === undefined ? null : <FieldError errors={[{ message: error }]} />}
    </div>
  );
}
