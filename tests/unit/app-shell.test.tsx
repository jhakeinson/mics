import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { NavigationModel } from "@/modules/navigation/contract";

/**
 * Markup and template integration tests for `AppShell` and `RootTemplate`
 * (PRD §17.2, §63; ticket #45).
 *
 * Rendered server-side via `renderToStaticMarkup` to verify landmarks,
 * `aria-current="page"`, mobile disclosure wiring, `--sidebar-*` token usage,
 * and zero wrapper markup when `resolveNavigation` returns `null`.
 */

const routing = vi.hoisted(() => ({
  pathname: "/settings/branding",
}));

const templateDeps = vi.hoisted(() => ({
  correlationId: vi.fn<() => Promise<string>>(),
  resolveNavigation: vi.fn<() => Promise<NavigationModel | null>>(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => routing.pathname,
}));

vi.mock("@/lib/logging/server", () => ({
  correlationId: () => templateDeps.correlationId(),
}));

vi.mock("@/modules/navigation/server", () => ({
  resolveNavigation: () => templateDeps.resolveNavigation(),
}));

const { AppShell } = await import("@/components/chrome/app-shell");
const RootTemplate = (await import("@/app/template")).default;

const TENANT_NAVIGATION: NavigationModel = {
  kind: "TENANT",
  label: "Municipal navigation",
  sections: [
    {
      id: "workspace",
      label: "Workspace",
      items: [
        { id: "dashboard", label: "Dashboard", href: "/dashboard" },
        { id: "residents", label: "Residents", href: "/residents" },
        { id: "register-resident", label: "Register resident", href: "/residents/new" },
        { id: "duplicates", label: "Duplicate review", href: "/duplicates" },
        { id: "duplicate-merges", label: "Duplicates to merge", href: "/duplicates/merges" },
      ],
    },
    {
      id: "settings",
      label: "Settings",
      items: [
        { id: "settings-branding", label: "Branding", href: "/settings/branding" },
        { id: "settings-domains", label: "Domains", href: "/settings/domains" },
      ],
    },
  ],
};

const PLATFORM_NAVIGATION: NavigationModel = {
  kind: "PLATFORM",
  label: "Platform navigation",
  sections: [
    {
      id: "platform",
      label: "Platform",
      items: [
        { id: "platform-municipalities", label: "Municipalities", href: "/platform/municipalities" },
        { id: "platform-domains", label: "Domains", href: "/platform/domains" },
        { id: "platform-feature-flags", label: "Feature flags", href: "/platform/feature-flags" },
        { id: "platform-audit", label: "Audit trail", href: "/platform/audit" },
      ],
    },
  ],
};

function renderShell(navigation: NavigationModel, pathname: string): string {
  routing.pathname = pathname;

  return renderToStaticMarkup(
    <AppShell navigation={navigation}>
      <main>Page content</main>
    </AppShell>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  routing.pathname = "/settings/branding";
  templateDeps.correlationId.mockResolvedValue("3f2504e0-4f89-41d3-9a0c-0305e82c3339");
  templateDeps.resolveNavigation.mockResolvedValue(null);
});

describe("AppShell", () => {
  it("renders a single labeled nav landmark, section labels, links and children", () => {
    const html = renderShell(TENANT_NAVIGATION, "/settings/branding");

    expect(html.match(/<nav\b/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Municipal navigation"');
    expect(html).toContain("Workspace");
    expect(html).toContain("Settings");
    expect(html).toContain('href="/settings/branding"');
    expect(html).toContain("Page content");
  });

  it("marks exactly one link with aria-current='page' on nested and sibling routes", () => {
    const onBranding = renderShell(TENANT_NAVIGATION, "/settings/branding");

    expect(onBranding.match(/aria-current="page"/g)).toHaveLength(1);
    expect(onBranding).toMatch(/aria-current="page"[^>]*href="\/settings\/branding"|href="\/settings\/branding"[^>]*aria-current="page"/);

    const onRegister = renderShell(TENANT_NAVIGATION, "/residents/new");

    expect(onRegister.match(/aria-current="page"/g)).toHaveLength(1);
    expect(onRegister).toMatch(/aria-current="page"[^>]*href="\/residents\/new"|href="\/residents\/new"[^>]*aria-current="page"/);

    const onResidentDetail = renderShell(TENANT_NAVIGATION, "/residents/0192f0e1-0000-7000-8000-000000000001");

    expect(onResidentDetail.match(/aria-current="page"/g)).toHaveLength(1);
    expect(onResidentDetail).toMatch(/aria-current="page"[^>]*href="\/residents"|href="\/residents"[^>]*aria-current="page"/);

    const onMergeDetail = renderShell(TENANT_NAVIGATION, "/duplicates/0192f0e1-0000-7000-8000-000000000002/merge");

    expect(onMergeDetail.match(/aria-current="page"/g)).toHaveLength(1);
    expect(onMergeDetail).toMatch(/aria-current="page"[^>]*href="\/duplicates\/merges"|href="\/duplicates\/merges"[^>]*aria-current="page"/);
  });

  it("renders the platform shell with its own landmark label and active feature-flag subpath", () => {
    const html = renderShell(PLATFORM_NAVIGATION, "/platform/feature-flags/dashboard");

    expect(html).toContain('aria-label="Platform navigation"');
    expect(html).toContain("Platform");
    expect(html).not.toContain("Workspace");
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-current="page"[^>]*href="\/platform\/feature-flags"|href="\/platform\/feature-flags"[^>]*aria-current="page"/);
  });

  it("wires the mobile toggle button with aria-expanded and aria-controls pointing to the nav list", () => {
    const html = renderShell(TENANT_NAVIGATION, "/dashboard");
    const controlsMatch = /aria-controls="([^"]+)"/.exec(html);

    expect(html).toContain('aria-expanded="false"');
    expect(controlsMatch).not.toBeNull();
    expect(html).toContain(`id="${controlsMatch![1]}"`);
  });

  it("hides decorative icons from assistive technologies and paints exclusively with --sidebar-* tokens", () => {
    const html = renderShell(TENANT_NAVIGATION, "/settings/branding");

    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("bg-sidebar");
    expect(html).toContain("border-sidebar-border");
    expect(html).toContain("text-sidebar-foreground");
    expect(html).toContain("bg-sidebar-primary");
    expect(html).toContain("text-sidebar-primary-foreground");
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,6}\b/);
  });
});

describe("RootTemplate", () => {
  it("renders children directly with no shell markup when resolveNavigation returns null", async () => {
    templateDeps.resolveNavigation.mockResolvedValue(null);

    const element = (await RootTemplate({
      children: <main>Public screen</main>,
      params: Promise.resolve({}),
    })) as ReactElement;
    const html = renderToStaticMarkup(element);

    expect(html).toBe("<main>Public screen</main>");
    expect(html).not.toContain("<aside");
    expect(html).not.toContain("<nav");
  });

  it("mounts AppShell around children when resolveNavigation returns a model", async () => {
    templateDeps.resolveNavigation.mockResolvedValue(TENANT_NAVIGATION);

    const element = (await RootTemplate({
      children: <main>Authenticated screen</main>,
      params: Promise.resolve({}),
    })) as ReactElement;
    const html = renderToStaticMarkup(element);

    expect(html).toContain("<aside");
    expect(html).toContain('aria-label="Municipal navigation"');
    expect(html).toContain("<main>Authenticated screen</main>");
  });
});
