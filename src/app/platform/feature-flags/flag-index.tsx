"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTransition } from "react";

import type { FeatureFlagSummaryPayload } from "@/app/api/platform/feature-flags/payload";
import { applyFlagWrite } from "@/components/feature-flags/apply-write";
import { FlagToggle } from "@/components/feature-flags/flag-toggle";
import { Badge } from "@/components/ui/badge";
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

/**
 * Every declared flag, its platform-wide default in each of §30's
 * environments, and how far the rollout has got (PRD §36, §88).
 *
 * The one write on this screen is the global default, and it is deliberately
 * the one that is a single click: §36's "turn a flag off immediately, without
 * a release" is about withdrawing a misbehaving capability from everybody, and
 * making that two pages deep would be making it slow when it matters most.
 * Staging a rollout — one municipality, some configuration — is the other
 * direction, and every row links straight to it in the environment the row is
 * about.
 *
 * Which municipalities have it on is a count here and a list of names one
 * click away. That is the shape the API answers it in, and the shape it is
 * read in: five keys times four environments times every tenant is not a table
 * anybody scans.
 *
 * Nothing here recomputes a count after a write. The write changes the answer
 * for every municipality that was inheriting the default, so the page is
 * re-rendered from the server and the counts come back from the same layering
 * the evaluation uses (§29). A browser adding one to a number would be a
 * second implementation of it, and the first one to drift would be the one an
 * administrator is reading.
 */

/**
 * How many municipalities have the flag on, said rather than left as a
 * fraction to read: `0 of 12` and `12 of 12` are the two answers that mean
 * something at a glance, and they are the two a bare fraction reads worst.
 */
function municipalitiesOnSentence(total: number, enabled: number): string {
  if (total === 0) {
    return "No municipalities yet";
  }

  if (enabled === 0) {
    return "No municipalities";
  }

  return enabled === total
    ? `All ${total} municipalities`
    : `${enabled} of ${total} municipalities`;
}

export function FeatureFlagIndex({
  initial,
  mayUpdate,
}: {
  initial: FeatureFlagSummaryPayload[];
  /**
   * Whether this caller holds `platform.feature_flag.update` (§21.4). The
   * toggles are absent without it — the routes refuse the writes regardless,
   * and this is only the half that keeps an administrator from discovering
   * that one refused write at a time (§63, CODING_STANDARDS 1.6).
   */
  mayUpdate: boolean;
}) {
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();

  const toggleDefault = async (
    key: FeatureFlagSummaryPayload["key"],
    environment: FeatureFlagEnvironment,
    enabled: boolean,
  ) => {
    const landed = await applyFlagWrite(
      `/api/platform/feature-flags/${key}`,
      { environment, enabled },
      enabled
        ? `${featureFlagLabel(key)} is on by default in ${environment}.`
        : `${featureFlagLabel(key)} is off by default in ${environment}.`,
    );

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
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center gap-2">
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
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Environment</TableHead>
                  <TableHead>Default</TableHead>
                  <TableHead>On for</TableHead>
                  <TableHead>Own overrides</TableHead>
                  {mayUpdate ? <TableHead className="text-right">Change</TableHead> : null}
                </TableRow>
              </TableHeader>
              <TableBody>
                {summary.environments.map((environment) => (
                  <TableRow key={environment.environment}>
                    <TableCell className="font-medium">
                      {/*
                        Straight to the municipalities by name, in this
                        environment — the question the count above only
                        summarizes (§36).
                      */}
                      <Link
                        className="underline underline-offset-4"
                        href={`/platform/feature-flags/${summary.key}?environment=${environment.environment}`}
                      >
                        {featureFlagEnvironmentLabel(environment.environment)}
                      </Link>
                    </TableCell>
                    <TableCell>
                      <Badge variant={environment.default.enabled ? "default" : "outline"}>
                        {environment.default.enabled ? "On" : "Off"}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      {municipalitiesOnSentence(summary.municipalities, environment.enabled)}
                    </TableCell>
                    <TableCell>{environment.overrides}</TableCell>
                    {mayUpdate ? (
                      <TableCell className="text-right">
                        <FlagToggle
                          enabled={environment.default.enabled}
                          disabled={refreshing}
                          onToggle={(next) =>
                            toggleDefault(summary.key, environment.environment, next)
                          }
                        />
                      </TableCell>
                    ) : null}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
