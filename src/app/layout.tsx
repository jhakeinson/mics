import { ClerkProvider } from "@clerk/nextjs";
import { auth } from "@clerk/nextjs/server";
import type { Metadata } from "next";
import type { CSSProperties } from "react";
import { Geist, Geist_Mono } from "next/font/google";
import { BrandFooter } from "@/components/chrome/brand-footer";
import { BrandHeader } from "@/components/chrome/brand-header";
import { HeaderAuthAction } from "@/components/chrome/header-auth-action";
import { Toaster } from "@/components/ui/sonner";
import { requestLogger } from "@/lib/logging/server";
import { type BrandChrome, platformChrome, tenantChrome } from "@/modules/branding/chrome";
import { tenantThemeStyle } from "@/modules/branding/theme";
import { currentTenant } from "@/modules/tenants/current-tenant";
import type { TenantResolution } from "@/modules/tenants/resolution";

import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

/**
 * The palette, the name, the seal and the tab icon, or the platform's own if
 * the tenant cannot be resolved at all.
 *
 * The layout is the one component every route renders through, including the
 * two that query nothing of their own — the sign-in page and the token
 * showcase. A database that cannot be reached must not turn those into
 * `global-error.tsx`: they worked before branding reached the layout root and
 * they still have everything they need to render.
 *
 * The failure is logged rather than shown (CODING_STANDARDS 7.1). A page that
 * does need the tenant is unaffected — it awaits the same memoized resolution
 * and gets the same rejection.
 */
async function resolvedTenant(): Promise<TenantResolution | null> {
  try {
    return await currentTenant();
  } catch (error) {
    const logger = await requestLogger();

    logger.error("Could not resolve branding; rendering the platform's own", { error });

    return null;
  }
}

/**
 * The element a tenant's palette is applied to (PRD §64.1).
 *
 * The tokens are set here, on the layout root, during server rendering — so
 * every component under it inherits the municipality's colours with no
 * per-component work, and the palette is in the first painted frame rather
 * than arriving after hydration. A client effect or a `useEffect`-driven class
 * is the obvious approach and the wrong one: it flashes the platform theme,
 * which on a white-labelled government portal reads as another
 * municipality's branding (CODING_STANDARDS 6.4, story 9).
 *
 * `currentTenant` is memoized per request, so the page that already asked for
 * the tenant, this layout and `generateMetadata` share one lookup, and the
 * branding arrived inside it.
 *
 * No style attribute is the correct answer for the platform hostname, for a
 * hostname that names nothing, and for a municipality with no usable palette:
 * `:root` then decides, and `:root` is the platform theme (stories 11, 12).
 */
function tenantTheme(resolved: TenantResolution | null): CSSProperties | undefined {
  return resolved?.kind === "TENANT"
    ? tenantThemeStyle(resolved.tenant.branding)
    : undefined;
}

/**
 * Whose system this is, for the header, the footer, the tab and the title
 * (§17, §18, stories 1, 2, 3, 5, 11).
 *
 * The platform's own identity covers every case that is not a resolved tenant,
 * and that is deliberate rather than incidental: a hostname that names nothing
 * renders `not-found.tsx`, which must name no municipality and disclose no
 * tenant (CODING_STANDARDS 7.2, §15).
 */
function chromeFor(resolved: TenantResolution | null): BrandChrome {
  return resolved?.kind === "TENANT"
    ? tenantChrome(resolved.tenant.name, resolved.tenant.branding)
    : platformChrome();
}

/**
 * The tab a staff member picks this portal out of a row of them by (§17,
 * stories 1 and 3).
 *
 * Generated rather than a static export, and there is no `app/favicon.ico`
 * beside this file any more: Next's file convention emits its own
 * `<link rel="icon">` that would win over anything declared here, so the
 * tenant's favicon could never replace the platform's. The platform's icon is
 * served from `public/` instead, at the same path it had, and reached through
 * the fallback in `chrome.ts`.
 *
 * A template rather than a bare string, because a page that titles itself
 * replaces the root's title outright. Without one, "Diagnostics · MICS" would
 * name the vendor's product on a municipality's own hostname — which is story
 * 1's complaint, in the one place a staff member reads it most often.
 */
export async function generateMetadata(): Promise<Metadata> {
  const chrome = chromeFor(await resolvedTenant());

  return {
    title: {
      default: chrome.applicationName,
      template: `%s · ${chrome.applicationName}`,
    },
    description: "Municipal Information & Consolidation System",
    icons: { icon: chrome.faviconUrl },
  };
}

async function isSignedIn(): Promise<boolean> {
  try {
    const session = await auth();
    return session.userId !== null;
  } catch {
    return false;
  }
}

export default async function RootLayout({ children }: LayoutProps<"/">) {
  const [resolved, signedIn] = await Promise.all([resolvedTenant(), isSignedIn()]);
  const chrome = chromeFor(resolved);
  const headerAction =
    resolved?.kind === "NO_TENANT" ? undefined : (
      <HeaderAuthAction initialSignedIn={signedIn} />
    );

  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
      style={tenantTheme(resolved)}
    >
      <body className="min-h-full flex flex-col">
        <ClerkProvider>
          <BrandHeader chrome={chrome} action={headerAction} />
          {children}
          <BrandFooter chrome={chrome} />
          <Toaster />
        </ClerkProvider>
      </body>
    </html>
  );
}
