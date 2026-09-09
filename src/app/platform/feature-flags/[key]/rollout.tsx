"use client";

import { useRouter } from "next/navigation";
import { useTransition } from "react";

import type { EnvironmentRolloutPayload } from "@/app/api/platform/feature-flags/payload";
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
import { featureFlagEnvironmentLabel } from "@/lib/feature-flags/labels";
import type { FeatureFlagKey } from "@/lib/feature-flags/registry";

import { ConfigurationEditor } from "./configuration-editor";

/**
 * One flag's rollout in one environment: the platform-wide default, its
 * parameters, and every municipality's answer (PRD §36, §29).
 *
 * Which environment is the page's decision, from the URL
 * (CODING_STANDARDS 6.5), so this component renders one and never four. The
 * environment it writes in is the one it was handed.
 *
 * No count is recomputed here after a write. Turning the platform-wide default
 * off changes the answer for every municipality that was inheriting it, so a
 * landed write re-renders the page from the server and the new answer comes
 * from the same layering an evaluation uses (§29). The alternative is §29
 * reimplemented in a browser, half a release behind.
 */

/** How a municipality came by its answer (§29) — the difference between a
 * decision the tenant made and one the platform made for it. */
function Source({ overridden }: { overridden: boolean }) {
  return overridden ? (
    <Badge variant="secondary">Own override</Badge>
  ) : (
    <span className="text-muted-foreground">Inherited</span>
  );
}

function StateBadge({ enabled }: { enabled: boolean }) {
  return <Badge variant={enabled ? "default" : "outline"}>{enabled ? "On" : "Off"}</Badge>;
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

export function FeatureFlagRollout({
  flagKey,
  environment,
  mayUpdate,
}: {
  flagKey: FeatureFlagKey;
  /** The one environment the URL selected, already resolved by the page. */
  environment: EnvironmentRolloutPayload;
  /**
   * Whether this caller holds `platform.feature_flag.update` (§21.4). Without
   * it the rollout is readable and no control is rendered; the routes refuse
   * the writes regardless (§63, CODING_STANDARDS 1.6).
   */
  mayUpdate: boolean;
}) {
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();

  const write = async (path: string, enabled: boolean, succeeded: string) => {
    const landed = await applyFlagWrite(
      path,
      { environment: environment.environment, enabled },
      succeeded,
    );

    if (landed) {
      startRefresh(() => router.refresh());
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
            <FlagToggle
              enabled={environment.default.enabled}
              disabled={refreshing}
              onToggle={(next) =>
                write(
                  `/api/platform/feature-flags/${flagKey}`,
                  next,
                  next
                    ? `On by default in ${environment.environment}.`
                    : `Off by default in ${environment.environment}.`,
                )
              }
            />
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
            onWritten={() => startRefresh(() => router.refresh())}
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
                    <TableHead className="text-right">Change</TableHead>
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
                        <FlagToggle
                          enabled={municipality.state.enabled}
                          disabled={refreshing}
                          onToggle={(next) =>
                            write(
                              `/api/platform/feature-flags/${flagKey}/municipalities/${municipality.id}`,
                              next,
                              next
                                ? `On for ${municipality.name}.`
                                : `Off for ${municipality.name}.`,
                            )
                          }
                        />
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
