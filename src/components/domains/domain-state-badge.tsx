import { Badge } from "@/components/ui/badge";

import type { DomainStateTone } from "./domain-state";

/**
 * A domain's state as a badge (ticket 142). The tone decides the variant and the
 * words are always on it, so nothing is carried by colour alone.
 */
const VARIANTS = {
  SERVING: "default",
  WAITING: "secondary",
  ACTION_NEEDED: "destructive",
  RETIRED: "outline",
} as const satisfies Record<DomainStateTone, string>;

export function DomainStateBadge({ label, tone }: { label: string; tone: DomainStateTone }) {
  return <Badge variant={VARIANTS[tone]}>{label}</Badge>;
}
