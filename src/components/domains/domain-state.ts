import {
  DOMAIN_ACTIVATION_FAILURE_VALUES,
  DOMAIN_VERIFICATION_FAILURE_VALUES,
} from "@/modules/audit/contract";

/**
 * What a domain's lifecycle columns mean to the person reading them (PRD §87;
 * ticket #142, criteria 1 and 8).
 *
 * Pure, and shared by the tenant's screen and the platform's register, so one
 * domain reads the same in both places — a municipal administrator and the
 * operator they call about it are looking at the same sentence.
 *
 * The reasons are rendered from the audit vocabulary's labels
 * (`DOMAIN_VERIFICATION_FAILURE_VALUES`, `DOMAIN_ACTIVATION_FAILURE_VALUES`)
 * rather than restated: those are the `keyof` the modules derive their reason
 * types from, so a reason added there has its words here without anyone
 * remembering this file. `@/modules/audit/contract` is browser-safe by its own
 * rule (CODING_STANDARDS 6.6).
 */

/** The fields of either payload that decide what a domain's state reads as. */
export type DomainStateFields = {
  readonly domainType: "PLATFORM_SUBDOMAIN" | "CUSTOM_DOMAIN";
  readonly status:
    | "PENDING_VERIFICATION"
    | "VERIFIED"
    | "ACTIVE"
    | "VERIFICATION_ABANDONED"
    | "ACTIVATION_ABANDONED";
  readonly verificationFailureReason: string | null;
  readonly verificationGivenUpAt: string | null;
  readonly activationFailureReason: string | null;
  readonly activationFailureDetail: string | null;
  readonly isProviderRejection: boolean;
  readonly removedAt: string | null;
};

/**
 * How a state is drawn: serving, waiting on somebody, needing someone to act,
 * or finished with. Four tones rather than a colour per status, because the
 * question a reader brings is "do I have to do anything", not which of five
 * enum values this is.
 */
export type DomainStateTone = "SERVING" | "WAITING" | "ACTION_NEEDED" | "RETIRED";

export type DomainStatePresentation = {
  /** The state, in a few words — the badge. */
  readonly label: string;
  readonly tone: DomainStateTone;
  /**
   * Why, when there is a why: the verification failure, the provider's
   * rejection and its own words, or that the schedule stopped. Each entry is
   * one sentence, rendered as its own line.
   */
  readonly reasons: readonly string[];
};

function label<Values extends Record<string, string>>(
  values: Values,
  code: string | null,
): string | null {
  if (code === null) {
    return null;
  }

  // An unknown code is shown as itself rather than dropped: a reason the
  // screen cannot word is still the reason, and hiding it is how an
  // administrator ends up with a failure and nothing to act on.
  return (values as Record<string, string>)[code] ?? code;
}

function verificationReason(fields: DomainStateFields): string[] {
  const reason = label(DOMAIN_VERIFICATION_FAILURE_VALUES, fields.verificationFailureReason);

  return reason === null ? [] : [`Last check: ${reason}.`];
}

/**
 * The activation half, kept apart from the verification half on purpose: a
 * domain can carry one of each, and they ask for different things (#139's
 * argument, made again where a person reads it).
 */
function activationReason(fields: DomainStateFields): string[] {
  const reason = label(DOMAIN_ACTIVATION_FAILURE_VALUES, fields.activationFailureReason);

  if (reason === null) {
    return [];
  }

  if (!fields.isProviderRejection) {
    // The outage: nothing for the municipality to do, and saying so is the
    // difference between waiting and re-reading a record that is fine.
    return [`${reason}. Nothing is wrong with your records; it will be retried.`];
  }

  return [
    `Rejected by the hosting provider: ${reason}.`,
    ...(fields.activationFailureDetail === null
      ? []
      : [`The provider said: “${fields.activationFailureDetail}”`]),
  ];
}

function givenUp(fields: DomainStateFields, what: string): string {
  const since =
    fields.verificationGivenUpAt === null
      ? ""
      : ` on ${new Date(fields.verificationGivenUpAt).toISOString().slice(0, 10)}`;

  // Worded for every reader, including one who holds no `org:domain:verify`
  // and so is offered no control to press.
  return `Automatic checks stopped${since}: ${what}. Once it is fixed, a manual check resumes them.`;
}

export function domainStatePresentation(fields: DomainStateFields): DomainStatePresentation {
  if (fields.removedAt !== null) {
    return { label: "Removed", tone: "RETIRED", reasons: [] };
  }

  if (fields.domainType === "PLATFORM_SUBDOMAIN") {
    // Criterion 8: what it is, not an unverified custom domain. The platform
    // answers for its own root domain, so there is nothing to prove and no
    // record anyone has to create — and it never carries a lifecycle reason.
    return {
      label: "Platform subdomain",
      tone: fields.status === "ACTIVE" ? "SERVING" : "WAITING",
      reasons: ["Provided by the platform. There is nothing to verify."],
    };
  }

  switch (fields.status) {
    case "ACTIVE":
      return { label: "Serving", tone: "SERVING", reasons: [] };
    case "PENDING_VERIFICATION":
      return {
        label: "Awaiting DNS verification",
        tone: fields.verificationFailureReason === null ? "WAITING" : "ACTION_NEEDED",
        reasons: verificationReason(fields),
      };
    case "VERIFIED": {
      const reasons = activationReason(fields);

      return {
        label: fields.isProviderRejection
          ? "Verified — rejected by the hosting provider"
          : "Verified, not yet serving",
        tone: fields.isProviderRejection ? "ACTION_NEEDED" : "WAITING",
        reasons,
      };
    }
    case "VERIFICATION_ABANDONED":
      return {
        label: "Verification given up",
        tone: "ACTION_NEEDED",
        reasons: [
          givenUp(fields, "the DNS record was never found"),
          ...verificationReason(fields),
        ],
      };
    case "ACTIVATION_ABANDONED":
      return {
        label: "Activation given up",
        tone: "ACTION_NEEDED",
        reasons: [
          givenUp(fields, "the hosting provider would not serve this domain"),
          ...activationReason(fields),
        ],
      };
  }
}

/**
 * A lifecycle timestamp as both screens print it: UTC, to the minute.
 *
 * Fixed rather than `toLocaleString()`, because the tenant screen is a client
 * component that is also rendered on the server, and a server's locale and
 * timezone differing from the browser's is a hydration mismatch on every row.
 */
export function formatDomainTimestamp(at: string): string {
  return `${new Date(at).toISOString().replace("T", " ").slice(0, 16)} UTC`;
}

/**
 * Whether the schedule has given up on this domain — the one state in which a
 * check bypasses the minimum interval and returns the domain to the loop
 * (#140's second decision; #142, criterion 4).
 */
export function isGivenUp(fields: Pick<DomainStateFields, "status">): boolean {
  return fields.status === "VERIFICATION_ABANDONED" || fields.status === "ACTIVATION_ABANDONED";
}
