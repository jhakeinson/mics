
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
