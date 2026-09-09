import type { Metadata } from "next";
import Link from "next/link";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { currentScopeKey, serverApiFetch } from "@/lib/api/server-fetch";
import { AppError } from "@/lib/errors/app-error";

import { ApiErrorAlert } from "@/components/failure/api-error-alert";

import { DiagnosticsFacts, type Diagnostics } from "./contract-view";
import { DiagnosticsProbe } from "./probe";

export const metadata: Metadata = {
  title: "Diagnostics · MICS",
  description: "The error contract and the two fetch layers, observable.",
};

/**
 * The read path of ADR 0001's amendment, end to end: a server component that
 * holds no query of its own and reaches `/api/diagnostics` as the signed-in
 * user in the hostname's tenant. Both branches of the result are rendered,
 * because the type gives the caller no way to skip one.
 */
export default async function DiagnosticsPage({ searchParams }: PageProps<"/diagnostics">) {
  const { fail } = await searchParams;

  // The render path's counterpart to the API probes: uncaught on purpose, so
  // it travels to `src/app/error.tsx` and the page is replaced by the failure
  // state. That is the demonstration that a throwing route reaches our
  // boundary and not the framework's error page (PRD §85). The one throw on a
  // query parameter that CODING_STANDARDS 2.1 would otherwise forbid — an
  // unrecognised value is ignored rather than rejected, and only this exact
  // one fails.
  if (fail === "render") {
    throw new AppError("INTERNAL_ERROR", {
      detail: "diagnostics render probe: this throw is the point",
      logFields: { probe: "render" },
    });
  }

  const [result, scopeKey] = await Promise.all([
    // Uncached, unlike a business read: the payload carries this request's
    // correlation id and the moment it was checked, and a cached copy would
    // show the page a previous request's id (§86). The demonstration surface
    // is worth an uncached hop; a resident list is not.
    serverApiFetch<Diagnostics>("/api/diagnostics", { cache: "no-store" }),
    // The browser cannot derive one, so the render hands it down (ADR-0004).
    currentScopeKey(),
  ]);

  return (
    <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-8 px-6 py-16">
      <header className="flex flex-col gap-2">
        <h1 className="text-3xl font-semibold tracking-tight">Diagnostics</h1>
        <p className="text-muted-foreground">
          One read performed on the server, one performed in the browser, both through the
          same API and the same error contract.
        </p>
      </header>

      <Card>
        <CardHeader>
          <CardTitle>Server read</CardTitle>
          <CardDescription>
            <code>serverApiFetch(&quot;/api/diagnostics&quot;)</code>
          </CardDescription>
        </CardHeader>
        <CardContent>
          {result.ok ? (
            <DiagnosticsFacts diagnostics={result.data} />
          ) : (
            <ApiErrorAlert error={result.error} />
          )}
        </CardContent>
      </Card>

      <DiagnosticsProbe scopeKey={scopeKey} />

      <Card>
        <CardHeader>
          <CardTitle>Render failure</CardTitle>
          <CardDescription>
            A server component that throws, caught by <code>src/app/error.tsx</code>
          </CardDescription>
        </CardHeader>
        <CardFooter>
          <Button asChild variant="outline">
            <Link href="/diagnostics?fail=render">Throw during render</Link>
          </Button>
        </CardFooter>
      </Card>
    </main>
  );
}
