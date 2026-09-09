"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import type {
  EnvironmentRolloutPayload,
  FeatureFlagRolloutPayload,
} from "@/app/api/platform/feature-flags/payload";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { FeatureFlagEnvironment } from "@/lib/feature-flags/environment";
import { featureFlagEnvironmentLabel } from "@/lib/feature-flags/labels";

import { applyFeatureFlagWrite } from "../apply";
import { ConfigurationEditor } from "./configuration-editor";

/**
 * One flag's rollout, across §30's environments and every municipality
 * (PRD §36, §29).
 *
 * Environments are tabs and not four stacked tables, because §36's reason for
 * having them is that development runs ahead of production — an administrator
 * is looking at one of them at a time, and the one they are looking at is the
 * one their next write lands in. Which is also why the tab label is the
 * environment's own value: the write says `production` and so does the tab.
 *
 * No count is recomputed here after a write. Turning the platform-wide default
 * off changes the answer for every municipality that was inheriting it, so a
 * landed write re-renders the page from the server and the new answer comes
 * from the same layering an evaluation uses (§29). The alternative is §29
 * reimplemented in a browser, half a release behind.
 */

/** How a municipality came by its answer (§29) — the difference between a
 * decision the tenant or the platform made. */
function Source({ overridden }: { overridden: boolean }) {
  return overridden ? (
    <Badge variant="secondary">Own override</Badge>
  ) : (
    <span className="text-muted-foreground">Inherited</span>
  );
}

function StateBadge({ enabled }: { enabled: boolean }) {
  return (
    <Badge variant={enabled ? "default" : "outline"}>{enabled ? "On" : "Off"}</Badge>
  );
}

/**
 * §27's targeting, shown and not edited.
 *
 * Read-only deliberately: targeting is written through the same routes and the
 * same contract, but it is the *rollout plan* rather than the flag's state or
 * its parameters, and it reads as a permission when it is put in a form beside
 * two toggles — which is exactly what a flag is not (§33,
 * CODING_STANDARDS 1.5). It is here because an administrator reading a `false`
 * needs to know whether the capability is off or merely not yet admitted to
 * their role.
 */
function Targeting({ roles }: { roles: string[] | null }) {
  if (roles === null) {
    return <span className="text-muted-foreground">Every role</span>;
  }

  if (roles.length === 0) {
    return <span className="text-muted-foreground">No role yet</span>;
  }

  return (
    <span className="flex flex-wrap gap-1">
      {roles.map((role) => (
        <Badge key={role} variant="outline" className="font-mono text-xs">
          {role}
        </Badge>
      ))}
    </span>
  );
}

