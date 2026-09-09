import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import type { ApiErrorPayload } from "@/lib/errors/contract";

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
