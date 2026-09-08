import Link from "next/link";

import { Button } from "@/components/ui/button";

export default function Home() {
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
