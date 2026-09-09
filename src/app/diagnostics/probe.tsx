"use client";

import { useState, useTransition } from "react";

import { apiFetch } from "@/lib/api/fetch";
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

import { ApiErrorAlert } from "@/components/failure/api-error-alert";

import { DiagnosticsFacts, type Diagnostics } from "./contract-view";

/**
 * The browser half of the demonstration: each button drives one branch of the
 * contract through `apiFetch`, so every failure path is observable before a
 * business endpoint exists to fail.
 */
const PROBES = [
  { label: "Succeed", query: "" },
  { label: "Fail: unexpected", query: "?fail=unexpected" },
  { label: "Fail: not found", query: "?fail=not-found" },
  { label: "Fail: validation", query: "?fail=nonsense" },
] as const;

export function DiagnosticsProbe() {
  const [result, setResult] = useState<ApiResult<Diagnostics> | null>(null);
  const [pending, startTransition] = useTransition();

  const run = (query: string) => {
    startTransition(async () => {
      setResult(await apiFetch<Diagnostics>(`/api/diagnostics${query}`));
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
