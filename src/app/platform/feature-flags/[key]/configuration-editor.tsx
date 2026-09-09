"use client";

import { useState, useTransition } from "react";

import { applyFlagWrite } from "@/components/feature-flags/apply-write";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import type { FeatureFlagEnvironment } from "@/lib/feature-flags/environment";
import type { FeatureFlagKey } from "@/lib/feature-flags/registry";
import { ROLE_TARGETING_KEY } from "@/lib/feature-flags/targeting";
import { writeFeatureFlagInput } from "@/modules/feature-flags/contract";

/**
 * §28's per-feature parameters, edited without a deployment (PRD §36).
 *
 * The whole point of the field is that a capability's parameters change
 * without shipping code, so the editor is the JSON itself rather than a
 * generated form: the platform does not know what keys a capability declares —
 * whichever module owns the flag validates its own
 * (CODING_STANDARDS 2.4) — and a form built from a shape nobody has declared
 * would be a form that cannot express next month's parameter.
 *
 * Two things are parsed before anything is sent: `JSON.parse`, so a typo is a
 * message under the field instead of a 422 in a toast, and
 * `writeFeatureFlagInput`, which is the *same* schema the route parses
 * (CODING_STANDARDS 2.4's boundary check is still the route's — this is the
 * honest request, not the enforcement, CODING_STANDARDS 1.6). Sharing it is
 * what stops the editor from accepting an array or a bare number that the
 * route would then refuse.
 */

/**
 * The configuration as text, with §27's targeting taken out.
 *
 * ADR-0009 stores targeting inside the same JSONB column, and the contract
 * refuses `roles` inside `config` because two ways to write one key would let
 * one request set targeting and clear it at once. So an editor prefilled with
 * the column verbatim would show a key it cannot save — and the first save
 * would be refused for a reason the administrator did nothing to cause. The
 * rollout view shows the targeting beside this field, read-only, which is
 * where it belongs.
 */
function configurationText(config: unknown): string {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    return "";
  }

  const parameters = Object.fromEntries(
    Object.entries(config).filter(([name]) => name !== ROLE_TARGETING_KEY),
  );

  return Object.keys(parameters).length === 0
    ? ""
    : `${JSON.stringify(parameters, null, 2)}\n`;
}

export function ConfigurationEditor({
  flagKey,
  environment,
  config,
  mayUpdate,
  onWritten,
}: {
  flagKey: FeatureFlagKey;
  environment: FeatureFlagEnvironment;
  /** §28's column as stored, targeting included and unparsed. */
  config: unknown;
  mayUpdate: boolean;
  onWritten: () => void;
}) {
  const stored = configurationText(config);
  /**
   * The edit in progress, and the stored value it was started from.
   *
   * Both, because `router.refresh()` re-renders this component without
   * remounting it: a write that changed the configuration — this
   * administrator's own save, or another's — arrives as a new `stored` while
   * `text` still holds what was typed against the old one. Comparing `base`
   * to `stored` is how that is noticed, and the answer is to show what is
   * actually configured rather than an edit against a value that no longer
   * exists.
   */
  const [edit, setEdit] = useState({ base: stored, text: stored });
  const text = edit.base === stored ? edit.text : stored;
  const setText = (next: string) => setEdit({ base: stored, text: next });
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  /**
   * Read-only for a caller without `platform.feature_flag.update`: the
   * parameters are part of the rollout they may read, and an editable field
   * whose every save is refused would be a worse answer than a plain reading
   * of what is configured (§63, CODING_STANDARDS 1.6).
   */
  if (!mayUpdate) {
    return (
      <Field>
        <FieldLabel htmlFor={`config-${flagKey}-${environment}`}>Configuration</FieldLabel>
        <Textarea
          id={`config-${flagKey}-${environment}`}
          readOnly
          value={stored}
          placeholder="No parameters are configured."
          rows={5}
          className="font-mono text-xs"
        />
      </Field>
    );
  }

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const trimmed = text.trim();
    /**
     * An emptied field clears the parameters, which the contract spells
     * `null` — different from not sending the field at all, which means
     * "leave the configuration alone". A save with nothing typed is the
     * administrator asking for the first, so it is what is sent.
     */
    let parsed: unknown = null;

    if (trimmed !== "") {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        setMessage("This is not valid JSON. Check for a missing comma or quote.");

        return;
      }
    }

    const checked = writeFeatureFlagInput.safeParse({ environment, config: parsed });

    if (!checked.success) {
      setMessage(
        checked.error.issues[0]?.message ??
          "This configuration is not something a flag can hold.",
      );

      return;
    }

    setMessage(null);

    startTransition(async () => {
      const landed = await applyFlagWrite(
        `/api/platform/feature-flags/${flagKey}`,
        checked.data,
        trimmed === ""
          ? `Configuration cleared in ${environment}.`
          : `Configuration saved in ${environment}.`,
      );

      if (landed) {
        onWritten();
      }
    });
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <Field data-invalid={message !== null ? true : undefined}>
        <FieldLabel htmlFor={`config-${flagKey}-${environment}`}>Configuration</FieldLabel>
        <Textarea
          id={`config-${flagKey}-${environment}`}
          value={text}
          onChange={(event) => setText(event.target.value)}
          disabled={pending}
          aria-invalid={message !== null}
          placeholder={'{\n  "maxImportRows": 5000\n}'}
          rows={5}
          className="font-mono text-xs"
        />
        <FieldDescription>
          A JSON object of the capability&apos;s own parameters. Leave it empty to clear
          them. Role targeting is not written here.
        </FieldDescription>
        {message === null ? null : <FieldError>{message}</FieldError>}
      </Field>
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={pending || text === stored}
          onClick={() => {
            setEdit({ base: stored, text: stored });
            setMessage(null);
          }}
        >
          Discard
        </Button>
        <Button type="submit" disabled={pending || text === stored}>
          {pending ? "Saving…" : "Save configuration"}
        </Button>
      </div>
    </form>
  );
}
