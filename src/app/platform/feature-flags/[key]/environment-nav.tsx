import Link from "next/link";

import { buttonVariants } from "@/components/ui/button";
import {
  FEATURE_FLAG_ENVIRONMENTS,
  type FeatureFlagEnvironment,
} from "@/lib/feature-flags/environment";
import { featureFlagEnvironmentLabel } from "@/lib/feature-flags/labels";
import type { FeatureFlagKey } from "@/lib/feature-flags/registry";

/**
 * Which of §30's environments the rollout below is being read in (PRD §36).
 *
 * Links and not tabs, with the environment in the query string, because
 * choosing an environment chooses which municipality rows are shown — and
 * CODING_STANDARDS 6.5 puts that state in the URL. It is also the practical
 * answer: an administrator staging a release sends a colleague the rollout
 * they are looking at, and a re-render after a write cannot lose the
 * environment it was made in.
 *
 * Server-rendered, so the environment is settled before the page is, and the
 * panel for the other three is never sent.
 */
export function EnvironmentNav({
  flagKey,
  selected,
}: {
  flagKey: FeatureFlagKey;
  selected: FeatureFlagEnvironment;
}) {
  return (
    <nav aria-label="Environment" className="flex flex-wrap gap-2">
      {FEATURE_FLAG_ENVIRONMENTS.map((environment) => (
        <Link
          key={environment}
          href={`/platform/feature-flags/${flagKey}?environment=${environment}`}
          aria-current={environment === selected ? "page" : undefined}
          className={buttonVariants({
            size: "sm",
            variant: environment === selected ? "secondary" : "ghost",
          })}
        >
          {featureFlagEnvironmentLabel(environment)}
        </Link>
      ))}
    </nav>
  );
}
