import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { vercelDomainRegistrar } from "@/modules/domains/vercel";

/**
 * The translation between Vercel's API and `ProviderRegistration` (PRD §8.3,
 * §12, §87; ticket #139, criterion 1).
 *
 * The integration suite drives the boundary from the *outside* — it replaces
 * `selectDomainRegistrar`, which is the seam the route holds — so nothing there
 * exercises this file at all. That is the right split, but it leaves the one
 * piece of code that reads a third party's response shape untested, and the
 * failure mode of *that* is the exact thing #139 warned about when it said the
 * shapes must be read off the documentation rather than recalled: a field named
 * wrongly compiles, never matches, and quietly turns every activation into the
 * same wrong answer.
 *
 * So `fetch` is stubbed and the documented bodies are played back. The
 * documentation each case is drawn from is cited in `vercel.ts`'s docblock; the
 * request assertions below are the other half — a body posted to the wrong path
 * fails here rather than in production.
 */

const CREDENTIALS = {
  apiToken: "vercel_token",
  projectId: "prj_mics",
  teamId: "team_mics",
} as const;

const HOSTNAME = "mis.sanroque.gov.ph";
/** The apex case, which takes an `A` record where the subdomain takes a `CNAME`. */
const APEX = "sanroque.gov.ph";

type Reply = { status: number; body: unknown };

const calls: { url: string; method: string; body: unknown }[] = [];
let replies: Reply[] = [];

