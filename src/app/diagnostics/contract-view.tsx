import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import type { ApiErrorPayload } from "@/lib/errors/contract";

/** The payload `/api/diagnostics` returns, read by both fetch layers. */
export type Diagnostics = {
  status: string;
  correlationId: string;
  checkedAt: string;
};

export function DiagnosticsFacts({ diagnostics }: { diagnostics: Diagnostics }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
      <dt className="text-muted-foreground">Status</dt>
      <dd className="font-medium">{diagnostics.status}</dd>
      <dt className="text-muted-foreground">Correlation id</dt>
      <dd className="font-mono text-xs">{diagnostics.correlationId}</dd>
      <dt className="text-muted-foreground">Checked at</dt>
      <dd className="font-mono text-xs">{diagnostics.checkedAt}</dd>
    </dl>
  );
}

/**
 * The whole of what a failure looks like to a person: the contract's message
 * and the id to quote, and nothing the contract does not carry (PRD §85).
 */
export function ApiErrorAlert({ error }: { error: ApiErrorPayload }) {
  return (
    <Alert variant="destructive">
      <AlertTitle>{error.message}</AlertTitle>
      <AlertDescription>
        <span className="font-mono">{error.code}</span> · quote{" "}
        <span className="font-mono">{error.correlationId}</span> to your system
        administrator.
      </AlertDescription>
    </Alert>
  );
}
