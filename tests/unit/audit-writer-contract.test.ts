import { describe, expect, expectTypeOf, it } from "vitest";

import * as audit from "@/modules/audit";
import type { AuditRequestContext } from "@/modules/audit";
import { writeAuditLog } from "@/modules/audit/writer";

describe("writeAuditLog's signature", () => {
  it("takes the request context first, and cannot be called without one (ADR 0002)", () => {
    expectTypeOf(writeAuditLog).parameter(0).toEqualTypeOf<AuditRequestContext>();

    // @ts-expect-error — dropping the context is a compile error, which is the
    // whole point of ADR 0002 passing it explicitly rather than ambiently.
    const withoutContext = () => writeAuditLog();

    expect(withoutContext).toBeTypeOf("function");
  });

  it("accepts a wider context structurally, so ticket #26's RequestContext fits", () => {
    const wider = {
      municipalityId: "6f9619ff-8b86-7d11-b42d-00c04fc964ff",
      barangayId: null,
      actorId: null,
      actorRole: null,
      correlationId: "unknown",
      ipAddress: "203.0.113.7",
      userAgent: "vitest",
      permissions: ["residents:write"],
    };

    expectTypeOf(wider).toExtend<AuditRequestContext>();
  });
});

describe("the audit module's surface", () => {
  it("offers no way to update or delete a row (CODING_STANDARDS 4.6)", () => {
    // A shape check rather than an exact export list: a later ticket adding a
    // reader is expected, and adding a mutator is not.
    expect(Object.keys(audit).filter((name) => /update|delete|remove|edit/i.test(name)))
      .toEqual([]);
    expect(audit.writeAuditLog).toBeTypeOf("function");
  });
});
