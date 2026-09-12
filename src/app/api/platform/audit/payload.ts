import type { AuditEntry } from "@/modules/audit";
// The narrow file rather than the barrel, which carries the repository and the
// database: this module's whole job is to be a pure mapper.
import { renderAuditChanges } from "@/modules/audit/contract";

import type { AuditEntryPayload } from "../../audit-logs/payload";
import { platformAuditSubjectPayload } from "./subject";

/**
 * One platform-scoped audit event on the wire (§46, §21.4; #108).
 *
 * **The same `AuditEntryPayload` the tenant trail answers in**, imported rather
 * than restated. That is the fifth acceptance criterion in one line: a platform
 * entry and a tenant entry are one shape, so `@/components/audit` renders both
 * and there is no second renderer to say something different about the same
 * kind of row. The two mappers differ only in the two things that genuinely
 * differ — who the reader is, and where a subject's name comes from.
 *
 * **There is no reader argument, unlike the tenant mapper's.** What that one
 * carries — §21.3's grants and §33's capabilities — is what its links turn on,
 * and a platform link turns on neither: `./subject.ts` argues why at length. So
 * the only fact about the request this function would have had to be told is the
 * one below, and it is a constant.
 *
 * **The audience holds nothing, and that is §21.4 rather than an omission.**
 * `renderAuditChanges` withholds a field whose presentation names an
 * `OrganizationPermission` the reader does not hold (§73, #104), and a platform
 * request carries no organization permissions at all: `PlatformContext` has no
 * `permissions` field, because a permission carried in an organization token
 * can never authorize a platform-scoped operation and the reverse is just as
 * true — §21.1's grant is Clerk *user* metadata and confers nothing inside any
 * municipality. So the honest predicate is the constant `false`, and it is
 * spelled as one rather than hidden behind a default.
 *
 * It withholds nothing in practice today, and that is worth knowing rather than
 * relying on: the map's one restricted field is `user_invitation.emailAddress`,
 * and every `user_invitation` write carries the municipality somebody was
 * invited into — including §56.1's platform-issued one — so no such entry is on
 * this trail. If a platform-scoped writer ever restricts a field, this reader is
 * told there is something not to see rather than shown it, which is the safe
 * direction for a surface whose reader holds no organization grant to check.
 */
export function platformAuditEntryPayload(
  entry: AuditEntry,
  /**
   * The subject's name as `resolvePlatformAuditSubjects` resolved it for the
   * whole page, or null. Passed in rather than looked up, because the lookup is
   * one query per entity type over the page and this function is per entry.
   */
  subjectName: string | null,
): AuditEntryPayload {
  const { previousValues, newValues, changedFields, createdAt, ...rest } = entry;

  return {
    ...rest,
    createdAt: createdAt.toISOString(),
    subject: platformAuditSubjectPayload(entry, subjectName),
    changes: renderAuditChanges(
      { entityType: entry.entityType, action: entry.action, previousValues, newValues, changedFields },
      { holds: () => false },
    ),
  };
}
