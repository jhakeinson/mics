import { describe, expect, it } from "vitest";

import { AppError } from "@/lib/errors/app-error";
import { safeErrorSummary } from "@/lib/errors/diagnostic";
import { mapErrorToContract } from "@/lib/errors/map";

const PRIVATE = "postgres://staff:private-password@db/residents params=['Maria Cruz','09171234567']";

describe("bounded safe error diagnostics (#13, §73)", () => {
  it.each(["23505", "42P01", "40P01", "53300", "28P01"])("retains SQLSTATE %s through driver wrappers", (code) => {
    const cause = Object.assign(new Error(PRIVATE), { code, detail: PRIVATE });
    const thrown = new Error(PRIVATE, { cause });
    thrown.name = PRIVATE;
    const summary = safeErrorSummary(thrown);
    expect(summary).toMatchObject({ errorCategory: "database", errorName: "DatabaseError", diagnosticCode: code });
    expect(JSON.stringify(summary)).not.toContain(PRIVATE);
  });

  it.each(["ECONNREFUSED", "ETIMEDOUT", "ESERVFAIL"])("retains network code %s", (code) => {
    expect(safeErrorSummary(Object.assign(new Error(PRIVATE), { code }))).toMatchObject({
      errorCategory: "network", diagnosticCode: code,
    });
  });

  it("omits arbitrary names, codes, stack, message and cause text from every contract path", () => {
    const unexpected = Object.assign(new Error(PRIVATE), { code: PRIVATE, name: PRIVATE, stack: PRIVATE });
    for (const thrown of [unexpected, PRIVATE, { password: PRIVATE }, new AppError("INTERNAL_ERROR", {
      detail: PRIVATE, cause: unexpected,
      logFields: { password: PRIVATE, secret: PRIVATE, params: PRIVATE, detail: PRIVATE, residentId: PRIVATE, refusalReason: "STORE_UNAVAILABLE" },
    })]) {
      const mapped = mapErrorToContract(thrown, "test-correlation");
      expect(JSON.stringify(mapped)).not.toContain(PRIVATE);
      expect(mapped.log.fields).not.toHaveProperty("stack");
      expect(mapped.log.fields).not.toHaveProperty("thrownValue");
    }
  });

  it("does not invoke getters or stringify thrown objects and bounds cause traversal", () => {
    const hostile = {
      get code(): unknown { throw new Error("getter invoked"); },
      get cause(): unknown { throw new Error("getter invoked"); },
      toString(): string { throw new Error("stringified"); },
    };
    expect(safeErrorSummary(hostile).errorCategory).toBe("non_error");
    const cyclic = Object.assign(new Error(PRIVATE), { cause: null as unknown });
    cyclic.cause = cyclic;
    expect(JSON.stringify(safeErrorSummary(cyclic))).not.toContain(PRIVATE);
  });

  it("bounds structured dimensions and omits arbitrary nested metadata", () => {
    const mapped = mapErrorToContract(new AppError("FORBIDDEN", {
      logFields: { role: "x".repeat(10_000), nested: { password: PRIVATE }, refusalReason: "NO_SCOPE", roleHeld: true },
    }), "test-correlation");
    expect(mapped.log.fields).toMatchObject({ refusalReason: "NO_SCOPE", roleHeld: true });
    expect(mapped.log.fields).not.toHaveProperty("role");
    expect(mapped.log.fields).not.toHaveProperty("nested");
    expect(JSON.stringify(mapped.log).length).toBeLessThan(512);
  });
});
