import { describe, expect, it } from "vitest";

import { requestErrorLogEntry } from "@/lib/errors/request-error";
import { AppError } from "@/lib/errors/app-error";
import {
  CORRELATION_HEADER,
  PARENT_CORRELATION_HEADER,
  UNKNOWN_CORRELATION_ID,
} from "@/lib/logging/correlation";

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const PARENT_ID = "9c858901-8a57-4791-81fe-4c455b099bc9";

function request(headers: Record<string, string | string[]> = {}) {
  return { path: "/diagnostics?fail=render", method: "GET", headers };
}

const context = {
  routerKind: "App Router" as const,
  routePath: "/diagnostics",
  routeType: "render" as const,
  renderSource: "react-server-components" as const,
  revalidateReason: undefined,
  renderType: "dynamic" as const,
};

describe("requestErrorLogEntry", () => {
  it("logs a render failure under the correlation id the middleware minted", () => {
    const entry = requestErrorLogEntry(
      new Error('relation "residents" does not exist'),
      request({ [CORRELATION_HEADER]: CORRELATION_ID }),
      context,
    );

    expect(entry).not.toBeNull();
    expect(entry?.correlationId).toBe(CORRELATION_ID);
    expect(entry?.level).toBe("error");
    expect(entry?.fields.errorMessage).toBe("An unexpected operation failed");
    expect(entry?.fields.errorCategory).toBe("unexpected");
    expect(entry?.fields).not.toHaveProperty("stack");
    expect(entry?.fields.routePath).toBe("/diagnostics");
    expect(entry?.fields.routeType).toBe("render");
    // PRD §73: the query is where a search term rides, so only the path is
    // logged.
    expect(entry?.fields.requestPath).toBe("/diagnostics");
  });

  it("records the digest, which is what the browser's boundary was handed", () => {
    const error = Object.assign(new Error("boom"), { digest: "1234567890" });

    expect(requestErrorLogEntry(error, request(), context)?.fields.digest).toBe("1234567890");
  });

  it("omits arbitrary error digest text", () => {
    const error = Object.assign(new Error("failure"), { digest: "postgres://staff:secret@db" });
    expect(requestErrorLogEntry(error, request(), context)?.fields).not.toHaveProperty("digest");
  });

  it("falls back to the sentinel id rather than a client-supplied one", () => {
    const entry = requestErrorLogEntry(
      new Error("boom"),
      request({ [CORRELATION_HEADER]: "chosen-by-the-caller" }),
      context,
    );

    expect(entry?.correlationId).toBe(UNKNOWN_CORRELATION_ID);
  });

  it("keeps a self-call's parent id beside the request's own", () => {
    const entry = requestErrorLogEntry(
      new Error("boom"),
      request({
        [CORRELATION_HEADER]: CORRELATION_ID,
        [PARENT_CORRELATION_HEADER]: PARENT_ID,
      }),
      context,
    );

    expect(entry?.fields.parentCorrelationId).toBe(PARENT_ID);
  });

  it("reports an intended contract failure at its own severity", () => {
    const entry = requestErrorLogEntry(
      new AppError("NOT_FOUND", { detail: "no such resident" }),
      request({ [CORRELATION_HEADER]: CORRELATION_ID }),
      context,
    );

    expect(entry?.level).toBe("warn");
    expect(entry?.fields.code).toBe("NOT_FOUND");
  });

  it.each([
    ["a notFound() call", "NEXT_HTTP_ERROR_FALLBACK;404"],
    ["a redirect()", "NEXT_REDIRECT;replace;/sign-in;307;"],
  ])("ignores %s, which is routing rather than a fault", (_label, digest) => {
    const error = Object.assign(new Error("control flow"), { digest });

    expect(requestErrorLogEntry(error, request(), context)).toBeNull();
  });

  it("reads a repeated header without letting it become the id", () => {
    const entry = requestErrorLogEntry(
      new Error("boom"),
      request({ [CORRELATION_HEADER]: [CORRELATION_ID, PARENT_ID] }),
      context,
    );

    expect(entry?.correlationId).toBe(UNKNOWN_CORRELATION_ID);
  });

  it("describes a thrown non-error without assuming it has a message", () => {
    const entry = requestErrorLogEntry("just a string", request(), context);

    expect(entry?.message).toBe("Unhandled non-error throw");
    expect(entry?.fields).not.toHaveProperty("thrownValue");
    expect(entry?.fields.errorCategory).toBe("non_error");
  });
});
