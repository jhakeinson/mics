import Link from "next/link";

import type {
  ResidentArchivalPayload,
  ResidentPayload,
} from "@/app/api/residents/payload";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

import {
  AGE_GROUP_LABELS,
  CIVIL_STATUS_LABELS,
  RESIDENT_STATUS_LABELS,
  residentFullName,
  SEX_LABELS,
} from "../labels";
import { ResidentArchivalActions } from "./archival-actions";

/**
 * One resident's record as a person reads it (PRD §39, §43; #73).
 *
 * A server component with no state and no lookup of its own: it takes the
 * payload the page was served and renders it, so what is on the page is
 * exactly what the route was willing to answer with. That is what makes the
 * mobile number's absence structural rather than cosmetic — an actor without
 * `org:resident:update` is served a payload with no such field, so this
 * component has nothing to hide and no `hidden` class anybody could remove
 * (§51, §63, CODING_STANDARDS 1.6).
 *
 * `undefined` and `null` are therefore two different renderings and not one:
 * absent means "you are not entitled to know", `null` means "this resident
 * gave no number", and collapsing them would make the system claim the second
 * when it meant the first.
 *
 * §40's age, age group and minor/senior reading come from
 * `resident.classification`, which the route derived for the day of the
 * request (ADR-0020). Nothing is computed here and there is deliberately
 * nothing to compute: the thresholds are the municipality's and live in the
 * database, so a component that worked an age out from the date of birth
 * would be §40 implemented a second time, in the one place that cannot see
 * what it depends on.
 *
 * No colour literals and no palette classes — everything resolves through the
 * design tokens, so a municipality's branding reaches this page like any other
 * (CODING_STANDARDS 6.2, §17.2).
 */

/** The em dash a Filipino form uses for "nothing was recorded here". */
const NOT_RECORDED = "—";

/**
 * §47's archival, above everything else on the page (#97).
 *
 * First, and as an alert rather than a card among the cards, because it
 * changes how every fact below it should be read: these are the details of a
 * resident who is no longer in the register, and a reader who scrolled past a
 * row saying so would be reading them as current. The status badge in the
 * header says the same thing in one word; this says who, when and why, which
 * is what makes an archive explicable months later and is the whole value of a
 * soft delete over a delete.
 *
 * `destructive` for the same reason the archive button is: it is the state a
 * reader must not miss, and the variant resolves through the design tokens so
 * a municipality's palette re-themes it (CODING_STANDARDS 6.2, 6.3).
 *
 * The archiver is the Clerk user id the payload carries, in the monospace §56's
 * roster prints it in: the mirror holds no name (§16.2), so this is the
 * identifier an administrator can find the person by. `null` when their
 * membership has since gone away, which is said out loud rather than left as a
 * blank — an empty "Archived by" reads as a page that failed to render.
 *
 * The instant is rendered by the browser's own locale through
 * `toLocaleString`, as `/reports` renders an audit entry's.
 */
function ArchivedNotice({ archived }: { archived: ResidentArchivalPayload }) {
  return (
    <Alert variant="destructive">
      <AlertTitle>This record is archived</AlertTitle>
      <AlertDescription className="flex flex-col gap-1">
        <span>
          Archived on {new Date(archived.at).toLocaleString()} by{" "}
          {archived.by === null ? (
            "somebody who is no longer a member of this municipality"
          ) : (
            <code className="font-mono">{archived.by}</code>
          )}
          .
        </span>
        <span>
          Reason: {archived.reason ?? NOT_RECORDED}
        </span>
      </AlertDescription>
    </Alert>
  );
}

/**
 * §40's ages, in words rather than as a bare number.
 *
 * The unit is on the value because the row beside it is a date: "36" next to
 * "15 January 1990" reads for a moment like part of the date. A negative age
 * cannot arise from a record `registerResidentInput` accepted, so there is no
 * case for one here — if one ever appeared it would render as what it is,
 * which is the legible symptom the pure module documents.
 */
function ageInYears(age: number): string {
  return age === 1 ? "1 year" : `${age} years`;
}

/**
 * §40's minor and senior citizen statuses, which are booleans and are
 * rendered as the words a clerk would say.
 *
 * Explicit rows rather than a badge that is only present when true: "no badge"
 * is indistinguishable from "the page did not answer", and a staff member
 * confirming whether a resident is entitled to a senior citizen's discount
 * needs the negative stated (§40, story 7).
 */
function yesOrNo(value: boolean): string {
  return value ? "Yes" : "No";
}

function DetailRow({ label, value }: { label: string; value: string | null }) {
  return (
    <div className="flex flex-col gap-1 border-b border-border py-3 last:border-b-0 sm:flex-row sm:gap-4">
      <dt className="w-56 shrink-0 text-sm text-muted-foreground">{label}</dt>
      <dd className="text-sm text-foreground">{value ?? NOT_RECORDED}</dd>
    </div>
  );
}

function DetailCard({
  title,
  rows,
  footnote,
}: {
  title: string;
  rows: readonly { label: string; value: string | null }[];
  /** A caption below the list, for a card whose values are not all facts
   * somebody entered. Absent on the cards where every row is. */
  footnote?: string;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
      </CardHeader>
      <CardContent>
        <dl>
          {rows.map((row) => (
            <DetailRow key={row.label} label={row.label} value={row.value} />
          ))}
        </dl>
        {footnote === undefined ? null : (
          <p className="pt-4 text-xs text-muted-foreground">{footnote}</p>
        )}
      </CardContent>
    </Card>
  );
}

