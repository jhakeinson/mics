/**
 * The municipalities module's public surface (PRD §57).
 *
 * Provisioning is exported as the two operations ADR-0005 defines — create and
 * retry — and not as its three steps: a caller that could mark a row `ACTIVE`
 * without having created its organization would be able to produce exactly the
 * unusable tenant the intermediate state exists to prevent.
 */
export {
  createMunicipalityInput,
  CREATE_MUNICIPALITY_FIELDS,
  type CreateMunicipalityField,
  type CreateMunicipalityInput,
} from "./contract";
export {
  municipalityOrganizationSlug,
  MUNICIPALITY_ID_METADATA_KEY,
  ORGANIZATION_SLUG_PREFIX,
} from "./organizations";
export { findMunicipality, listMunicipalities, type MunicipalityRecord } from "./repository";
export {
  createMunicipality,
  retryMunicipalityProvisioning,
  MUNICIPALITY_ACTIVATED,
  MUNICIPALITY_CREATED,
} from "./provisioning";
