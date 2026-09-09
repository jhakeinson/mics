"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import type { FeatureFlagSummaryPayload } from "@/app/api/platform/feature-flags/payload";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { FeatureFlagEnvironment } from "@/lib/feature-flags/environment";
import {
  featureFlagEnvironmentLabel,
  featureFlagLabel,
} from "@/lib/feature-flags/labels";

import { applyFeatureFlagWrite } from "./apply";

/**
 * Every declared flag, its platform-wide default in each of §30's
 * environments, and how far the rollout has got (PRD §36, §88).
 *
 * The one write on this screen is the global default, and it is deliberately
 * the one that is a single click: §36's "turn a flag off immediately, without
 * a release" is about withdrawing a misbehaving capability from everybody, and
 * making that two pages deep would be making it slow when it matters most.
 * Staging a rollout — one municipality, some configuration — is the other
 * direction and lives on the flag's own page.
 *
 * Nothing here recomputes a count after a write. The write changes the answer
 * for every municipality that was inheriting the default, so the page is
 * re-rendered from the server (`router.refresh()`) and the counts come back
 * from the same layering the evaluation uses (§29). A browser adding one to a
 * number would be a second implementation of it, and the first one to drift
 * would be the one an administrator is reading.
 */

/**
 * The rollout, said rather than left as a fraction to read: `0 of 12` and
 * `12 of 12` are the two answers that mean something at a glance, and they are
 * the two a bare fraction reads worst.
 */
function reach(summary: FeatureFlagSummaryPayload, enabled: number): string {
  if (summary.municipalities === 0) {
    return "No municipalities yet";
  }

  if (enabled === 0) {
    return "No municipalities";
  }

  return enabled === summary.municipalities
    ? `All ${summary.municipalities} municipalities`
    : `${enabled} of ${summary.municipalities} municipalities`;
}

export function FeatureFlagIndex({
  initial,
  mayUpdate,
}: {
  initial: FeatureFlagSummaryPayload[];
  /**
   * Whether this caller holds `platform.feature_flag.update` (§21.4). The
   * toggles are absent without it — the routes refuse it regardless, and this
   * is only the half that keeps an administrator from discovering that one
   * refused write at a time (§63, CODING_STANDARDS 1.6).
   */
  mayUpdate: boolean;
}) {
  const router = useRouter();
  /**
   * The one row a write is in flight for — `key` and environment together,
   * because a flag has four defaults and disabling all four would be a claim
   * about requests this component has not made.
   */
  const [writing, setWriting] = useState<string | null>(null);
  const [refreshing, startRefresh] = useTransition();

  const toggleDefault = async (
    summary: FeatureFlagSummaryPayload,
    environment: FeatureFlagEnvironment,
    enabled: boolean,
  ) => {
    const row = `${summary.key}:${environment}`;

    setWriting(row);

    const landed = await applyFeatureFlagWrite(
      `/api/platform/feature-flags/${summary.key}`,
      { environment, enabled },
      enabled
        ? `${featureFlagLabel(summary.key)} is on by default in ${environment}.`
        : `${featureFlagLabel(summary.key)} is off by default in ${environment}.`,
    );

    setWriting(null);

    if (landed) {
      startRefresh(() => router.refresh());
    }
  };

  if (initial.length === 0) {
    return <p className="text-sm text-muted-foreground">No flags are declared.</p>;
  }

  return (
    <div className="flex flex-col gap-6">
      {initial.map((summary) => (
        <Card key={summary.key}>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2">
              {featureFlagLabel(summary.key)}
              <span className="font-mono text-xs font-normal text-muted-foreground">
                {summary.key}
              </span>
              {/*
                Whether a municipal administrator may adopt this flag for their
                own tenant (§36). Stated on the platform's board because it is
                the platform's decision, and because it is what makes a
                municipality's own settings page show one flag and not another.
              */}
              <Badge variant={summary.delegable ? "secondary" : "outline"}>
                {summary.delegable ? "Municipality may choose" : "Platform controlled"}
              </Badge>
            </CardTitle>
            <Button asChild size="sm" variant="outline">
              <Link href={`/platform/feature-flags/${summary.key}`}>Rollout status</Link>
            </Button>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Environment</TableHead>
                  <TableHead>Default</TableHead>
                  <TableHead>On for</TableHead>
                  <TableHead>Own overrides</TableHead>
                  {mayUpdate ? <TableHead className="text-right">Default</TableHead> : null}
                </TableRow>
              </TableHeader>
              <TableBody>
                {summary.environments.map((environment) => {
                  const row = `${summary.key}:${environment.environment}`;
                  const busy = writing === row || refreshing;

                  return (
                    <TableRow key={environment.environment}>
                      <TableCell className="font-medium">
                        {featureFlagEnvironmentLabel(environment.environment)}
                      </TableCell>
                      <TableCell>
                        <Badge variant={environment.default.enabled ? "default" : "outline"}>
                          {environment.default.enabled ? "On" : "Off"}
                        </Badge>
                      </TableCell>
                      <TableCell>{reach(summary, environment.enabled)}</TableCell>
                      <TableCell>{environment.overrides}</TableCell>
                      {mayUpdate ? (
                        <TableCell className="text-right">
                          <Button
                            size="sm"
                            variant={environment.default.enabled ? "destructive" : "outline"}
                            disabled={busy}
                            onClick={() =>
                              void toggleDefault(
                                summary,
                                environment.environment,
                                !environment.default.enabled,
                              )
                            }
                          >
                            {busy
                              ? "Saving…"
                              : environment.default.enabled
                                ? "Turn off"
                                : "Turn on"}
                          </Button>
                        </TableCell>
                      ) : null}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
