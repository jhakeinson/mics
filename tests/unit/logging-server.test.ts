import { beforeEach, describe, expect, it, vi } from "vitest";

import { CORRELATION_HEADER, UNKNOWN_CORRELATION_ID } from "@/lib/logging/correlation";
import type { LogLevel } from "@/lib/logging/logger";

const MINTED_ID = "3f2a1c8e-9b47-4d21-8f60-5c1e7a0d9b34";
const OTHER_MINTED_ID = "b71d4e0a-2c96-4f83-9a15-6d3e8b2c4f07";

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
    stub.headers = new Headers({ [CORRELATION_HEADER]: MINTED_ID });

    await expect(correlationId()).resolves.toBe(MINTED_ID);
  });

  it("returns the sentinel when the request carries no id", async () => {
    await expect(correlationId()).resolves.toBe(UNKNOWN_CORRELATION_ID);
  });
});

describe("requestLogger", () => {
  it("stamps the request's correlation id on the lines it emits", async () => {
    stub.headers = new Headers({ [CORRELATION_HEADER]: MINTED_ID });
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      (await requestLogger()).error("tenant resolution failed", {
        host: "sanroque.mics.example.com",
      });

      expect(JSON.parse(spy.mock.calls[0][0] as string)).toMatchObject({
        level: "error",
        message: "tenant resolution failed",
        correlationId: MINTED_ID,
        host: "sanroque.mics.example.com",
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps two interleaved requests' ids apart", async () => {
    // The real risk of an ambient accessor: a logger holding module-level
    // state would report whichever request resolved last.
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      stub.headers = new Headers({ [CORRELATION_HEADER]: MINTED_ID });
      const first = await requestLogger();

      stub.headers = new Headers({ [CORRELATION_HEADER]: OTHER_MINTED_ID });
      const second = await requestLogger();

      first.info("from the first request");
      second.info("from the second request");
      first.info("first request again");

      expect(
        spy.mock.calls.map((call) => JSON.parse(call[0] as string).correlationId),
      ).toEqual([MINTED_ID, OTHER_MINTED_ID, MINTED_ID]);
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
