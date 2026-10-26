import type { LogFields } from "@/lib/logging/logger";

const IDS = new Set([
  "id", "municipalityId", "barangayId", "domainId", "residentId", "userId",
  "mergedIntoId", "duplicateCandidateId", "survivorId", "auditLogId", "chosen",
  "clerkOrgId", "clerkInvitationId", "platformActor",
]);
const CATEGORIES = new Set([
  "refusalReason", "failureReason", "status", "barangayStatus", "role", "actorRole",
  "missingPermission", "featureFlag", "requestedKey", "key", "environment",
  "field", "refusedField", "constraint", "assetKind", "requested", "psgcCode",
]);
const BOOLEANS = new Set(["roleHeld", "barangayHeld"]);
const ID_SHAPE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?:user|org|orginv)_[a-zA-Z0-9_]+)$/;
const CATEGORY_SHAPE = /^[a-zA-Z0-9_:.-]+$/;

/**
 * AppError metadata is authored by application code, but can contain a value
 * copied from a request or driver. Only bounded operational dimensions belong
 * in a log; resident data and arbitrary nested payloads do not (§73, #13).
 */
export function safeLogFields(fields: LogFields | undefined): LogFields {
  if (fields === undefined) return {};
  const safe: LogFields = {};
  for (const [key, value] of Object.entries(fields).slice(0, 32)) {
    if (BOOLEANS.has(key) && typeof value === "boolean") safe[key] = value;
    if (IDS.has(key)) {
      if (value === null || (typeof value === "number" && Number.isFinite(value))) safe[key] = value;
      if (typeof value === "string" && value.length <= 128 && ID_SHAPE.test(value)) safe[key] = value;
    }
    if (CATEGORIES.has(key) && typeof value === "string" && value.length <= 128 && CATEGORY_SHAPE.test(value)) {
      safe[key] = value;
    }
  }
  return safe;
}
