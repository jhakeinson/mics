import { ClerkProvider } from "@clerk/nextjs";
import type { Metadata } from "next";
import type { CSSProperties } from "react";
import { Geist, Geist_Mono } from "next/font/google";
import { Toaster } from "@/components/ui/sonner";
import { requestLogger } from "@/lib/logging/server";
import { tenantThemeStyle } from "@/modules/branding/theme";
import { currentTenant } from "@/modules/tenants/current-tenant";

import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// Still the platform's: the tenant's application name and favicon become
// generated metadata in the tickets that render them (§64, #38, #39). The
// palette does not wait for them — it is a style attribute, not metadata.
export const metadata: Metadata = {
  title: "MICS",
  description: "Municipal Information & Consolidation System",
};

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
 * the tenant and this layout share one lookup, and the branding arrived inside
 * it. No style attribute is the correct answer for the platform hostname, for
 * a hostname that names nothing, and for a municipality with no usable
 * palette: `:root` then decides, and `:root` is the platform theme (stories
 * 11, 12).
 */
/**
 * The palette, or the platform theme if it cannot be resolved at all.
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
async function tenantTheme(): Promise<CSSProperties | undefined> {
  try {
    const resolution = await currentTenant();

    return resolution.kind === "TENANT"
      ? tenantThemeStyle(resolution.tenant.branding)
      : undefined;
  } catch (error) {
    const logger = await requestLogger();

    logger.error("Could not resolve branding; rendering the platform theme", { error });

    return undefined;
  }
}

export default async function RootLayout({ children }: LayoutProps<"/">) {
  const theme = await tenantTheme();

  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
      style={theme}
    >
      <body className="min-h-full flex flex-col">
        <ClerkProvider>
          {children}
          <Toaster />
        </ClerkProvider>
      </body>
    </html>
  );
}
