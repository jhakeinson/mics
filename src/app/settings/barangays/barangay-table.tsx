"use client";

import type { BarangayPayload } from "@/app/api/barangays/payload";
import { Badge } from "@/components/ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

import { BarangayActivationDialog } from "./activation-dialog";
import { EditBarangayDialog } from "./edit-dialog";

/**
 * The municipality's roster (PRD §55).
 *
 * A deactivated barangay is listed rather than hidden, labelled as not
 * accepting records, and carries the reactivation beside it — which is the whole
 * reason the state exists rather than a delete: a merged unit has to be
 * something an administrator can see, correct and reinstate, and its records
 * stay attributed to it either way (§47, CODING_STANDARDS 4.5).
 *
 * Both actions are absent for a caller without `org:barangay:update`, which is
 * the UX half of §63: the routes refuse them independently, and a row of buttons
 * that always fail is not a useful thing to render (CODING_STANDARDS 1.6).
 */

/** Derived from the payload rather than the schema: a client component must
 * not pull the Drizzle table definitions into the browser bundle (6.6). */
type BarangayState = BarangayPayload["status"];

/**
 * `secondary` for `INACTIVE`, as `ARCHIVED` is on the municipality register:
 * a deactivated unit is a settled state and not something needing attention.
 * The colours resolve through the design tokens, so the municipality's palette
 * re-themes them (CODING_STANDARDS 6.2).
 */
const STATUS_VARIANT: Record<BarangayState, "default" | "secondary"> = {
  ACTIVE: "default",
  INACTIVE: "secondary",
};

const STATUS_LABEL: Record<BarangayState, string> = {
  ACTIVE: "Accepting records",
  INACTIVE: "Not accepting records",
};

/** A nullable detail an administrator has not filled in yet, said rather than left blank. */
function Detail({ value }: { value: string | null }) {
  if (value === null) {
    return <span className="text-muted-foreground">Not recorded</span>;
  }

  return <>{value}</>;
}

export function BarangayTable({
  barangays,
  mayUpdate,
  onChanged,
}: {
  barangays: BarangayPayload[];
  mayUpdate: boolean;
  /** A row an edit or an activation change answered with, to replace in place. */
  onChanged: (barangay: BarangayPayload) => void;
}) {
  if (barangays.length === 0) {
    return (
      <p className="text-muted-foreground">
        This municipality has no barangays yet. Records can only be attributed
        to a barangay, so add the ones it is made up of.
      </p>
    );
  }

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Barangay</TableHead>
          <TableHead>PSGC code</TableHead>
          <TableHead>Address</TableHead>
          <TableHead>Contact</TableHead>
          <TableHead>Status</TableHead>
          {mayUpdate ? (
            <TableHead className="text-right">Actions</TableHead>
          ) : null}
        </TableRow>
      </TableHeader>
      <TableBody>
        {barangays.map((barangay) => (
          <TableRow key={barangay.id}>
            <TableCell className="font-medium">{barangay.name}</TableCell>
            <TableCell>
              <Detail value={barangay.psgcCode} />
            </TableCell>
            <TableCell>
              <Detail value={barangay.address} />
            </TableCell>
            <TableCell>
              <Detail value={barangay.contactInformation} />
            </TableCell>
            <TableCell>
              <Badge variant={STATUS_VARIANT[barangay.status]}>
                {STATUS_LABEL[barangay.status]}
              </Badge>
            </TableCell>
            {mayUpdate ? (
              <TableCell>
                <div className="flex justify-end gap-2">
                  <EditBarangayDialog
                    barangay={barangay}
                    onEdited={onChanged}
                  />
                  <BarangayActivationDialog
                    barangay={barangay}
                    onChanged={onChanged}
                  />
                </div>
              </TableCell>
            ) : null}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
