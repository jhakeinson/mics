import Link from "next/link";
import { notFound } from "next/navigation";

import { Button } from "@/components/ui/button";
import { currentTenant } from "@/modules/tenants/current-tenant";

/**
 * The first surface the hostname decides (PRD §13).
 *
 * Three outcomes, and no fourth: the platform's own hostname shows the
 * platform (§8.1, §20.2), a hostname that names a tenant shows that
 * municipality, and a hostname that names nothing renders
 * `src/app/not-found.tsx` — a page that names no municipality and says nothing
 * about which tenants exist (CODING_STANDARDS 7.2, PRD §15).
 */
export default async function Home() {
  const resolution = await currentTenant();

  if (resolution.kind === "NO_TENANT") {
    // Called in the render path, uncaught, so the not-found boundary renders
    // and the response carries a 404. The hostname that failed is in the log,
    // not on the page.
    notFound();
  }

  if (resolution.kind === "PLATFORM") {
    return <PlatformHome />;
  }

  return <TenantHome name={resolution.tenant.name} />;
}

function PlatformHome() {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-start justify-center gap-6 px-6 py-24">
      <h1 className="text-3xl font-semibold tracking-tight">
        Municipal Information &amp; Consolidation System
      </h1>
      <p className="max-w-xl text-muted-foreground">
        Barangays maintain resident records; municipal staff consolidate across them.
      </p>
      <Button asChild>
        <Link href="/design-tokens">Design tokens</Link>
      </Button>
    </main>
  );
}

/**
 * The tenant's own landing page. It names the municipality the hostname
 * resolved to and nothing else — the palette, the logo and the app name arrive
 * with Phase 3's branding (§17.2, §64.1).
 */
function TenantHome({ name }: { name: string }) {
  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-start justify-center gap-6 px-6 py-24">
      <h1 className="text-3xl font-semibold tracking-tight">{name}</h1>
      <p className="max-w-xl text-muted-foreground">
        Barangays maintain resident records; municipal staff consolidate across them.
      </p>
      <Button asChild>
        <Link href="/design-tokens">Design tokens</Link>
      </Button>
    </main>
  );
}
