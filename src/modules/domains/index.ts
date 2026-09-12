/**
 * The domains module's public surface (PRD §12).
 *
 * The assignment is exported; the insert it performs is not. A caller able to
 * write a `municipality_domains` row directly could give a municipality a
 * hostname with no audit row beside it, and could store one the classifier
 * would have refused — which are the two things this module exists to make
 * impossible.
 */
export {
  assignPlatformSubdomainInput,
  type AssignPlatformSubdomainInput,
} from "./contract";
export {
  assignPlatformSubdomain,
  MUNICIPALITY_DOMAIN_ASSIGNED,
  MUNICIPALITY_DOMAIN_ENTITY_TYPE,
  type PlatformSubdomainAssignment,
} from "./assignment";
export {
  resolvePlatformSubdomain,
  type PlatformSubdomainVerdict,
  type SubdomainRejection,
} from "./platform-subdomain";
export { listPlatformDomains, type DomainRecord } from "./repository";
