import { z } from "zod";

import { ORGANIZATION_ROLES } from "@/lib/auth/scope";
import { FEATURE_FLAG_ENVIRONMENTS } from "@/lib/feature-flags/environment";
import { FEATURE_FLAG_KEYS } from "@/lib/feature-flags/registry";
import { ROLE_TARGETING_KEY } from "@/lib/feature-flags/targeting";

/**
 * What a super administrator may say about a flag (PRD §36), as the zod
 * contract every write parses before anything reaches the table
 * (CODING_STANDARDS 2.4).
 *
 * In its own file, free of the database and of the OpenFeature SDK, for the
 * reason `@/lib/feature-flags/registry` is: an administration screen is a
 * client component, and it must be able to name the shape it posts without the
 * module barrel pulling `pg` into the browser bundle
 * (CODING_STANDARDS 6.6).
 *
 * The three things §28's row holds are three separate dimensions here —
 * whether the capability is on, the parameters it runs with, and §27's role
 * targeting — even though the last two share one JSONB column. That is
 * ADR-0009's storage decision surfacing at the boundary: targeting is the
 * platform's rollout plan and a feature's `config` is the feature's own, and a
 * caller that had to hand-assemble `{ roles: [...] }` inside `config` could
 * write a malformed targeting list that the parser would then silently read as
 * no targeting at all.
 */

/**
 * The flag being written. A key outside §88's registry is refused rather than
 * stored: the column is `text` so an old row stays readable, but nothing
 * *new* may name a capability no code declares — that row could never be
 * evaluated, and a typo in it would look like a rollout that quietly did
 * nothing.
 */
export const featureFlagKeyInput = z.enum(FEATURE_FLAG_KEYS);

/**
 * §30's environments. A closed set here as well as in the column, so an
 * unknown one is a `VALIDATION_FAILED` naming the field rather than a driver
 * error about an enum (CODING_STANDARDS 7.1).
 */
const featureFlagEnvironmentInput = z.enum(FEATURE_FLAG_ENVIRONMENTS);

/**
 * §28's per-feature configuration: a JSON *object* or nothing.
 *
 * An array, a string and a number are all valid JSON and all refused. §28's
 * `config` is a bag of named parameters — `{ "maxImportRows": 5000 }` — and
 * every reader in the codebase, `parseRoleTargeting` included, treats a
 * non-object as absent. Storing one would be writing configuration that can
 * only ever be ignored.
 *
 * `null` clears the feature's parameters, which is different from not
 * supplying the field at all: absent means "leave the configuration alone".
 *
 * The reserved key is refused, because §27's targeting has its own field
 * below. Two ways to write the same key would let one request set targeting
 * and clear it at once, and the loser would be whichever the merge happened to
 * apply second.
 */
const featureFlagConfigInput = z
  .record(z.string(), z.unknown())
  .refine((config) => !Object.hasOwn(config, ROLE_TARGETING_KEY), {
    message: `Role targeting is written as "roles", not inside "config".`,
  })
  .nullable();

/**
 * §27's role targeting: the roles the flag is on for inside a municipality
 * that has it on.
 *
 * `null` removes targeting, so the layer below stands for everybody. `[]`
 * targets nobody, which is how a capability is staged before its first role is
 * admitted — the two are different answers and both are reachable, exactly as
 * `parseRoleTargeting` reads them.
 *
 * The roles are §21.2's own, and targeting one never grants anything: a flag
 * decides whether a capability exists, never whether this user may invoke it
 * (§33, CODING_STANDARDS 1.5).
 */
const featureFlagRolesInput = z.array(z.enum(ORGANIZATION_ROLES)).nullable();

/**
 * One write, at whichever layer §29 puts it — the route decides the layer by
 * which path it is, so there is no `municipalityId` here for a body to carry
 * (CODING_STANDARDS 1.1 is about tenants a *client* names, and this is the
 * same discipline one level up: the target of a platform write is in the URL
 * the route matched, not in the JSON).
 *
 * Every field but `environment` is optional, and a request naming none of them
 * is refused: it would append an audit row describing no change (§46). The
 * environment is required rather than defaulted to the deployment's own,
 * because §36's whole point is that a super administrator running in
 * production configures development ahead of it — a default would make the
 * most consequential write the easiest one to make by accident.
 */
export const writeFeatureFlagInput = z
  .object({
    environment: featureFlagEnvironmentInput,
    enabled: z.boolean().optional(),
    config: featureFlagConfigInput.optional(),
    roles: featureFlagRolesInput.optional(),
  })
  .refine(
    (input) =>
      input.enabled !== undefined || input.config !== undefined || input.roles !== undefined,
    { message: "Change the flag's state, its configuration or its role targeting." },
  );

export type WriteFeatureFlagInput = z.infer<typeof writeFeatureFlagInput>;

/**
 * The three dimensions of a write, without the layer or the environment it is
 * written at.
 *
 * The module's write takes this rather than the parsed body: which row is
 * being changed is settled by the route that matched — §29's global default,
 * one municipality's override, or the caller's own tenant (#52) — and a
 * parameter typed as the whole body would invite a second opinion about the
 * environment beside a row key that already names one.
 *
 * It narrows the *type* and not the value: the platform's route passes its
 * parsed body straight in, so an `environment` still travels at runtime — it
 * is simply not read, because the row key is where the environment is settled.
 */
export type FeatureFlagPatch = Omit<WriteFeatureFlagInput, "environment">;

/**
 * What a municipal administrator may say about a flag for their own
 * municipality (§36, #52): whether their tenant has the capability, and
 * nothing else.
 *
 * Narrower than the platform contract above, and each omission is §36's line
 * between "selected municipality-level features" and what stays platform
 * controlled, rather than a field nobody got round to:
 *
 * There is no `environment`. §30 gives the environment one trustworthy
 * origin — server configuration — and a municipal administrator configures the
 * deployment they are signed in to; the value is read from `serverEnv()` at
 * the write, so a tenant cannot reach into production from a preview
 * deployment or vice versa. The platform contract requires it explicitly
 * because §36's super administrator is meant to be able to do exactly that.
 *
 * There is no `roles`. §27's targeting is the platform's rollout plan
 * (ADR-0009), and a tenant narrowing its own staff out of a capability it just
 * adopted would look like a broken feature rather than a decision.
 *
 * There is no `config` either. §28's parameters are the *feature's* own
 * contract, validated by whichever module owns the key
 * (CODING_STANDARDS 2.4), and no delegable capability declares any yet — a
 * field admitting arbitrary JSON that nothing reads is a migration waiting to
 * happen. The capability itself is what a tenant adopts.
 *
 * `enabled` is required, so a request that says nothing is refused rather than
 * appending an audit row describing no change (§46).
 */
export const delegatedFeatureFlagInput = z.object({ enabled: z.boolean() });

export type DelegatedFeatureFlagInput = z.infer<typeof delegatedFeatureFlagInput>;
