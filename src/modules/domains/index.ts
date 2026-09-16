/**
 * The domains module's public surface (PRD §12, §87).
 *
 * The operations are exported; the inserts they perform are not. A caller able
 * to write a `municipality_domains` row directly could give a municipality a
 * hostname with no audit row beside it, and could store one the classifier
 * would have refused — which are the two things this module exists to make
 * impossible.
 *
 * Two of everything, deliberately, and the pair is the module's shape: a
 * platform half (§21.4, #31) and a tenant half (#137), sharing the pure seams
 * and nothing else. `assignPlatformSubdomain` takes a `PlatformContext` and
 * `registerDomain` a `ScopedRequestContext`, so neither can be reached from the
 * other's routes (ADR-0002, CODING_STANDARDS 1.2).
 */
export {
  assignPlatformSubdomainInput,
  type AssignPlatformSubdomainInput,
  registerDomainInput,
  type RegisterDomainInput,
} from "./contract";
export {
  assignPlatformSubdomain,
  MUNICIPALITY_DOMAIN_ASSIGNED,
  MUNICIPALITY_DOMAIN_ENTITY_TYPE,
  type PlatformSubdomainAssignment,
} from "./assignment";
export { registerDomain, MUNICIPALITY_DOMAIN_REGISTERED } from "./registration";
export {
  verifyDomain,
  evaluateTxtAnswer,
  noProviderActivation,
  MINIMUM_VERIFICATION_INTERVAL_MS,
  MUNICIPALITY_DOMAIN_VERIFIED,
  MUNICIPALITY_DOMAIN_VERIFICATION_FAILED,
  type DomainActivator,
  type DomainVerificationDependencies,
  type VerificationFailureReason,
  type VerificationOutcome,
} from "./verification";
export { resolveTxtRecords, type TxtAnswer, type TxtLookup } from "./dns";
export {
  resolvePlatformSubdomain,
  type PlatformSubdomainVerdict,
  type SubdomainRejection,
} from "./platform-subdomain";
export {
  resolveHostnameClaim,
  type ClaimRefusal,
  type HostnameClaim,
} from "./claimability";
export {
  generateVerificationToken,
  verificationTokenMatches,
  VERIFICATION_TOKEN_PATTERN,
} from "./verification-token";
export {
  buildDnsInstructions,
  isApexHostname,
  verificationRecordName,
  DEFAULT_DNS_TARGETS,
  VERIFICATION_RECORD_PREFIX,
  type DnsRecord,
  type DnsTargets,
} from "./dns-instructions";
export { listPlatformDomains, type DomainRecord } from "./repository";
export {
  listTenantDomains,
  hasTenantPrimaryDomain,
  type TenantDomainRecord,
} from "./tenant-repository";
