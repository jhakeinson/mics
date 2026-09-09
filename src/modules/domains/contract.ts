import { z } from "zod";

/**
 * What a super administrator supplies to assign a platform subdomain (PRD
 * §12, §57), as one zod contract shared by the route handler and the form
 * (CODING_STANDARDS 2.4).
 *
 * It is deliberately only the *shape*: whether the hostname is a subdomain of
 * this deployment's root domain is `resolvePlatformSubdomain`'s answer, and it
 * needs the deployment's hostname configuration, which the browser has no
 * business holding a copy of. The form therefore catches an empty or absurd
 * value and the server decides the rest — which is the division §63 asks for
 * anyway.
 *
 * `municipalityId` is absent: the municipality is named by the route's path,
 * for the same reason the retry route names it there (#29), and a hostname
 * arriving with a municipality id in its body would be two sources for one
 * target.
 *
 * `domainType`, `is_verified`, `is_primary` and `is_active` are absent because
 * none of them is a caller's to state. The operation assigns a
 * `PLATFORM_SUBDOMAIN`; a `CUSTOM_DOMAIN` is proven by DNS before it serves
 * anything (§8.3) and is Phase 11's.
 */

/** The longest a DNS name may be, so a pathological string never reaches the query. */
const MAX_HOSTNAME_LENGTH = 253;

export const assignPlatformSubdomainInput = z.object({
  hostname: z
    .string()
    .trim()
    .min(1, "Enter the hostname the municipality should answer on.")
    .max(MAX_HOSTNAME_LENGTH),
});

export type AssignPlatformSubdomainInput = z.infer<typeof assignPlatformSubdomainInput>;
