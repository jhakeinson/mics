import type { ReactNode } from "react";

import type { DuplicateCandidatePayload } from "@/app/api/duplicates/payload";
import { residentFullName } from "@/app/residents/labels";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type { DuplicateCandidateResident } from "@/modules/duplicates/contract";
import { RESIDENT_CALENDAR_TIME_ZONE } from "@/modules/residents/calendar";

import { DUPLICATE_SIGNAL_LABELS } from "./labels";

/**
 * One pending candidate, as the thing somebody sits down and decides
 * (PRD §42, §43, §44; #95).
 *
 * **The two records side by side and the reasons underneath**, which is the
 * shape §44 asks for and the shape the judgement actually needs: "is this the
 * same person" is answered by reading two sets of details against each other,
 * and it is answered *faster* when the system says which fields it thought
 * matched. A table of candidates with the score in a column would list the work
 * without making any of it doable.
 *
 * The score is printed **against the threshold it was measured on**, because
 * one without the other is not a reading — the weights and the cutoff are the
 * municipality's to tune (#98), so a stored score means nothing beside
 * whatever the cutoff happens to be today. Both come from the candidate row.
 *
 * Neither record links to the resident's own page. It would be the natural
 * thing to add and it is deliberately not here: this queue reaches across
 * barangays for a municipality-wide reader, and §21.3's `org:duplicate:read` is
 * not `org:resident:read` — a link offered from here would be one the registry
 * refuses for exactly the reader the queue exists for. What they need to judge
 * the pair is on the card (§73, `DuplicateCandidateResident`).
 *
 * A server component: it renders what the route answered and holds no state.
 * The only client code on either screen is in the `actions` slot — §44's
 * decision control, or §53's merge — and it is absent entirely for a caller
 * who may not take that act.
 */
export function DuplicateCandidateCard({
  candidate,
  actions,
}: {
  candidate: DuplicateCandidatePayload;
  /**
   * What this screen offers to do about the pair, or nothing.
   *
   * A slot rather than a pair of permission flags, because two screens show
   * the same card and offer different acts on it (#96): §44's queue offers the
   * two judgements, and the outstanding merges offer §53's consolidation. The
   * card's own subject is the pair and the reasons it was raised, which is the
   * same on both.
   *
   * **Whether anything is offered at all is still the caller's**, decided in
   * `./access.ts` from the routes' own authorizers, so this cannot draw a
   * control the route would refuse (CODING_STANDARDS 1.3). Absent rather than
   * disabled, for `DuplicateDecisionActions`' reason: a greyed-out button says
   * a capability is being withheld, and for §78's municipal employee reading
   * this queue nothing is.
   */
  actions?: ReactNode;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-start justify-between gap-4">
        <CardTitle className="text-base">
          {/*
            The pair named by the two people rather than by the candidate's id,
            which is the row's identity and nobody's question. `residentFullName`
            is the registry's own spelling, imported rather than repeated, so one
            person is not written two ways on two screens (§39).
          */}
          {residentFullName(candidate.residentA)} &{" "}
          {residentFullName(candidate.residentB)}
        </CardTitle>
        <div className="flex items-center gap-2">
          <Badge variant="secondary">
            Score {candidate.score} of a threshold of {candidate.threshold}
          </Badge>
          {/*
            When the pair was raised, not when the row was written: a reviewer
            working a backlog is judging how long a piece of work has waited.
            The day alone, because the hour is not a fact anybody acts on here.

            Read on the registry's own calendar rather than on the server's,
            through the constant the rest of the registry reads dates with:
            between midnight and 08:00 in Manila the UTC day is still
            yesterday's, and a pair raised this morning would read as raised the
            day before for a working morning (§78, `RESIDENT_CALENDAR_TIME_ZONE`).
          */}
          <span className="text-xs text-muted-foreground">
            Raised{" "}
            {new Date(candidate.detectedAt).toLocaleDateString("en-PH", {
              year: "numeric",
              month: "short",
              day: "numeric",
              timeZone: RESIDENT_CALENDAR_TIME_ZONE,
            })}
          </span>
        </div>
      </CardHeader>

      <CardContent className="flex flex-col gap-6">
        <div className="grid gap-6 sm:grid-cols-2">
          <CandidateRecord resident={candidate.residentA} />
          <CandidateRecord resident={candidate.residentB} />
        </div>

        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">Why these matched</h3>
          {candidate.signals.length === 0 ? (
            /*
              A candidate whose stored explanation this build cannot read — a
              signal a later phase retired, say. The score and the threshold are
              their own columns and still say what the pair scored, so the
              honest thing is to say the reasons are unavailable rather than to
              print an empty list that reads as "nothing matched"
              (`duplicateSignalMatches`).
            */
            <p className="text-sm text-muted-foreground">
              The reasons recorded for this match cannot be read.
            </p>
          ) : (
            <ul className="flex flex-col gap-1">
              {candidate.signals.map((signal) => (
                <li
                  key={signal.signal}
                  className="flex items-center justify-between gap-4 text-sm"
                >
                  <span>{DUPLICATE_SIGNAL_LABELS[signal.signal]}</span>
                  {/*
                    What the signal was worth, beside what it was. The score is
                    a sum of these, so a reviewer who disagrees with the verdict
                    can see which reason carried it (§42).
                  */}
                  <span className="text-muted-foreground tabular-nums">
                    +{signal.contribution}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </CardContent>

      {actions === undefined ? null : <CardFooter>{actions}</CardFooter>}
    </Card>
  );
}

/**
 * One of the two records, in §43's fields.
 *
 * The barangay is printed for both, and on this screen it is the fact that
 * makes the queue make sense: a cross-barangay pair is the duplicate nobody
 * inside either unit could see, and naming the two units is what tells the
 * reader which case they are looking at (§7's story 18).
 */
function CandidateRecord({
  resident,
}: {
  resident: DuplicateCandidateResident;
}) {
  return (
    <div className="flex flex-col gap-1">
      <p className="font-medium">{residentFullName(resident)}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm text-muted-foreground">
        <dt>Resident code</dt>
        <dd className="tabular-nums">{resident.residentCode}</dd>
        <dt>Date of birth</dt>
        <dd className="tabular-nums">{resident.dateOfBirth}</dd>
        <dt>Barangay</dt>
        <dd>{resident.barangayName}</dd>
      </dl>
    </div>
  );
}
