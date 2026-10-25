"use client";

import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { DnsRecord } from "@/modules/domains/dns-instructions";

/** Copies one value, and says whether it worked. */
async function copy(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(`${what} copied.`);
  } catch {
    // A browser that refuses the clipboard (an insecure origin, a denied
    // permission) still has the value on screen, selectable.
    toast.error("Could not copy. Select the value and copy it by hand.");
  }
}

/**
 * The records an IT team has to create, each value copyable (ticket 142,
 * criterion 2).
 *
 * Rendered exactly as `buildDnsInstructions` and ticket 139's provider demand built
 * them — the apex/subdomain difference, the zone-relative names and the
 * provider's further records are all decided on the server and only displayed
 * here, so what is copied is what the check looks for. The type import reaches
 * a pure leaf that imports nothing (`dns-instructions.ts`), so it costs the
 * browser bundle nothing.
 */
export function DnsRecordTable({
  records,
  caption,
}: {
  records: readonly DnsRecord[];
  caption: string;
}) {
  return (
    <Table>
      <caption className="mb-2 text-left text-sm text-muted-foreground">{caption}</caption>
      <TableHeader>
        <TableRow>
          <TableHead>Type</TableHead>
          <TableHead>Name</TableHead>
          <TableHead>Value</TableHead>
          <TableHead className="sr-only">Copy</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {records.map((record) => (
          <TableRow key={`${record.type} ${record.name} ${record.value}`}>
            <TableCell className="font-mono">{record.type}</TableCell>
            <TableCell className="font-mono">
              <div className="flex items-center gap-2">
                <span>{record.name}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={`Copy name ${record.name}`}
                  onClick={() => copy(record.name, "Name")}
                >
                  Copy
                </Button>
              </div>
            </TableCell>
            <TableCell className="font-mono break-all whitespace-normal">
              <span>{record.value}</span>
              <p className="mt-1 font-sans text-xs text-muted-foreground">{record.purpose}</p>
            </TableCell>
            <TableCell>
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-label={`Copy ${record.type} value for ${record.name}`}
                onClick={() => copy(record.value, "Value")}
              >
                Copy value
              </Button>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
