import { describe, expect, it } from "vitest";

import { uuidV7, uuidV7Timestamp } from "@/lib/utils/uuid";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("uuidV7", () => {
  it("emits a canonical version 7 uuid", () => {
    expect(uuidV7()).toMatch(UUID_PATTERN);
  });

  it("encodes the millisecond it was minted at", () => {
    const at = new Date("2026-09-09T04:05:06.789Z");

    expect(uuidV7Timestamp(uuidV7(at))).toEqual(at);
  });

  it("sorts lexicographically in time order, which is why ADR-0003 chose v7", () => {
    const early = uuidV7(new Date("2020-01-01T00:00:00.000Z"));
    const late = uuidV7(new Date("2030-01-01T00:00:00.000Z"));

    expect([late, early].sort()).toEqual([early, late]);
  });

  it("stays ordered within a single millisecond", () => {
    const at = new Date("2026-09-09T00:00:00.000Z");
    const ids = Array.from({ length: 500 }, () => uuidV7(at));

    expect(ids).toEqual([...ids].sort());
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("clamps a pre-epoch date rather than throwing", () => {
    expect(uuidV7(new Date("1969-01-01T00:00:00.000Z"))).toMatch(UUID_PATTERN);
  });

  it("does not repeat across calls", () => {
    const ids = new Set(Array.from({ length: 1000 }, () => uuidV7()));

    expect(ids.size).toBe(1000);
  });
});

describe("uuidV7Timestamp", () => {
  it("returns null for a uuid that is not version 7", () => {
    expect(uuidV7Timestamp("00000000-0000-4000-8000-000000000000")).toBeNull();
  });

  it("returns null for a malformed value rather than throwing (2.1)", () => {
    expect(uuidV7Timestamp("not-a-uuid")).toBeNull();
  });
});
