import { describe, expect, it } from "vitest";

import { normalizeHostname, resolveHostname } from "@/lib/tenant/hostname";
import { hexToOklch } from "@/modules/branding/colour";
import { brandColourRefusal } from "@/modules/branding/token-declarations";
import { residentListQuery, MAX_RESIDENT_PAGE_SIZE } from "@/modules/residents/list-contract";
import { parseResidentSearch } from "@/modules/residents/search";
import { reportQuery } from "@/modules/reports/query-contract";
import { reportWindowRequest } from "@/modules/reports/window";

/** Fixed-seed properties, repeatable in CI without adding a fuzzing dependency (#13). */
function hostileStrings(): string[] {
  const alphabet = ["a", "Z", "0", ".", "-", ":", "/", "\\", "@", ",", "%", ";", "(", ")", "#", " ", "\t", "\n", "\0", "ñ", "中", "💣", "\ud800"];
  let state = 0x13c0ffee;
  const strings = ["", "https://tenant.localhost", "a.localhost,b.localhost", "#fff;background:url(https://evil.test)", "'; DROP TABLE residents; --", "[::1]", "a".repeat(8192)];
  for (let sample = 0; sample < 512; sample++) {
    let value = "";
    for (let index = 0; index < sample % 61; index++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      value += alphabet[state % alphabet.length];
    }
    strings.push(value);
  }
  return strings;
}

const STRINGS = hostileStrings();
const HOST_CONFIG = { platformHostnames: ["localhost"], rootDomain: "localhost" };

describe("untrusted-input properties (§78, #13, CODING_STANDARDS 2.1)", () => {
  it("hostname normalization is total, idempotent and never accepts header lists or URL delimiters", () => {
    for (const raw of STRINGS) {
      const normalized = normalizeHostname(raw);
      expect(resolveHostname(raw, HOST_CONFIG)).toEqual(resolveHostname(normalized, HOST_CONFIG));
      expect(normalizeHostname(normalized)).toBe(normalized);
      if (normalized !== null) {
        expect(normalized).toMatch(/^[a-z0-9.-]+$/);
        expect(normalized).not.toMatch(/[\s,:/@\\;\[\]]/);
      }
    }
  });

  it("a CSS injection never becomes an emitted colour", () => {
    for (const raw of STRINGS) {
      const colour = hexToOklch(raw);
      const refusal = brandColourRefusal("primaryColor", raw);
      if (!/^#(?:[a-f\d]{3}|[a-f\d]{6})$/i.test(raw)) {
        expect(colour, raw).toBeNull();
        expect(refusal, raw).not.toBeNull();
      }
    }
    // Non-vacuous: valid colours are parsed too, not all values refused.
    expect(hexToOklch("#123456")).not.toBeNull();
  });

  it("search parsing is total and a permission refusal cannot fall back to another field", () => {
    for (const raw of STRINGS) {
      const result = parseResidentSearch(raw, { mayMatchMobileNumber: false });
      expect(result.kind).not.toBe("MOBILE_NUMBER");
      expect(["TEXT", "RESIDENT_CODE", "DATE_OF_BIRTH", "NO_MATCH"]).toContain(result.kind);
    }
    for (let index = 0; index < 100; index++) {
      const number = `0917${String(index).padStart(7, "0")}`;
      expect(parseResidentSearch(number, { mayMatchMobileNumber: false })).toEqual({ kind: "NO_MATCH" });
      expect(parseResidentSearch(number, { mayMatchMobileNumber: true }).kind).toBe("MOBILE_NUMBER");
    }
  });

  it("list/report parameters never throw, stay bounded and strip tenant authority", () => {
    const values: unknown[] = [undefined, null, true, false, 0, NaN, Infinity, [], {}, ...STRINGS];
    for (const raw of values) {
      const list = residentListQuery.parse({ offset: raw, limit: raw, sort: raw, direction: raw, term: raw, municipalityId: "forged" });
      expect(list.offset).toBeGreaterThanOrEqual(0);
      expect(list.limit).toBeGreaterThanOrEqual(1);
      expect(list.limit).toBeLessThanOrEqual(MAX_RESIDENT_PAGE_SIZE);
      expect(list).not.toHaveProperty("municipalityId");
      const report = reportQuery.parse({ sort: raw, direction: raw, municipalityId: "forged", barangayId: "forged" });
      expect(["total", "name"]).toContain(report.sort);
      expect(["asc", "desc"]).toContain(report.direction);
      expect(report).not.toHaveProperty("municipalityId");
      expect(report).not.toHaveProperty("barangayId");
      // Window validation is strict on purpose; its public page boundary returns
      // a result sentinel, unlike schema.parse's intentional ZodError (§53).
      expect(reportWindowRequest({ from: raw, to: raw }).ok).toBeTypeOf("boolean");
    }
    for (const raw of values) {
      expect(() => residentListQuery.parse(raw)).not.toThrow();
      expect(() => reportQuery.parse(raw)).not.toThrow();
    }
  });
});
