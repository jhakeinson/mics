import { ClerkProvider } from "@clerk/nextjs";
import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { Toaster } from "@/components/ui/sonner";
import { CorrelationIdProvider } from "@/lib/logging/correlation-context";
import { correlationId } from "@/lib/logging/server";

import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// Replaced per tenant once branding resolution lands (PRD §64).
export const metadata: Metadata = {
  title: "MICS",
  description: "Municipal Information & Consolidation System",
};

/**
 * Reading the request's correlation id here is what makes every route
 * server-rendered on demand, and that is deliberate: the id has to be the
 * failing request's for `error.tsx` to be worth quoting, and §64.1 puts the
 * tenant's branding tokens on this same element per request anyway, so a
 * prerendered layout was never the destination.
 */
export default async function RootLayout({ children }: LayoutProps<"/">) {
  const id = await correlationId();

  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        <ClerkProvider>
          <CorrelationIdProvider id={id}>{children}</CorrelationIdProvider>
          <Toaster />
        </ClerkProvider>
      </body>
    </html>
  );
}
