import type { Metadata } from "next";

import { serverApiFetch } from "@/lib/api/server-fetch";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

import { DiagnosticsProbe } from "./probe";

export const metadata: Metadata = {
  title: "Diagnostics · MICS",
  description: "The error contract and the two fetch layers, observable.",
};

type Diagnostics = {
  status: string;
  correlationId: string;
  checkedAt: string;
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
            <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
              <dt className="text-muted-foreground">Status</dt>
              <dd className="font-medium">{result.data.status}</dd>
              <dt className="text-muted-foreground">Correlation id</dt>
              <dd className="font-mono text-xs">{result.data.correlationId}</dd>
              <dt className="text-muted-foreground">Checked at</dt>
              <dd className="font-mono text-xs">{result.data.checkedAt}</dd>
            </dl>
          ) : (
            <Alert variant="destructive">
              <AlertTitle>{result.error.message}</AlertTitle>
              <AlertDescription>
                Reference <span className="font-mono">{result.error.correlationId}</span> when
                you contact your system administrator.
              </AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>

      <DiagnosticsProbe />
    </main>
  );
}
