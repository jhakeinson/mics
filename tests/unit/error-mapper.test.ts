import { describe, expect, it } from "vitest";
import { z } from "zod";

import { AppError } from "@/lib/errors/app-error";
import { ERROR_MESSAGES } from "@/lib/errors/codes";
import { mapErrorToContract } from "@/lib/errors/map";

const CORRELATION_ID = "11111111-2222-4333-8444-555555555555";

function map(thrown: unknown) {
  return mapErrorToContract(thrown, CORRELATION_ID);
}

describe("mapErrorToContract", () => {
  it("reports an intended failure under its own code and status", () => {
    const mapped = map(new AppError("FORBIDDEN", { detail: "role BARANGAY_STAFF" }));

    expect(mapped.status).toBe(403);
    expect(mapped.body.error.code).toBe("FORBIDDEN");
    expect(mapped.body.error.message).toBe(ERROR_MESSAGES.FORBIDDEN);
  });

  it("takes the message from the code, not from the throw site", () => {
    const mapped = map(new AppError("CONFLICT", { detail: "row version 4 lost to 5" }));

    expect(mapped.body.error.message).toBe(ERROR_MESSAGES.CONFLICT);
    expect(JSON.stringify(mapped.body)).not.toContain("row version");
  });

  it("carries the thrower's field-level answer, beside the code's message (§85)", () => {
    // The one thing a throw site writes rather than `ERROR_MESSAGES` owning,
    // and only because a code cannot know which input to blame: §60's
    // duplicate barangay name is refused with a correction on the field, so a
    // form can attach it (#57).
    const mapped = map(
      new AppError("VALIDATION_FAILED", {
        detail: "barangays_municipality_id_name_key",
        fieldErrors: { name: "This municipality already has a barangay with this name." },
      }),
    );

    expect(mapped.status).toBe(422);
    expect(mapped.body.error.fieldErrors).toEqual({
      name: "This municipality already has a barangay with this name.",
    });
    // The code's own message is still there, for a caller that recognises no
    // field name in it.
    expect(mapped.body.error.message).toBe(ERROR_MESSAGES.VALIDATION_FAILED);
    // The log names the inputs, not the copy: the messages are on the wire
    // already.
    expect(mapped.log.fields).toMatchObject({ invalidPaths: ["name"] });
    // And the technical detail still never reaches the caller
    // (CODING_STANDARDS 7.1).
    expect(JSON.stringify(mapped.body)).not.toContain("barangays_municipality_id_name_key");
  });

  it("omits the key entirely when the failure blamed no field", () => {
    // Absent rather than empty, so a caller cannot read "this was about a
    // field" out of a failure that was not.
    expect(map(new AppError("FORBIDDEN")).body.error).not.toHaveProperty("fieldErrors");
    expect(map(new Error("boom")).body.error).not.toHaveProperty("fieldErrors");
  });

  it("does not publish a zod failure's own messages as field answers", () => {
    // A schema message is authored against a schema and may quote the value
    // that failed it, which is resident data (PRD §73) — and the browser
    // parses the same contract, so it already has whatever it could know. The
    // paths go to the log and nothing else.
    const mapped = map(
      z.object({ name: z.string() }).safeParse({ name: 42 }).error!,
    );

    expect(mapped.status).toBe(422);
    expect(mapped.body.error).not.toHaveProperty("fieldErrors");
    expect(mapped.log.fields).toMatchObject({ invalidPaths: ["name"] });
  });

  it("does not tell a caller apart a missing record from a disabled feature", () => {
    // PRD §33: the wording must not disclose which of the two it hit.
    expect(map(new AppError("FEATURE_DISABLED")).body.error.message).toBe(
      map(new AppError("NOT_FOUND")).body.error.message,
    );
  });

  it("keeps an allowlisted cause code without its potentially sensitive message", () => {
    const mapped = map(new AppError("CONFLICT", {
      cause: Object.assign(new Error("deadlock with resident parameters"), { code: "40P01" }),
    }));
    expect(mapped.log.fields).toMatchObject({ errorCategory: "database", diagnosticCode: "40P01" });
    expect(JSON.stringify(mapped.log)).not.toContain("resident parameters");
  });

  it("carries the correlation id the request arrived with", () => {
    expect(map(new Error("boom")).body.error.correlationId).toBe(CORRELATION_ID);
    expect(map(new AppError("NOT_FOUND")).body.error.correlationId).toBe(CORRELATION_ID);
  });

  it("degrades an unexpected error to the generic code and message", () => {
    const mapped = map(new TypeError("Cannot read properties of undefined (reading 'rows')"));

    expect(mapped.status).toBe(500);
    expect(mapped.body.error.code).toBe("INTERNAL_ERROR");
    expect(mapped.body.error.message).toBe(ERROR_MESSAGES.INTERNAL_ERROR);
  });

  it("discloses nothing about an unexpected error to the caller", () => {
    const thrown = new Error('duplicate key value violates unique constraint "residents_pkey"');
    const mapped = map(thrown);

    const serialized = JSON.stringify(mapped.body);
    expect(serialized).not.toContain("residents_pkey");
    expect(serialized).not.toContain("duplicate key");
    expect(Object.keys(mapped.body.error).sort()).toEqual([
      "code",
      "correlationId",
      "message",
    ]);
  });

  it("keeps the technical detail for the server log", () => {
    const thrown = new Error('relation "residents" does not exist');
    const mapped = map(thrown);

    expect(mapped.log.level).toBe("error");
    expect(mapped.log.fields.errorName).toBe("Error");
    expect(mapped.log.fields.errorMessage).toBe("An unexpected operation failed");
    expect(mapped.log.fields.errorCategory).toBe("unexpected");
    expect(mapped.log.fields).not.toHaveProperty("stack");
    expect(JSON.stringify(mapped.log)).not.toContain("residents");
  });

  it("logs an intended 4xx failure as a warning, not an error", () => {
    const mapped = map(new AppError("NOT_FOUND", { detail: "resident 7", logFields: { id: 7 } }));

    expect(mapped.log.level).toBe("warn");
    expect(mapped.log.fields.errorMessage).toBe("An application operation was refused or failed");
    expect(mapped.log.fields.id).toBe(7);
  });

  it("reports a validation failure with the field paths in the log only", () => {
    const schema = z.object({ birthDate: z.string().date(), sex: z.enum(["MALE", "FEMALE"]) });
    const result = schema.safeParse({ birthDate: "1990-13-40", sex: "OTHER" });

    const mapped = map(result.success ? new Error("unreachable") : result.error);

    expect(mapped.status).toBe(422);
    expect(mapped.body.error.code).toBe("VALIDATION_FAILED");
    expect(mapped.body.error.message).toBe(ERROR_MESSAGES.VALIDATION_FAILED);
    expect(mapped.log.fields.invalidPaths).toEqual(["birthDate", "sex"]);
    // A rejected value is user-supplied personal information (PRD §73).
    expect(JSON.stringify(mapped.log.fields)).not.toContain("1990-13-40");
  });

  it("degrades a code outside the closed union to the generic failure", () => {
    // Reachable from JavaScript, from a stale deployment, or from a handler
    // built with a code that has since been removed.
    const rogue = new AppError("RESIDENT_ON_FIRE" as never, { detail: "invented" });

    const mapped = map(rogue);

    expect(mapped.status).toBe(500);
    expect(mapped.body.error.code).toBe("INTERNAL_ERROR");
    expect(mapped.body.error.message).toBe(ERROR_MESSAGES.INTERNAL_ERROR);
    expect(mapped.log.fields.unknownErrorCode).toBe(true);
  });

  it("handles a thrown non-error without letting its content escape", () => {
    const mapped = map({ password: "hunter2" });

    expect(mapped.body.error.code).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(mapped.body)).not.toContain("hunter2");
    expect(mapped.log.fields.thrownType).toBe("object");
  });

  it("truncates a hostile log payload rather than writing it whole", () => {
    const mapped = map("x".repeat(5_000));

    expect(mapped.log.fields).not.toHaveProperty("thrownValue");
    expect(JSON.stringify(mapped.log).length).toBeLessThan(512);
  });
});
