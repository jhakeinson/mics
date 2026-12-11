/**
 * The navigation shell's serializable contract (PRD §17.2, §21.3, §21.4, §63;
 * ticket #45).
 *
 * Pure and dependency-free so both the server resolver and the `"use client"`
 * shell component can share one type shape without pulling database or auth
 * code into the browser bundle (CODING_STANDARDS 6.6).
 *
 * Only entries the server resolved for this actor cross the RSC boundary: an
 * entry omitted by permission, scope or capability never appears in this
 * structure and never reaches the DOM or RSC payload (CODING_STANDARDS 7.2).
 */

export const NAVIGATION_SHELL_KINDS = ["TENANT", "PLATFORM"] as const;

export type NavigationShellKind = (typeof NAVIGATION_SHELL_KINDS)[number];

export const NAVIGATION_ITEM_IDS = [
  "dashboard",
  "residents",
  "register-resident",
  "duplicates",
  "duplicate-merges",
  "reports",
  "audit",
  "settings-branding",
  "settings-barangays",
  "settings-users",
  "settings-thresholds",
  "settings-feature-flags",
  "settings-domains",
  "platform-municipalities",
  "platform-domains",
  "platform-feature-flags",
  "platform-audit",
] as const;

export type NavigationItemId = (typeof NAVIGATION_ITEM_IDS)[number];

export type NavigationItem = {
  readonly id: NavigationItemId;
  readonly label: string;
  readonly href: string;
};

export type NavigationSection = {
  readonly id: string;
  readonly label: string;
  readonly items: readonly NavigationItem[];
};

export type NavigationModel = {
  readonly kind: NavigationShellKind;
  /** Accessible name for the `<nav>` landmark. */
  readonly label: string;
  readonly sections: readonly NavigationSection[];
};
