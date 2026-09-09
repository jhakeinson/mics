"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import type {
  DelegatedFeatureFlagPayload,
  DelegatedFeatureFlagWritePayload,
} from "@/app/api/feature-flags/settings/payload";
import { reportApiFailure } from "@/components/failure/report-api-failure";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { apiFetch } from "@/lib/api/fetch";
import { featureFlagLabel } from "@/lib/feature-flags/labels";
import { delegatedFeatureFlagInput } from "@/modules/feature-flags/contract";

/**
 * The municipality's own optional capabilities, and the one thing an
 * administrator may say about each (PRD §36; #52).
 *
 * One button per flag, not a form with a save: `enabled` is the whole of what
 * §36 delegates, so a two-step edit would be ceremony around a single boolean.
 *
 * Nothing about another municipality, and nothing about a flag the platform
 * keeps to itself, can be rendered here — the list is whatever the response
 * carried, and the response carries only the delegable keys for the hostname's
 * tenant (CODING_STANDARDS 1.1, 7.2). There is no municipality id in the write
 * either: the route reads it from the resolved context.
 *
 * `@/modules/feature-flags/contract` and not the module barrel, which would
 * pull the repository and `pg` into the browser bundle (CODING_STANDARDS 6.6).
 */

/**
 * What each capability is, in the municipality's terms rather than the
 * registry's.
 *
 * A key with no copy still renders — its label and its toggle — because a
 * missing sentence must not be what hides a capability the platform has just
 * delegated. §88's keys are the source of the list; this is only the prose.
 */
const DESCRIPTION: Partial<Record<DelegatedFeatureFlagPayload["key"], string>> = {
  advanced_reports:
    "Deeper reporting over your own records. Turn it off and the reports your staff already have stay as they are.",
  bulk_import:
    "Loading records from a spreadsheet instead of one at a time. Off until your data is ready for it.",
};

export function DelegatedFeatureFlags({
  flags,
  mayUpdate,
}: {
  flags: DelegatedFeatureFlagPayload[];
  /**
   * Whether this caller holds `org:feature_flag:update` (§21.3). Without it
   * the list is readable and no toggle is rendered; the route refuses the
   * write regardless (§63, CODING_STANDARDS 1.6).
   */
  mayUpdate: boolean;
}) {
  const router = useRouter();
  /** The one flag a write is in flight for; a second flag is a second request. */
  const [writing, setWriting] = useState<string | null>(null);
  const [refreshing, startRefresh] = useTransition();

  const toggle = async (flag: DelegatedFeatureFlagPayload) => {
    setWriting(flag.key);

    const result = await apiFetch<DelegatedFeatureFlagWritePayload>(
      `/api/feature-flags/settings/${flag.key}`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        // Through the contract the route parses, so the browser cannot send a
        // body the route would refuse (CODING_STANDARDS 2.4 is still the
        // route's check; this is the honest request, 1.6).
        body: JSON.stringify(delegatedFeatureFlagInput.parse({ enabled: !flag.enabled })),
      },
    );

    setWriting(null);

    if (!result.ok) {
      reportApiFailure(result.error);

      return;
    }

    toast.success(
      result.data.enabled
        ? `${featureFlagLabel(flag.key)} is on for your municipality.`
        : `${featureFlagLabel(flag.key)} is off for your municipality.`,
      { description: `Recorded as ${result.data.action}.` },
    );

    // Re-rendered from the server rather than patched here: whether the
    // municipality now carries a row of its own is §29's layering, and the
    // server is where that is decided.
    startRefresh(() => router.refresh());
  };

  if (flags.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Your municipality has no optional features to choose from.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {flags.map((flag) => {
        const busy = writing === flag.key || refreshing;

        return (
          <Card key={flag.key}>
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2">
                {featureFlagLabel(flag.key)}
                <Badge variant={flag.enabled ? "default" : "outline"}>
                  {flag.enabled ? "On" : "Off"}
                </Badge>
              </CardTitle>
              {mayUpdate ? (
                <Button
                  size="sm"
                  variant={flag.enabled ? "destructive" : "outline"}
                  disabled={busy}
                  onClick={() => void toggle(flag)}
                >
                  {busy ? "Saving…" : flag.enabled ? "Turn off" : "Turn on"}
                </Button>
              ) : null}
            </CardHeader>
            <CardContent className="flex flex-col gap-2 text-sm">
              {DESCRIPTION[flag.key] === undefined ? null : (
                <p className="text-muted-foreground">{DESCRIPTION[flag.key]}</p>
              )}
              <p className="text-muted-foreground">
                {/*
                  The difference between "we chose this" and "the platform
                  chose it for us" (§29), which is the whole of what a
                  delegated administrator is deciding about.
                */}
                {flag.overridden
                  ? "Your municipality chose this."
                  : "Following the platform's default."}
                {flag.updatedAt === null
                  ? null
                  : ` Last changed ${new Date(flag.updatedAt).toLocaleDateString()}.`}
              </p>
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
}
