/**
 * The reports module's public surface (PRD §53, §66).
 *
 * Empty of reports for now: Phase 10 builds them. What it holds is the
 * capability they are gated on — the flag key and §28's parameters — so the
 * surface that omits itself without it and the browser spec that proves it does
 * read one declaration rather than two copies of a string (`./capability.ts`).
 */
export {
  ADVANCED_REPORTS_FLAG,
  DEFAULT_RECENT_ACTIVITY_LIMIT,
  MAX_RECENT_ACTIVITY_LIMIT,
  recentActivityLimit,
} from "./capability";
