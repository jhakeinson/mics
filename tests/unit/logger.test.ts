import { beforeEach, describe, expect, it, vi } from "vitest";

import { createLogger, type LogRecord } from "@/lib/logging/logger";

const records: LogRecord[] = [];
const sink = (record: LogRecord) => {
  records.push(record);
};

beforeEach(() => {
  records.length = 0;
});

const logger = (level: Parameters<typeof createLogger>[0]["level"]) =>
  createLogger({ level, correlationId: "corr-1", sink, now: () => new Date(0) });

describe("createLogger level filtering", () => {
  it("emits a line at or above the configured threshold", () => {
    const log = logger("warn");

    log.warn("warned");
    log.error("failed");

    expect(records.map((record) => record.level)).toEqual(["warn", "error"]);
  });

  it("produces no output below the configured threshold", () => {
    const log = logger("warn");

    log.debug("noisy");
    log.info("chatty");

    expect(records).toEqual([]);
  });

  it("emits every level at debug", () => {
    const log = logger("debug");

    log.debug("a");
    log.info("b");
    log.warn("c");
    log.error("d");

    expect(records.map((record) => record.level)).toEqual(["debug", "info", "warn", "error"]);
  });

  it("emits only errors at error", () => {
    const log = logger("error");

    log.debug("a");
    log.info("b");
    log.warn("c");
    log.error("d");

    expect(records.map((record) => record.level)).toEqual(["error"]);
  });
});

describe("createLogger record shape", () => {
  it("emits level, message, correlation id and timestamp", () => {
    logger("info").info("resident created");

    expect(records[0]).toEqual({
      level: "info",
      message: "resident created",
      correlationId: "corr-1",
      time: "1970-01-01T00:00:00.000Z",
    });
  });

  it("merges caller fields into the line", () => {
    logger("info").info("resident created", { residentCode: "RES-000123", attempt: 2 });

    expect(records[0]).toMatchObject({
      message: "resident created",
      residentCode: "RES-000123",
      attempt: 2,
    });
  });

  it("does not let a field overwrite the correlation id, level or message", () => {
    logger("info").info("real message", {
      correlationId: "client-chosen",
      level: "debug",
      message: "spoofed",
    });

    expect(records[0]).toMatchObject({
      level: "info",
      message: "real message",
      correlationId: "corr-1",
    });
  });

  it("stamps the correlation id on every line", () => {
    const log = logger("debug");

    log.debug("a");
    log.error("b", { cause: "boom" });

    expect(records.every((record) => record.correlationId === "corr-1")).toBe(true);
  });
});

describe("createLogger default sink", () => {
  it("writes one JSON line per record to the console", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      createLogger({ level: "info", correlationId: "corr-2", now: () => new Date(0) }).info(
        "hello",
        { where: "test" },
      );

      expect(spy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(spy.mock.calls[0][0] as string)).toEqual({
        level: "info",
        message: "hello",
        correlationId: "corr-2",
        time: "1970-01-01T00:00:00.000Z",
        where: "test",
      });
    } finally {
      spy.mockRestore();
    }
  });
});
