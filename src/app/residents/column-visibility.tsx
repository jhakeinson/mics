"use client";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

import {
  HIDEABLE_RESIDENT_COLUMNS,
  RESIDENT_COLUMN_LABELS,
  type ResidentColumn,
} from "./columns";
import type { VisibleColumns } from "./use-visible-columns";

/**
 * §50's "column visibility", as the control that offers it (#79).
 *
 * A menu of checkboxes above the table, which is the shape shadcn/ui's own
 * data-table recipe uses and the one a reader recognises. Presentation only:
 * the state and its persistence are `./use-visible-columns.ts`'s, and this
 * component holds none — so there is exactly one place a column choice lives,
 * and it is a place with no access to the address (see that file for why the
 * separation is the acceptance criterion rather than tidiness).
 *
 * **Not a link and not a form.** Every other control on this screen changes
 * the address, because every other control changes which rows the server
 * answers with (§50.1, CODING_STANDARDS 6.5). This one changes neither: it is
 * a `button` and an `onCheckedChange`, and there is deliberately no navigation
 * anywhere in it. That difference in mechanism *is* the requirement — a column
 * choice that went through the router would be a column choice in a shared
 * link.
 *
 * The name is absent from the list, because it is not hideable
 * (`PINNED_RESIDENT_COLUMN`): a row identified by nothing is a row nobody can
 * act on.
 *
 * No colour literals — the menu resolves through the design tokens like every
 * other surface, so a municipality's palette reaches it (CODING_STANDARDS 6.2,
 * §17.2).
 */
export function ColumnVisibilityMenu({ columns }: { columns: VisibleColumns }) {
  const hiddenCount = HIDEABLE_RESIDENT_COLUMNS.filter(
    (column) => !columns.shows(column),
  ).length;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {/*
          The count is on the trigger because the menu is closed most of the
          time: a reader who comes back to a narrower table than they remember
          — or follows a colleague's link and finds a column missing that the
          sender could see — needs the screen to say that the table is their
          own choice rather than the data being incomplete.
        */}
        <Button variant="outline" size="sm">
          Columns
          {hiddenCount > 0 ? ` (${hiddenCount} hidden)` : null}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>Columns to show</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {HIDEABLE_RESIDENT_COLUMNS.map((column: ResidentColumn) => (
          <DropdownMenuCheckboxItem
            key={column}
            checked={columns.shows(column)}
            /*
              `onSelect` prevented, so ticking one column does not close the
              menu: hiding three of seven is one decision made in three
              clicks, and a menu that shut after each would be reopened twice.
            */
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={() => columns.toggle(column)}
          >
            {RESIDENT_COLUMN_LABELS[column]}
          </DropdownMenuCheckboxItem>
        ))}
        {columns.anyHidden ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => columns.showAll()}>
              Show all columns
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
