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
  DomainActivationThrew,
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
  activateVerifiedDomain,
  providerActivation,
  MINIMUM_ACTIVATION_INTERVAL_MS,
  MUNICIPALITY_DOMAIN_ACTIVATED,
  MUNICIPALITY_DOMAIN_ACTIVATION_FAILED,
  type DomainActivationDependencies,
} from "./activation";
export {
  selectDomainRegistrar,
  selectDomainReleaser,
  noOpDomainRegistrar,
  noOpDomainReleaser,
  isProviderRejection,
  PROVIDER_REJECTION_REASONS,
  type ActivationFailureReason,
  type DomainRegistrar,
  type ProviderConfiguration,
  type ProviderLogger,
  type ProviderRegistration,
  type DomainReleaser,
  type ProviderRelease,
} from "./provider";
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
  relativeToZoneOf,
  zoneRelativeName,
  verificationRecordName,
  DEFAULT_DNS_TARGETS,
  VERIFICATION_RECORD_PREFIX,
  type DnsRecord,
  type DnsTargets,
} from "./dns-instructions";
export {
  listPlatformDomains,
  listDomainRegister,
  type DomainRecord,
  type DomainRegisterRecord,
} from "./repository";
export {
  listTenantDomains,
  hasTenantPrimaryDomain,
  resolveTenantAddresses,
  type TenantAddresses,
  type TenantDomainRecord,
} from "./tenant-repository";
export { promoteDomainToPrimary, MUNICIPALITY_DOMAIN_MADE_PRIMARY } from "./primary";
export {
  removeDomain,
  MUNICIPALITY_DOMAIN_REMOVED,
  type DomainRemovalDependencies,
} from "./removal";
export {
  recheckDomains,
  recheckDecision,
  domainRecheckBackoffMs,
  DOMAIN_RECHECK_SCHEDULE,
  DOMAIN_RECHECK_PATH,
  DOMAIN_RECHECK_MAX_DURATION_SECONDS,
  DOMAIN_RECHECK_WORST_CASE_MS,
  DOMAIN_RECHECK_ACTION_LIMIT,
  DOMAIN_RECHECK_CANDIDATE_LIMIT,
  DOMAIN_RECHECK_MAX_ATTEMPTS,
  DOMAIN_RECHECK_BACKOFF_BASE_MS,
  DOMAIN_RECHECK_BACKOFF_FACTOR,
  DOMAIN_RECHECK_BACKOFF_CEILING_MS,
  MUNICIPALITY_DOMAIN_VERIFICATION_ABANDONED,
  MUNICIPALITY_DOMAIN_ACTIVATION_ABANDONED,
  type DomainRecheckDependencies,
  type DomainRecheckReport,
  type RecheckDecision,
  type RecheckHalf,
  type RecheckTransition,
} from "./recheck";
export { type RecheckCandidate } from "./recheck-repository";

/**
 * `vercelDomainRegistrar` and `vercelDomainReleaser` are deliberately **not**
 * exported here.
 *
 * They are reached only through `selectDomainRegistrar` and
 * `selectDomainReleaser`, which are the one place
 * that decides whether this deployment has a provider at all — and the one
 * place criterion 2's production refusal lives. A caller able to name the real
 * registrar directly could register a hostname with a real Vercel project from
 * a test, or bypass the refusal in production;
 * `tests/unit/domain-provider-boundary.test.ts` scans for exactly that.
 */