beforeEach(() => {
  calls.length = 0;
  replies = [];

  vi.stubGlobal("fetch", async (url: URL | string, init: RequestInit) => {
    calls.push({
      url: String(url),
      method: init.method!,
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    });

    const reply = replies.shift();

    if (reply === undefined) {
      throw new Error(`No reply staged for ${init.method} ${String(url)}`);
    }

    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "content-type": "application/json" },
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const register = (hostname = HOSTNAME) => vercelDomainRegistrar(CREDENTIALS)(hostname);

/** A `GET /v6/domains/{domain}/config` that reports a correctly-pointed name. */
const CONFIGURED: Reply = {
  status: 200,
  body: { misconfigured: false, configuredBy: "CNAME", recommendedCNAME: [], recommendedIPv4: [] },
};

describe("adding the domain to the project", () => {
  it("posts the documented request, with the team as a query parameter", async () => {
    replies = [{ status: 200, body: { verified: true, name: HOSTNAME } }, CONFIGURED];

    await register();

    expect(calls[0]).toMatchObject({
      method: "POST",
      body: { name: HOSTNAME },
    });
    // `POST /v10/projects/{idOrName}/domains`, and `teamId` is a query
    // parameter rather than a body field or a header — the one detail that
    // would make every call 403 on a team account if it were recalled wrong.
    expect(calls[0]!.url).toBe(
      `https://api.vercel.com/v10/projects/prj_mics/domains?teamId=team_mics`,
    );
  });

  it("omits the team for a personal-account project", async () => {
    replies = [{ status: 200, body: { verified: true } }, CONFIGURED];

    await vercelDomainRegistrar({ ...CREDENTIALS, teamId: undefined })(HOSTNAME);

    expect(calls[0]!.url).not.toContain("teamId");
  });

  it("registers a verified domain that the provider is already serving", async () => {
    replies = [{ status: 200, body: { verified: true } }, CONFIGURED];

    expect(await register()).toEqual({ kind: "REGISTERED" });
  });
});

describe("a demand for the host's own record (criterion 7)", () => {
  /**
   * `verified: false` arrives as a **200**: the domain was added, and the
   * project may not serve it until the challenge in `verification` is
   * published. Reading that as a success is the single most likely way to
   * activate a hostname the host will not answer for.
   */
  it("reads a verified:false response as a rejection carrying the challenge", async () => {
    replies = [
      {
        status: 200,
        body: {
          verified: false,
          verification: [
            {
              type: "TXT",
              domain: `_vercel.${HOSTNAME}`,
              value: "vc-domain-verify=mis.sanroque.gov.ph,9f8e7d6c",
              reason: "pending_domain_verification",
            },
          ],
        },
      },
    ];

    expect(await register()).toEqual({
      kind: "REJECTED",
      reason: "OWNED_ELSEWHERE",
      detail: "pending_domain_verification",
      records: [
        {
          type: "TXT",
          // **Relative to the zone, not to the hostname.** The token record
          // `buildDnsInstructions` hands out for this hostname is at
          // `_vercel.mis`, and a challenge rendered as `_vercel` would be the
          // same list telling an IT team two different names for one record —
          // published a label too high, where nothing looks for it.
          name: "_vercel.mis",
          value: "vc-domain-verify=mis.sanroque.gov.ph,9f8e7d6c",
          purpose: expect.stringContaining("do not replace it"),
        },
      ],
    });
    // No configuration call: the project cannot serve it, so whether it points
    // at Vercel is not yet a question.
    expect(calls).toHaveLength(1);
  });

  it("spells the challenge at the apex as @", async () => {
    replies = [
      {
        status: 200,
        body: {
          verified: false,
          verification: [{ type: "TXT", domain: APEX, value: "vc=1", reason: "r" }],
        },
      },
    ];

    const outcome = await register(APEX);

    expect(outcome).toMatchObject({ records: [expect.objectContaining({ name: "@" })] });
  });

  it("reads a 409 as the same rejection, in the provider's own words", async () => {
    replies = [
      {
        status: 409,
        body: {
          error: {
            code: "domain_already_in_use",
            message: "Cannot create project domain since owner already has it on their account",
          },
        },
      },
    ];

    expect(await register()).toEqual({
      kind: "REJECTED",
      reason: "OWNED_ELSEWHERE",
      detail: "Cannot create project domain since owner already has it on their account",
      // The record to publish is the one the municipality already has, which
      // `GET /api/domains` renders from the row; repeating it would be the same
      // instruction twice.
      records: [],
    });
  });
});

describe("the retry, which is the ordinary shape of a second attempt", () => {
  /**
   * "If the domain already exists on the project, the request will fail with a
   * `400` status code" — so the documented 400 is what *every* retry meets,
   * including #140's scheduled one. Treating it as a refusal would make a
   * domain that failed once unable to ever activate.
   */
  it("reads the project's own record when the domain is already on it", async () => {
    replies = [
      { status: 400, body: { error: { code: "domain_already_exists", message: "exists" } } },
      { status: 200, body: { verified: true } },
      CONFIGURED,
    ];

    expect(await register()).toEqual({ kind: "REGISTERED" });
    expect(calls[1]).toMatchObject({ method: "GET" });
    expect(calls[1]!.url).toBe(
      `https://api.vercel.com/v9/projects/prj_mics/domains/${encodeURIComponent(HOSTNAME)}?teamId=team_mics`,
    );
  });

  it("reports the original refusal when the read does not answer either", async () => {
    replies = [
      {
        status: 403,
        body: { error: { message: "You don't have access to the domain you are adding" } },
      },
      { status: 403, body: {} },
    ];

    expect(await register()).toEqual({
      kind: "REJECTED",
      reason: "PROVIDER_REFUSED",
      // The add's message, not the read's: the first call is the one that names
      // what went wrong.
      detail: "You don't have access to the domain you are adding",
      records: [],
    });
  });
});

describe("misconfigured DNS (criterion 7's other rejection)", () => {
  /**
   * A project can hold a *verified* domain whose `A` record still points at the
   * municipality's old host, and that domain serves nobody. Activating on the
   * add alone would write `is_active` for a hostname that answers nothing,
   * which is the one thing the phase's central rule cannot afford — so the
   * configuration endpoint is asked before anything is turned on.
   */
  it("refuses a verified domain that does not resolve to the provider", async () => {
    replies = [
      { status: 200, body: { verified: true } },
      {
        status: 200,
        body: {
          misconfigured: true,
          configuredBy: null,
          recommendedCNAME: [
            { rank: 2, value: "cname.vercel-dns.com" },
            { rank: 1, value: "d1d4fc829fe7bc7c.vercel-dns-017.com" },
          ],
          recommendedIPv4: [],
        },
      },
    ];

    expect(await register()).toEqual({
      kind: "REJECTED",
      reason: "MISCONFIGURED_DNS",
      detail: expect.stringContaining("does not resolve to the hosting provider"),
      records: [
        {
          type: "CNAME",
          name: "mis",
          // "rank=1 is the preferred value to use" — and the list is not
          // ordered, so the lowest rank is chosen rather than the first entry.
          value: "d1d4fc829fe7bc7c.vercel-dns-017.com",
          purpose: expect.stringContaining("Points the hostname"),
        },
      ],
    });
    expect(calls[1]!.url).toBe(
      `https://api.vercel.com/v6/domains/${encodeURIComponent(HOSTNAME)}/config?teamId=team_mics`,
    );
  });

  /**
   * An apex takes an `A`, and `recommendedIPv4` carries an *array* of addresses
   * per rank where `recommendedCNAME` carries a string — "only using 1 ip value
   * is acceptable". `sanroque.gov.ph` is an apex under a multi-label public
   * suffix, which counting labels would get wrong.
   */
  it("recommends an A record at the apex, taking one address", async () => {
    replies = [
      { status: 200, body: { verified: true } },
      {
        status: 200,
        body: {
          misconfigured: true,
          configuredBy: "A",
          recommendedCNAME: [],
          recommendedIPv4: [{ rank: 1, value: ["216.198.79.1", "76.76.21.21"] }],
        },
      },
    ];

    expect(await register(APEX)).toMatchObject({
      reason: "MISCONFIGURED_DNS",
      records: [{ type: "A", name: "@", value: "216.198.79.1" }],
    });
  });
});

describe("not getting an answer at all (criterion 6)", () => {
  it("reads a 5xx as unavailable rather than as a refusal", async () => {
    replies = [{ status: 503, body: { error: { message: "upstream" } } }];

    expect(await register()).toMatchObject({ kind: "UNAVAILABLE" });
  });

  it("reads a thrown request as unavailable, with the detail for the log", async () => {
    vi.stubGlobal("fetch", async () => {
      throw Object.assign(new Error("signal timed out"), { name: "TimeoutError" });
    });

    expect(await register()).toEqual({
      kind: "UNAVAILABLE",
      detail: "TimeoutError: signal timed out",
    });
  });

  /**
   * And an unreadable *configuration* is unavailable rather than an activation.
   * The safe direction is not to serve: a domain left verified and dark is
   * retried by the next caller, and a domain marked active that resolves
   * nowhere is a municipality told their portal is live when it answers
   * nothing.
   */
  it("does not activate when the configuration cannot be read", async () => {
    replies = [
      { status: 200, body: { verified: true } },
      { status: 500, body: {} },
    ];

    expect(await register()).toMatchObject({ kind: "UNAVAILABLE" });
  });

  it("does not activate on a body that did not answer the question", async () => {
    replies = [
      { status: 200, body: { verified: true } },
      // `misconfigured` absent: a shape we do not understand is not a yes.
      { status: 200, body: { configuredBy: "A" } },
    ];

    expect(await register()).toMatchObject({ kind: "UNAVAILABLE" });
  });
});
