"use client";

import { useState, useTransition } from "react";

import { apiFetch } from "@/lib/api/fetch";
import { SCOPE_KEY_PARAM } from "@/lib/api/scope-key";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type { ApiResult } from "@/lib/api/result";

import { ApiErrorAlert, DiagnosticsFacts, type Diagnostics } from "./contract-view";

/**
 * The browser half of the demonstration: each button drives one branch of the
 * contract through `apiFetch`, so every failure path is observable before a
 * business endpoint exists to fail.
 *
 * The scope key arrives as a prop because only the server can compute one
 * (ADR-0004), and a read reaches the API without one at its peril: the handler
 * refuses it. Holding it in the browser gives the page nothing it did not
 * already have — the handler recomputes the key from the session and the
 * hostname, so this copy authorizes exactly nothing (CODING_STANDARDS 1.1).
 */
const PROBES = [
  { label: "Succeed", query: "" },
  { label: "Fail: unexpected", query: "?fail=unexpected" },
  { label: "Fail: not found", query: "?fail=not-found" },
  { label: "Fail: validation", query: "?fail=nonsense" },
] as const;

export function DiagnosticsProbe({ scopeKey }: { scopeKey: string | null }) {
  const [result, setResult] = useState<ApiResult<Diagnostics> | null>(null);
  const [pending, startTransition] = useTransition();

  const run = (query: string) => {
    const params = new URLSearchParams(query);

    if (scopeKey !== null) {
      params.set(SCOPE_KEY_PARAM, scopeKey);
    }

    startTransition(async () => {
      setResult(await apiFetch<Diagnostics>(`/api/diagnostics?${params.toString()}`));
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Browser read</CardTitle>
        <CardDescription>
          <code>apiFetch(&quot;/api/diagnostics&quot;)</code>
        </CardDescription>
      </CardHeader>
      <CardContent className="min-h-16">
        {result === null ? (
          <p className="text-sm text-muted-foreground">Choose a path to exercise.</p>
        ) : result.ok ? (
          <DiagnosticsFacts diagnostics={result.data} />
        ) : (
          <ApiErrorAlert error={result.error} />
        )}
      </CardContent>
      <CardFooter className="flex flex-wrap gap-2">
        {PROBES.map((probe) => (
          <Button
            key={probe.label}
            variant="outline"
            disabled={pending}
            onClick={() => run(probe.query)}
          >
            {probe.label}
          </Button>
        ))}
      </CardFooter>
    </Card>
  );
}
