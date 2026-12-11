"use client";

import {
  Building2,
  CopyCheck,
  FileBarChart2,
  GitMerge,
  Globe,
  History,
  LayoutDashboard,
  MapPin,
  Menu,
  Palette,
  SlidersHorizontal,
  ToggleLeft,
  UserCog,
  UserPlus,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useId, useState, type ReactNode } from "react";

import { isNavigationItemActive } from "@/modules/navigation/active";
import type {
  NavigationItemId,
  NavigationModel,
} from "@/modules/navigation/contract";

/**
 * The persistent navigation shell wrapped around authenticated pages inside
 * `src/app/template.tsx` (PRD §17.2, §63; ticket #45).
 *
 * Receives only the server-resolved `NavigationModel` — entries withheld by
 * permission, scope or capability never reach this component or the DOM
 * (CODING_STANDARDS 6.6, 7.2). Every surface, border, text and focus colour
 * resolves through the `--sidebar-*` design tokens so white-labelled tenants
 * paint the shell in their own palette without client-side theme logic
 * (CODING_STANDARDS 6.2, 6.3, 6.4).
 */

const ITEM_ICONS: Readonly<Record<NavigationItemId, LucideIcon>> = {
  dashboard: LayoutDashboard,
  residents: Users,
  "register-resident": UserPlus,
  duplicates: CopyCheck,
  "duplicate-merges": GitMerge,
  reports: FileBarChart2,
  audit: History,
  "settings-branding": Palette,
  "settings-barangays": MapPin,
  "settings-users": UserCog,
  "settings-thresholds": SlidersHorizontal,
  "settings-feature-flags": ToggleLeft,
  "settings-domains": Globe,
  "platform-municipalities": Building2,
  "platform-domains": Globe,
  "platform-feature-flags": ToggleLeft,
  "platform-audit": History,
};

export type AppShellProps = {
  readonly navigation: NavigationModel;
  readonly children: ReactNode;
};

export function AppShell({ navigation, children }: AppShellProps) {
  const pathname = usePathname() ?? "";
  const baseId = useId();
  const navListId = `${baseId}-nav-sections`;
  const [mobileOpen, setMobileOpen] = useState(false);

  return (
    <div className="flex flex-1 flex-col md:flex-row">
      <aside className="w-full shrink-0 border-b border-sidebar-border bg-sidebar text-sidebar-foreground md:w-60 md:border-r md:border-b-0">
        <nav
          aria-label={navigation.label}
          className="flex flex-col"
          onKeyDown={(event) => {
            if (event.key === "Escape" && mobileOpen) {
              setMobileOpen(false);
            }
          }}
        >
          <div className="flex items-center justify-between px-4 py-2 md:hidden">
            <button
              type="button"
              aria-expanded={mobileOpen}
              aria-controls={navListId}
              onClick={() => setMobileOpen((open) => !open)}
              className="inline-flex min-h-9 items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sidebar-ring"
            >
              {mobileOpen ? (
                <X className="size-4 shrink-0" aria-hidden="true" />
              ) : (
                <Menu className="size-4 shrink-0" aria-hidden="true" />
              )}
              <span>{mobileOpen ? "Close menu" : "Menu"}</span>
            </button>
          </div>

          <div
            id={navListId}
            className={
              mobileOpen
                ? "flex flex-col gap-5 px-3 pb-4 md:flex md:py-5"
                : "hidden flex-col gap-5 px-3 pb-4 md:flex md:py-5"
            }
          >
            {navigation.sections.map((section) => {
              const sectionHeadingId = `${baseId}-section-${section.id}`;

              return (
                <div key={section.id} className="flex flex-col gap-1">
                  <p
                    id={sectionHeadingId}
                    className="px-2.5 pb-1 text-xs font-semibold tracking-wider uppercase text-sidebar-foreground/70"
                  >
                    {section.label}
                  </p>
                  <ul
                    aria-labelledby={sectionHeadingId}
                    className="flex flex-col gap-0.5"
                  >
                    {section.items.map((item) => {
                      const active = isNavigationItemActive(pathname, item.id);
                      const Icon = ITEM_ICONS[item.id];

                      return (
                        <li key={item.id}>
                          <Link
                            href={item.href}
                            aria-current={active ? "page" : undefined}
                            onClick={() => setMobileOpen(false)}
                            className={
                              active
                                ? "flex min-h-9 items-center gap-2.5 rounded-md border-l-2 border-sidebar-primary-foreground/60 bg-sidebar-primary px-2.5 py-2 text-sm font-semibold text-sidebar-primary-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sidebar-ring"
                                : "flex min-h-9 items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sidebar-ring"
                            }
                          >
                            <Icon className="size-4 shrink-0" aria-hidden="true" />
                            <span className="truncate">{item.label}</span>
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}
          </div>
        </nav>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
    </div>
  );
}
