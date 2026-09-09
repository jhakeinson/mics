"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import type { BrandingPayload, BrandingReadPayload } from "@/app/api/branding/payload";
import { BrandingPreview } from "@/components/branding/branding-preview";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { apiFetch } from "@/lib/api/fetch";
import type { BrandingAssetKind } from "@/modules/branding/asset";

import { BrandingAssetUploads, type BrandingAssetUrls } from "./assets";
import { BrandingFieldInputs } from "./fields";
import {
  brandingFormValues,
  brandingSubmission,
  type BrandingFormErrors,
  type BrandingFormValues,
} from "./form";

/**
 * The branding editor (PRD §17, §19; stories 1, 4, 5, 6, 7).
 *
 * A form over `/api/branding` rather than a Server Action, like every other
 * mutation (ADR-0001) — which is why submit and pending state are the
 * component's own: there is no `useActionState` to get them from.
 *
 * The preview beside it is the point of the ticket. It renders #38's chrome
 * from the state these inputs hold, through the emitter the layout root goes
 * through, so an administrator judges the palette that will be published
 * rather than an approximation of it — and judges it without publishing
 * anything, because the declarations land on the preview's own wrapper (story
 * 6).
 *
 * Nothing here decides what a valid colour is. `brandingSubmission` parses the
 * shared contract, so the message shown against an input is the message the
 * route would have answered with; the route parses it again on arrival,
 * because the server enforces independently of the UI (CODING_STANDARDS 1.6,
 * §63).
 */
/** The two asset URLs as the stored row holds them, or nothing for either. */
function storedAssets(branding: BrandingReadPayload): BrandingAssetUrls {
  return { logo: branding?.logoUrl ?? null, favicon: branding?.faviconUrl ?? null };
}

export function BrandingEditor({
  initial,
  municipalityName,
}: {
  /** The stored row, or `null` for a municipality that has never been branded. */
  initial: BrandingReadPayload;
  municipalityName: string;
}) {
  const [values, setValues] = useState<BrandingFormValues>(() => brandingFormValues(initial));
  // The two assets are not form fields — each uploads on its own route the
  // moment it is chosen (#41) — but the preview beside the form has to show
  // the seal that was just published, so their URLs live here rather than in
  // the upload component.
  const [assets, setAssets] = useState<BrandingAssetUrls>(() => storedAssets(initial));
  // Re-seeded when the server hands down a different row — the `router.refresh()`
  // an upload triggers is what does that. Without it the optimistic URL set
  // below would outlive whatever the row actually says, and a save that failed
  // server-side would keep showing the asset it did not publish.
  const [seeded, setSeeded] = useState(initial);

  if (seeded !== initial) {
    setSeeded(initial);
    setAssets(storedAssets(initial));
  }
  const [errors, setErrors] = useState<BrandingFormErrors>({});
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const submission = brandingSubmission(values);

    if (!submission.ok) {
      // The administrator's other edits stay exactly as typed: `values` is
      // untouched, so a refused colour costs them the one field and not the
      // form (story 7).
      setErrors(submission.errors);

      return;
    }

    setErrors({});

    startTransition(async () => {
      const result = await apiFetch<BrandingPayload>("/api/branding", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(submission.patch),
      });

      if (!result.ok) {
        toast.error(result.error.message, {
          description: `Reference ${result.error.correlationId}`,
        });

        return;
      }

      // What was saved, as the row came back — so a value the server
      // normalized is what the inputs go on holding.
      setValues(brandingFormValues(result.data));
      toast.success("Branding saved.");
      // The chrome around this page is server-rendered from the tenant's
      // branding (§64.1), so the save is only visible once the server renders
      // again. Without this an administrator would save their palette and
      // watch the old one stay in the header (story 6's other half).
      router.refresh();
    });
  };

  return (
    <div className="grid gap-8 lg:grid-cols-2 lg:items-start">
      <Card>
        <CardHeader>
          <CardTitle>Your municipality&rsquo;s branding</CardTitle>
          <CardDescription>
            Leave a field empty to fall back to the platform&rsquo;s own.
          </CardDescription>
        </CardHeader>
        {/* Outside the form on purpose: an asset is published on its own
            route the moment it is chosen, so it is not one of the details the
            save button commits (#41). */}
        <CardContent>
          <BrandingAssetUploads
            assets={assets}
            onPublished={(kind: BrandingAssetKind, url: string) => {
              setAssets((current) => ({ ...current, [kind]: url }));
              // Server-rendered chrome again (§64.1): without this the header
              // and the tab keep the asset that was just replaced.
              router.refresh();
            }}
          />
        </CardContent>
        <form onSubmit={submit}>
          <CardContent className="mt-6">
            <BrandingFieldInputs
              values={values}
              errors={errors}
              disabled={pending}
              onChange={(field, value) =>
                setValues((current) => ({ ...current, [field]: value }))
              }
            />
          </CardContent>
          <CardFooter className="mt-6">
            <Button type="submit" disabled={pending}>
              {pending ? "Saving…" : "Save branding"}
            </Button>
          </CardFooter>
        </form>
      </Card>

      <section className="flex flex-col gap-3 lg:sticky lg:top-8" aria-label="Preview">
        <p className="text-sm text-muted-foreground">
          A preview of what you have typed. Nothing here is saved until you save.
        </p>
        <BrandingPreview
          municipalityName={municipalityName}
          branding={{
            ...values,
            // The seal is not one of these inputs — it uploads on its own
            // route the moment it is chosen (#41) — but it is part of the
            // chrome being judged, so the preview shows the published one, and
            // shows a new one as soon as it is published.
            logoUrl: assets.logo,
          }}
        />
      </section>
    </div>
  );
}
