import { z } from "zod";

import { brandColourRefusal, type BrandPalette } from "./token-declarations";

/**
 * What an administrator may change about their municipality's appearance
 * (PRD §17.2, §19), as one zod contract shared by the route handler and the
 * editor (#40).
 *
 * Shared rather than restated: CODING_STANDARDS 2.4 wants validation at the
 * boundary and typed values inward, and a second copy in the browser would be
 * the copy that drifts — which for a colour means a value the form accepted
 * and the server refused, or worse, the reverse. The browser's parse is a
 * courtesy; the route parses the same schema again, because the server
 * enforces independently of the UI (CODING_STANDARDS 1.6, §63).
 *
 * `municipalityId` is deliberately absent, and so is every other way of naming
 * a tenant: the tenant is the hostname's, and an id in a body is untrusted
 * input (§14, CODING_STANDARDS 1.1). Zod strips what the schema does not name,
 * so a caller that sends one has sent nothing.
 *
 * `logoUrl` and `faviconUrl` are absent too, and that is also a decision.
 * §17's assets are uploaded and their URL is what the upload returns (#41);
 * accepting a free-text URL here would let an administrator point the header
 * at anything on the internet, which is the one thing that surface must not
 * do.
 *
 * This module is pure and client-safe — it reaches no database and no request
 * — so `"use client"` code may import it directly (CODING_STANDARDS 6.6).
 */

/** The stored colours, in the order §19 lists them and a form shows them. */
export const BRANDING_COLOUR_FIELDS = [
  "primaryColor",
  "secondaryColor",
  "accentColor",
] as const satisfies readonly (keyof BrandPalette)[];

export type BrandingColourField = (typeof BRANDING_COLOUR_FIELDS)[number];

/**
 * A colour field, refused with the same message the emitter would refuse it
 * with, reported against the field it belongs to.
 *
 * The message comes from `brandColourRefusal` rather than being written here,
 * because story 7 asks for an explanation and the explanation has to be the
 * same one whether the palette was refused on the way in or on the way to a
 * stylesheet. The issue keeps the field's path, which is what makes it a
 * field-level message: the editor shows it against that input, and the
 * server's log records the path (`invalidPaths` in `src/lib/errors/map.ts`)
 * without recording the value.
 *
 * Nullable, because clearing a colour is a real edit: a branding row with no
 * colours renders the platform theme (§64.1), which is what an administrator
 * who wants to start again is asking for. An emptied input clears it too, for
 * the same reason `textField` below reads `""` as `null` — a form has no other
 * way to spell "I have removed this", and answering that with "enter a hex
 * value" would leave a colour unclearable through the editor (#40).
 */
function colourField(field: BrandingColourField) {
  return z
    .string()
    .trim()
    .nullable()
    .transform((value) => (value === null || value === "" ? null : value))
    .superRefine((value, ctx) => {
      if (value === null) {
        return;
      }

      const refusal = brandColourRefusal(field, value);

      if (refusal !== null) {
        ctx.addIssue({ code: "custom", message: refusal.message });
      }
    });
}

/**
 * A free-text branding field, with an empty string read as "clear it".
 *
 * A form submits an emptied input as `""`, and the column's absent value is
 * `null` — the value §64.1 reads as "use the platform's" (§19). Normalising
 * here rather than in the handler keeps the two spellings from both reaching
 * the row, where they would produce audit rows saying a field changed from
 * empty to empty.
 */
function textField(maximumLength: number) {
  return z
    .string()
    .trim()
    .max(maximumLength)
    .nullable()
    .transform((value) => (value === null || value === "" ? null : value));
}

/** Long enough for "Municipality of San Roque Information System" and no longer. */
const APP_NAME_LENGTH = 120;
/** A banner line, not a page: §17's header text sits beside the seal. */
const HEADER_TEXT_LENGTH = 200;
/** A footer carries the notices §17 asks for, so it has more room than a header. */
const FOOTER_TEXT_LENGTH = 500;

/**
 * Changing a municipality's branding, as a patch rather than a replacement.
 *
 * Partial because §46 records a diff and not a snapshot: a caller that sends
 * only what it changed says so at the boundary, and a key it did not send is
 * *not supplied* rather than a change to nothing — the reading `buildAuditDiff`
 * and Drizzle's `update()` already share, so the same object goes to both.
 *
 * A patch naming no field at all is refused rather than answered with an
 * unchanged row: there is no mutation to audit. A patch that names fields and
 * happens to change none of them is a different thing and is accepted — the
 * administrator did save the form, and `writeAuditLog` records that an actor
 * invoked the mutation even when the diff is empty (§46).
 */
export const updateBrandingInput = z
  .object({
    appName: textField(APP_NAME_LENGTH),
    headerText: textField(HEADER_TEXT_LENGTH),
    footerText: textField(FOOTER_TEXT_LENGTH),
    primaryColor: colourField("primaryColor"),
    secondaryColor: colourField("secondaryColor"),
    accentColor: colourField("accentColor"),
  })
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, {
    message: "Change at least one branding detail.",
  });

export type UpdateBrandingInput = z.infer<typeof updateBrandingInput>;
