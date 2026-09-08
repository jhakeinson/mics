import { beforeEach, describe, expect, it, vi } from "vitest";

import { CORRELATION_HEADER, UNKNOWN_CORRELATION_ID } from "@/lib/logging/correlation";
import type { LogLevel } from "@/lib/logging/logger";

const stub = vi.hoisted(() => ({
  headers: new Headers(),
  logLevel: "debug" as LogLevel,
}));

vi.mock("next/headers", () => ({
  headers: async () => stub.headers,
}));

// serverEnv() validates the whole deployment configuration; this suite is
// about the wiring, so it stands in for the one variable that wiring reads.
vi.mock("@/lib/env", () => ({
  serverEnv: () => ({ LOG_LEVEL: stub.logLevel }),
}));

const { correlationId, requestLogger } = await import("@/lib/logging/server");

beforeEach(() => {
  stub.headers = new Headers();
  stub.logLevel = "debug";
});

describe("correlationId", () => {
  it("returns the id the middleware republished", async () => {
    stub.headers = new Headers({ [CORRELATION_HEADER]: "corr-from-middleware" });

    await expect(correlationId()).resolves.toBe("corr-from-middleware");
  });

  it("returns the sentinel when the request carries no id", async () => {
    await expect(correlationId()).resolves.toBe(UNKNOWN_CORRELATION_ID);
  });
});

describe("requestLogger", () => {
  it("stamps the request's correlation id on the lines it emits", async () => {
    stub.headers = new Headers({ [CORRELATION_HEADER]: "corr-from-middleware" });
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      (await requestLogger()).error("tenant resolution failed", {
        host: "sanroque.mics.example.com",
      });

      expect(JSON.parse(spy.mock.calls[0][0] as string)).toMatchObject({
        level: "error",
        message: "tenant resolution failed",
        correlationId: "corr-from-middleware",
        host: "sanroque.mics.example.com",
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("honours the LOG_LEVEL serverEnv reports", async () => {
    stub.logLevel = "warn";
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const log = await requestLogger();
      log.info("chatty");
      log.warn("worth reading");

      expect(spy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(spy.mock.calls[0][0] as string)).toMatchObject({ level: "warn" });
    } finally {
      spy.mockRestore();
    }
  });
});
