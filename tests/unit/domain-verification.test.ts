import { describe, expect, it, vi } from "vitest";

/**
 * The database client, replaced because it opens its connection from
 * `DATABASE_URL` at import time and the unit project deliberately loads no
 * environment — the shape `tests/unit/api-route-context.test.ts` and three
 * others use. `evaluateTxtAnswer` touches nothing it stands in for: it is a
 * pure function of an answer and a token, and shares a file with the operation
 * that writes the outcome down.
 */
vi.mock("@/db/client", () => ({ db: {} }));

import {
  evaluateTxtAnswer,
  MINIMUM_VERIFICATION_INTERVAL_MS,
} from "@/modules/domains/verification";

import type { TxtAnswer } from "@/modules/domains/dns";

/**
 * Ticket #138 at the pure seam: what a DNS answer means for a domain's token
 * (PRD §8.3, §12, §87).
 *
 * This is the whole proof of ownership, so it is the one decision in the phase
 * that is worth reading on its own — everything around it is a read, a write
 * and an audit row. `tests/unit/domain-verification-token.test.ts` covers the
 * comparison itself (#137 mints the token and compares it in constant time);
 * this covers what the four shapes of answer mean, which is what the row's
 * recorded reason and the operator's log line are built from.
 */

/**
 * Readable rather than random, on purpose. A real token is 32 random bytes in
 * `base64url`, and a literal of that shape is exactly what a credential scanner
 * flags as a high-entropy secret — it did, on this file, in #144. Nothing here
 * depends on the token being random: `evaluateTxtAnswer` compares strings, and
 * this one stays inside `VERIFICATION_TOKEN_PATTERN` and keeps lowercase
 * letters, which the wrong-case case below needs.
 */
const TOKEN = "fixture-verification-token-not-a-real-secret";

const answer = (values: string[]): TxtAnswer => ({ kind: "RECORDS", values });

describe("an answer that proves the domain", () => {
  it("accepts the token published on its own", () => {
    expect(evaluateTxtAnswer(answer([TOKEN]), TOKEN)).toEqual({ kind: "VERIFIED" });
  });

  /**
   * The case `VERIFICATION_RECORD_PREFIX` exists to make survivable: our token
   * and Vercel's own challenge land at the same name, and a zone may carry any
   * number of unrelated TXT records besides. "The first record is not ours" is
   * never a reason to refuse.
   */
  it("finds the token among other records at the same name", () => {
    const published = answer([
      "v=spf1 include:_spf.example.gov.ph ~all",
      "vc-domain-verify=portal.sanroque.gov.ph,9f8e7d6c",
      TOKEN,
    ]);

    expect(evaluateTxtAnswer(published, TOKEN)).toEqual({ kind: "VERIFIED" });
  });

  /**
   * A provider's console stores what was pasted into it, newline and all. The
   * token itself is `A-Za-z0-9_-` by construction
   * (`VERIFICATION_TOKEN_PATTERN`), so nothing that matters can be trimmed
   * away, and a municipality whose value differs only by a trailing space would
   * otherwise be told "not this domain's token" with nothing visible to
   * correct.
   */
  it.each([[` ${TOKEN}`], [`${TOKEN} `], [`\n${TOKEN}\n`], [`\t${TOKEN}`]])(
    "accepts %j, which is the token a console kept whitespace around",
    (published) => {
      expect(evaluateTxtAnswer(answer([published]), TOKEN)).toEqual({ kind: "VERIFIED" });
    },
  );
});

describe("an answer that does not", () => {
  it("reads NXDOMAIN as nothing published yet", () => {
    expect(evaluateTxtAnswer({ kind: "NO_DOMAIN" }, TOKEN)).toEqual({
      kind: "FAILED",
      reason: "NO_DNS_RECORD",
    });
  });

  it("reads a name with no TXT as a record at the wrong name", () => {
    expect(evaluateTxtAnswer({ kind: "NO_RECORDS" }, TOKEN)).toEqual({
      kind: "FAILED",
      reason: "NO_TXT_RECORD",
    });
  });

  /**
   * Ours rather than theirs, and it must stay a *failure* rather than become a
   * pass: a resolver we cannot reach proves nothing about a zone, and the one
   * thing this check is for is not accepting a hostname on anything but the
   * record.
   */
  it("reads a resolver failure as its own reason", () => {
    expect(evaluateTxtAnswer({ kind: "LOOKUP_FAILED", detail: "ETIMEOUT" }, TOKEN)).toEqual({
      kind: "FAILED",
      reason: "LOOKUP_FAILED",
    });
  });

  it("refuses records that are not the token", () => {
    expect(evaluateTxtAnswer(answer(["v=spf1 -all", "google-site-verification=x"]), TOKEN)).toEqual(
      { kind: "FAILED", reason: "TOKEN_MISMATCH" },
    );
  });

  it("refuses an empty answer, which no resolver should produce and none is trusted not to", () => {
    expect(evaluateTxtAnswer(answer([]), TOKEN)).toEqual({
      kind: "FAILED",
      reason: "TOKEN_MISMATCH",
    });
  });

  /**
   * The comparison is over the whole value, not a containment test. A zone that
   * publishes a *prefix* of somebody's token — or a record that quotes it
   * inside a longer string — has not proved anything, and a substring check
   * here would be the one place this phase could be talked out of its proof.
   */
  it.each([
    ["a prefix of the token", TOKEN.slice(0, -1)],
    ["the token with something appended", `${TOKEN}0`],
    ["the token inside a longer record", `mics-verification=${TOKEN};`],
    ["the token in the wrong case", TOKEN.toUpperCase()],
  ])("refuses %s", (_case, published) => {
    expect(evaluateTxtAnswer(answer([published]), TOKEN)).toEqual({
      kind: "FAILED",
      reason: "TOKEN_MISMATCH",
    });
  });

  it("verifies nothing against an empty expected token", () => {
    // `verificationTokenMatches("", "")` is true by the constant-time
    // comparison's own rules, so without the guard in `evaluateTxtAnswer` a row
    // that reached the check with no token would be *proved* by a zone that
    // published a blank record. `verifyDomain` refuses such a row first; this
    // is the second lock, and it is asserted rather than described because the
    // whole of this phase's proof is what it protects.
    expect(evaluateTxtAnswer(answer([""]), "")).toEqual({
      kind: "FAILED",
      reason: "TOKEN_MISMATCH",
    });
    expect(evaluateTxtAnswer(answer([TOKEN]), "")).toEqual({
      kind: "FAILED",
      reason: "TOKEN_MISMATCH",
    });
    expect(evaluateTxtAnswer(answer([""]), TOKEN)).toEqual({
      kind: "FAILED",
      reason: "TOKEN_MISMATCH",
    });
  });
});

describe("the minimum interval (#138's decision)", () => {
  it("is a positive number of milliseconds #140 can read", () => {
    // The value is this ticket's call; that it is *exported* is not. #140's
    // backoff reads the same `verification_checked_at` column and has to be
    // able to name the on-demand floor rather than invent a second one.
    expect(MINIMUM_VERIFICATION_INTERVAL_MS).toBeGreaterThan(0);
    expect(Number.isInteger(MINIMUM_VERIFICATION_INTERVAL_MS)).toBe(true);
  });
});
