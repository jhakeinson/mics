import { describe, expect, expectTypeOf, it } from "vitest";

import type { RequestContext } from "@/lib/auth/request-context";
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

  it("takes the real RequestContext, which is what it is a view of (#26)", () => {
    // The reconciliation #26 asked for: `AuditRequestContext` is derived from
    // `RequestContext` rather than restated, so the two cannot drift and a
    // route hands its context in with no adapter between.
    expectTypeOf<RequestContext>().toExtend<AuditRequestContext>();
  });

  it("still accepts a context with no request behind it (§16.3)", () => {
    // A Clerk webhook and a background job have no hostname and no session,
    // and §46 still wants the row.
    const systemEvent = {
      municipalityId: "6f9619ff-8b86-7d11-b42d-00c04fc964ff",
      actorId: null,
      actorRole: null,
      correlationId: "unknown",
    };

    expectTypeOf(systemEvent).toExtend<AuditRequestContext>();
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
