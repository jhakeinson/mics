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
  updateMunicipalityInput,
  MUNICIPALITY_FIELDS,
  type MunicipalityField,
  type CreateMunicipalityInput,
  type UpdateMunicipalityInput,
} from "./contract";
export {
  archiveMunicipality,
  updateMunicipality,
  MUNICIPALITY_ARCHIVED,
  MUNICIPALITY_UPDATED,
} from "./administration";
export {
  municipalityOrganizationSlug,
  MUNICIPALITY_ID_METADATA_KEY,
  ORGANIZATION_SLUG_PREFIX,
} from "./organizations";
export {
  findInvitableMunicipality,
  findMunicipality,
  listMunicipalities,
  type InvitableMunicipality,
  type MunicipalityRecord,
} from "./repository";
export {
  createMunicipality,
  retryMunicipalityProvisioning,
  MUNICIPALITY_ACTIVATED,
  MUNICIPALITY_CREATED,
} from "./provisioning";
