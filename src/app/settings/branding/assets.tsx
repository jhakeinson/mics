"use client";

import { useRef, useState } from "react";
import { toast } from "sonner";

import type { BrandingAssetPayload } from "@/app/api/branding/assets/payload";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api/fetch";
import {
  BRANDING_ASSET_KINDS,
  brandAssetAccept,
  brandAssetRefusal,
  brandAssetRequirement,
  type BrandingAssetKind,
} from "@/modules/branding/asset";

/**
 * Uploading the seal and the tab icon (PRD §17; stories 2, 3, 17).
 *
 * A file input and nothing else — deliberately not a URL field. The stored URL
 * is always one an upload produced, which is what stops a government portal's
 * header being pointed at somebody else's host (#41), so there is no text box
 * here for an administrator to paste one into.
 *
 * Each picked file uploads immediately rather than waiting for the form's save
 * button. The two mutations are separate routes and separate audit entries, and
 * a file input has no value to hold between renders — a browser will not let a
 * page set one — so deferring the upload would mean holding a `File` in state
 * and re-submitting it on every save.
 *
 * The refusal an administrator reads comes from `@/modules/branding/asset`,
 * the same module the route enforces with. The check here is a courtesy and
 * not the gate: the route re-runs it on the bytes that arrive, and refuses
 * files this cannot see through at all (CODING_STANDARDS 1.6, §63).
 *
 * `contract.ts`'s neighbour is imported directly rather than through the
 * module barrel, which would pull the database client into the browser bundle
 * (CODING_STANDARDS 6.6).
 */

export type BrandingAssetUrls = Readonly<Record<BrandingAssetKind, string | null>>;

type FieldCopy = {
  readonly label: string;
  readonly hint: string;
  /** What the toast says once it is live, in the same place as the label. */
  readonly published: string;
};

const COPY: Readonly<Record<BrandingAssetKind, FieldCopy>> = {
  logo: {
    label: "Municipal seal",
    hint: "Shown in the header of every page, beside your municipality's name.",
    published: "Seal published.",
  },
  favicon: {
    label: "Tab icon",
    hint: "The small icon a browser shows on the tab and in a bookmark.",
    published: "Tab icon published.",
  },
};

export function BrandingAssetUploads({
  assets,
  onPublished,
}: {
  assets: BrandingAssetUrls;
  onPublished: (kind: BrandingAssetKind, url: string) => void;
}) {
  const [errors, setErrors] = useState<Partial<Record<BrandingAssetKind, string>>>({});
  const [uploading, setUploading] = useState<BrandingAssetKind | null>(null);
  // A refused file must leave the input empty, or the administrator is looking
  // at a filename that was never published.
  const inputs = useRef<Partial<Record<BrandingAssetKind, HTMLInputElement | null>>>({});

  const clear = (kind: BrandingAssetKind) => {
    const input = inputs.current[kind];

    if (input) {
      input.value = "";
    }
  };

  const fail = (kind: BrandingAssetKind, message: string) => {
    setErrors((current) => ({ ...current, [kind]: message }));
    clear(kind);
  };

  const upload = async (kind: BrandingAssetKind, file: File) => {
    const refusal = brandAssetRefusal(kind, { type: file.type, size: file.size });

    if (refusal !== null) {
      fail(kind, refusal.message);

      return;
    }

    setErrors((current) => ({ ...current, [kind]: undefined }));
    setUploading(kind);

    const body = new FormData();

    body.set("kind", kind);
    body.set("file", file);

    const result = await apiFetch<BrandingAssetPayload>("/api/branding/assets", {
      method: "POST",
      body,
    });

    setUploading(null);

    if (!result.ok) {
      // A refusal from the server is one this file broke the rule the field
      // already states — the bytes were not the image they claimed to be, most
      // often — so the requirement is what to say. Anything else is a fault,
      // and the contract's own message plus its reference is what a person can
      // act on (§85, §86).
      fail(
        kind,
        result.error.code === "VALIDATION_FAILED"
          ? brandAssetRequirement(kind)
          : `${result.error.message} Reference ${result.error.correlationId}`,
      );

      return;
    }

    clear(kind);
    toast.success(COPY[kind].published);
    onPublished(kind, result.data.url);
  };

  return (
    <FieldGroup>
      {BRANDING_ASSET_KINDS.map((kind) => {
        const id = `branding-asset-${kind}`;
        const invalid = errors[kind] !== undefined;
        const published = assets[kind];

        return (
          <Field key={kind} data-invalid={invalid}>
            <FieldLabel htmlFor={id}>{COPY[kind].label}</FieldLabel>
            {published === null ? null : (
              // Not `next/image`: the source is a tenant's blob URL, which is
              // an origin the optimizer is not configured for, and a seal is
              // already small.
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={published}
                alt={`The ${COPY[kind].label.toLowerCase()} currently published`}
                className="h-12 w-auto max-w-32 object-contain"
              />
            )}
            <Input
              id={id}
              ref={(element) => {
                inputs.current[kind] = element;
              }}
              type="file"
              accept={brandAssetAccept(kind)}
              disabled={uploading !== null}
              aria-invalid={invalid}
              onChange={(event) => {
                const file = event.target.files?.[0];

                if (file !== undefined) {
                  void upload(kind, file);
                }
              }}
            />
            <FieldDescription>
              {COPY[kind].hint} {brandAssetRequirement(kind)}{" "}
              {uploading === kind ? "Uploading…" : "It is published as soon as you choose it."}
            </FieldDescription>
            <FieldError>{errors[kind]}</FieldError>
          </Field>
        );
      })}
    </FieldGroup>
  );
}