export function ResidentDetail({
  resident,
  /**
   * Whether to offer #74's edit surface — the page's answer to §21.3's
   * `org:resident:update`, passed in rather than read here.
   *
   * A prop and not a permission check, for the reason this component has no
   * lookups at all: the decision belongs to `../access.ts`, which takes it
   * from the route's own authorizer, and a copy here would be the copy that
   * drifts and offers a link to a form every save is refused on
   * (CODING_STANDARDS 1.3, 1.6). Absent rather than disabled when false: a
   * greyed-out button says a capability is being withheld, and for a
   * municipal employee consolidating across barangays there is nothing being
   * withheld — editing is not their job (§78).
   */
  mayEdit,
  /**
   * Whether to offer §47's two actions — the page's answers to
   * `org:resident:archive` and `org:resident:restore`, passed in for `mayEdit`'s
   * reason and kept apart for §21.3's (#97).
   *
   * Which of the two is *shown* is not either of these: it is the record's own
   * state, which `ResidentArchivalActions` reads off the payload. These decide
   * only whether the caller is offered the action at all.
   */
  mayArchive,
  mayRestore,
}: {
  resident: ResidentPayload;
  mayEdit: boolean;
  mayArchive: boolean;
  mayRestore: boolean;
}) {
  /*
    §47's archived record has no edit surface, whatever the caller holds
    (#97). Not a second permission check and not a relaxation of the first:
    the route refuses the patch with a `CONFLICT` saying the record must be
    restored first, and a link to a form every save is refused on is exactly
    what `mayEdit` exists to avoid offering. The restore beside it is the way
    out, which is why the two live on the same page.
  */
  const editable = mayEdit && resident.archived === null;

  return (
    <>
      {resident.archived === null ? null : (
        <ArchivedNotice archived={resident.archived} />
      )}

      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-3xl font-semibold tracking-tight">
            {residentFullName(resident)}
          </h1>
          <Badge variant="secondary">{RESIDENT_STATUS_LABELS[resident.status]}</Badge>
          {editable ? (
            <Link
              href={`/residents/${resident.id}/edit`}
              className={`${buttonVariants({ variant: "outline", size: "sm" })} ml-auto`}
            >
              Edit resident
            </Link>
          ) : null}
        </div>
        <p className="text-muted-foreground">
          {/*
            §43's readable identifier, which is the point of the page for
            anybody holding a piece of paper: it is allocated by the system,
            unique in this municipality, and never changes (ADR-0003).
          */}
          Resident code{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
            {resident.residentCode}
          </code>{" "}
          · Barangay {resident.barangayName}
        </p>
      </header>

      <DetailCard
        title="Identity"
        /*
          The day the four derived rows above were read against, said out
          loud. §40's whole claim is "correct on the day it is read", and a
          page that showed an age without the day it was an age on would be
          asking to be believed rather than checked — including by a person
          looking at a printout a week old.
        */
        footnote={`Age and classification derived on ${resident.classification.asOf}.`}
        rows={[
          { label: "First name", value: resident.firstName },
          { label: "Middle name", value: resident.middleName },
          { label: "Last name", value: resident.lastName },
          { label: "Suffix", value: resident.suffix },
          { label: "Date of birth", value: resident.dateOfBirth },
          // §40's four derived facts, immediately below the column they
          // come from. None was typed by anybody and none is stored.
          {
            label: "Age",
            value: ageInYears(resident.classification.age),
          },
          {
            label: "Age group",
            value: AGE_GROUP_LABELS[resident.classification.ageGroup],
          },
          { label: "Minor", value: yesOrNo(resident.classification.isMinor) },
          {
            label: "Senior citizen",
            value: yesOrNo(resident.classification.isSenior),
          },
          { label: "Sex", value: SEX_LABELS[resident.sex] },
          {
            label: "Civil status",
            value: CIVIL_STATUS_LABELS[resident.civilStatus],
          },
          { label: "Citizenship", value: resident.citizenship },
        ]}
      />

      <DetailCard
        title="Address"
        rows={[
          // The barangay is a row of its own as well as being in the header:
          // it is the unit the record is filed in, and the confirmation §7's
          // story 2 asks for given that nothing let the clerk choose it.
          { label: "Barangay", value: resident.barangayName },
          { label: "Purok / Sitio", value: resident.purokSitio },
          { label: "House number", value: resident.houseNumber },
          { label: "Street", value: resident.street },
          {
            label: "Additional address information",
            value: resident.additionalAddress,
          },
        ]}
      />

      <DetailCard
        title="Contact"
        rows={[
          ...("mobileNumber" in resident
            ? [{ label: "Mobile number", value: resident.mobileNumber ?? null }]
            : []),
          { label: "Email", value: resident.email },
        ]}
      />

      {/*
        Last on the page, below the record it acts on, because it is the one
        thing here that changes something: a person reads the record and then
        decides. It renders nothing at all for a caller holding neither
        permission — a barangay employee, §78's municipal employee — so the
        page simply ends at the contact card for them (§21.3, §63).
      */}
      <ResidentArchivalActions
        resident={resident}
        mayArchive={mayArchive}
        mayRestore={mayRestore}
      />
    </>
  );
}
