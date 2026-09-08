import type { Metadata } from "next";

import { serverApiFetch } from "@/lib/api/server-fetch";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

import { ApiErrorAlert, DiagnosticsFacts, type Diagnostics } from "./contract-view";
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
export default async function DiagnosticsPage() {
  const result = await serverApiFetch<Diagnostics>("/api/diagnostics");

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

      <DiagnosticsProbe />
    </main>
  );
}
