/**
 * What every write to the municipality register records itself as (PRD §46),
 * in one place so provisioning, the edit and the archive cannot describe the
 * same entity two ways.
 *
 * The audit *context* a platform-scoped write uses is
 * `platformAuditContext` in `@/modules/audit`: §36's flag administration makes
 * platform-scoped writes too, and the two must agree about what `actorRole`
 * and `municipalityId` mean on such a row.
 */

/** §46's entity type, in the PRD's own vocabulary (CODING_STANDARDS 9.3). */
export const MUNICIPALITY_ENTITY_TYPE = "municipality";
