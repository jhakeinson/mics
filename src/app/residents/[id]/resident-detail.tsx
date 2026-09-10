import type { ResidentPayload } from "@/app/api/residents/payload";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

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
 * No colour literals and no palette classes — everything resolves through the
 * design tokens, so a municipality's branding reaches this page like any other
 * (CODING_STANDARDS 6.2, §17.2).
 */

const SEX_LABELS: Record<ResidentPayload["sex"], string> = {
  MALE: "Male",
  FEMALE: "Female",
};

const CIVIL_STATUS_LABELS: Record<ResidentPayload["civilStatus"], string> = {
  SINGLE: "Single",
  MARRIED: "Married",
  WIDOWED: "Widowed",
  SEPARATED: "Separated",
  ANNULLED: "Annulled",
  DIVORCED: "Divorced",
};

const STATUS_LABELS: Record<ResidentPayload["status"], string> = {
  ACTIVE: "Active",
  ARCHIVED: "Archived",
  MERGED: "Merged",
};

/** The em dash a Filipino form uses for "nothing was recorded here". */
const NOT_RECORDED = "—";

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
}: {
  title: string;
  rows: readonly { label: string; value: string | null }[];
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
      </CardContent>
    </Card>
  );
}

/**
 * The resident's full name as it was entered, in the order a Philippine form
 * prints it — not the normalized one, which is sorted tokens and is machinery
 * (ADR-0007).
 */
function fullName(resident: ResidentPayload): string {
  return [
    resident.firstName,
    resident.middleName,
    resident.lastName,
    resident.suffix,
  ]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ");
}

export function ResidentDetail({ resident }: { resident: ResidentPayload }) {
  return (
    <>
      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-3xl font-semibold tracking-tight">
            {fullName(resident)}
          </h1>
          <Badge variant="secondary">{STATUS_LABELS[resident.status]}</Badge>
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
        rows={[
          { label: "First name", value: resident.firstName },
          { label: "Middle name", value: resident.middleName },
          { label: "Last name", value: resident.lastName },
          { label: "Suffix", value: resident.suffix },
          { label: "Date of birth", value: resident.dateOfBirth },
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
    </>
  );
}