function EnvironmentPanel({
  flagKey,
  environment,
  mayUpdate,
  onWritten,
}: {
  flagKey: FeatureFlagRolloutPayload["key"];
  environment: EnvironmentRolloutPayload;
  mayUpdate: boolean;
  onWritten: () => void;
}) {
  /** The one row a write is in flight for: a municipality id, or the default. */
  const [writing, setWriting] = useState<string | null>(null);
  const busy = (row: string) => writing === row;

  const write = async (row: string, path: string, enabled: boolean, succeeded: string) => {
    setWriting(row);

    const landed = await applyFeatureFlagWrite(
      path,
      { environment: environment.environment, enabled },
      succeeded,
    );

    setWriting(null);

    if (landed) {
      onWritten();
    }
  };

  const label = featureFlagEnvironmentLabel(environment.environment);

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle className="flex items-center gap-2">
            Platform-wide default
            <StateBadge enabled={environment.default.enabled} />
          </CardTitle>
          {mayUpdate ? (
            <Button
              size="sm"
              variant={environment.default.enabled ? "destructive" : "outline"}
              disabled={busy("default")}
              onClick={() =>
                void write(
                  "default",
                  `/api/platform/feature-flags/${flagKey}`,
                  !environment.default.enabled,
                  environment.default.enabled
                    ? `Off by default in ${environment.environment}.`
                    : `On by default in ${environment.environment}.`,
                )
              }
            >
              {busy("default")
                ? "Saving…"
                : environment.default.enabled
                  ? "Turn off"
                  : "Turn on"}
            </Button>
          ) : null}
        </CardHeader>
        <CardContent className="flex flex-col gap-6">
          <dl className="flex flex-wrap gap-x-8 gap-y-2 text-sm">
            <div className="flex gap-2">
              <dt className="text-muted-foreground">Role targeting</dt>
              <dd>
                <Targeting roles={environment.default.roles} />
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="text-muted-foreground">Last changed</dt>
              <dd>
                {environment.default.updatedAt === null
                  ? "Never"
                  : new Date(environment.default.updatedAt).toLocaleString()}
              </dd>
            </div>
          </dl>

          <ConfigurationEditor
            flagKey={flagKey}
            environment={environment.environment}
            config={environment.default.config}
            mayUpdate={mayUpdate}
            onWritten={onWritten}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>
            Municipalities in {label}
            <span className="ml-2 text-sm font-normal text-muted-foreground">
              {environment.enabledMunicipalityIds.length} of{" "}
              {environment.municipalities.length} have it on
            </span>
          </CardTitle>
        </CardHeader>
        <CardContent>
          {environment.municipalities.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No municipalities are registered yet.
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Municipality</TableHead>
                  <TableHead>Tenant</TableHead>
                  <TableHead>Capability</TableHead>
                  <TableHead>Decided by</TableHead>
                  {mayUpdate ? (
                    <TableHead className="text-right">Override</TableHead>
                  ) : null}
                </TableRow>
              </TableHeader>
              <TableBody>
                {environment.municipalities.map((municipality) => (
                  <TableRow key={municipality.id}>
                    <TableCell className="font-medium">{municipality.name}</TableCell>
                    <TableCell>
                      {/*
                        A withdrawn tenant still has rows (§47 archives rather
                        than deletes), and "who has this on" reads very
                        differently if one of them is no longer being served.
                      */}
                      {municipality.status === "ACTIVE" ? (
                        <span className="text-muted-foreground">Served</span>
                      ) : (
                        <Badge variant="outline">{municipality.status}</Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      <StateBadge enabled={municipality.state.enabled} />
                    </TableCell>
                    <TableCell>
                      <Source overridden={municipality.overridden} />
                    </TableCell>
                    {mayUpdate ? (
                      <TableCell className="text-right">
                        <Button
                          size="sm"
                          variant={municipality.state.enabled ? "destructive" : "outline"}
                          disabled={busy(municipality.id)}
                          onClick={() =>
                            void write(
                              municipality.id,
                              `/api/platform/feature-flags/${flagKey}/municipalities/${municipality.id}`,
                              !municipality.state.enabled,
                              municipality.state.enabled
                                ? `Off for ${municipality.name}.`
                                : `On for ${municipality.name}.`,
                            )
                          }
                        >
                          {busy(municipality.id)
                            ? "Saving…"
                            : municipality.state.enabled
                              ? "Turn off"
                              : "Turn on"}
                        </Button>
                      </TableCell>
                    ) : null}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export function FeatureFlagRollout({
  rollout,
  mayUpdate,
}: {
  rollout: FeatureFlagRolloutPayload;
  /**
   * Whether this caller holds `platform.feature_flag.update` (§21.4). Without
   * it the rollout is readable and none of the controls are rendered; the
   * routes refuse the writes regardless (§63, CODING_STANDARDS 1.6).
   */
  mayUpdate: boolean;
}) {
  const router = useRouter();
  const [, startRefresh] = useTransition();
  const refresh = () => startRefresh(() => router.refresh());

  const environments = rollout.environments;
  const first: FeatureFlagEnvironment | undefined = environments[0]?.environment;

  if (first === undefined) {
    return <p className="text-sm text-muted-foreground">No environments are declared.</p>;
  }

  return (
    <Tabs defaultValue={first} className="gap-6">
      <TabsList>
        {environments.map((environment) => (
          <TabsTrigger key={environment.environment} value={environment.environment}>
            {featureFlagEnvironmentLabel(environment.environment)}
          </TabsTrigger>
        ))}
      </TabsList>
      {environments.map((environment) => (
        <TabsContent key={environment.environment} value={environment.environment}>
          <EnvironmentPanel
            flagKey={rollout.key}
            environment={environment}
            mayUpdate={mayUpdate}
            onWritten={refresh}
          />
        </TabsContent>
      ))}
    </Tabs>
  );
}
