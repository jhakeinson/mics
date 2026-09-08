/**
 * Structured logging (PRD §86). One JSON object per line, so a log search can
 * filter by correlation id and read a single request's whole story.
 *
 * The factory takes its level, clock and sink as arguments so the level
 * filtering is unit-testable without a request or an environment. The wired
 * logger that reads `LOG_LEVEL` through `serverEnv()` lives in `./server.ts`
 * (CODING_STANDARDS 3.1).
 */

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

/** Structured detail accompanying a line. Never a user-facing message (7.1). */
export type LogFields = Record<string, unknown>;

export type LogRecord = LogFields & {
  level: LogLevel;
  time: string;
  message: string;
  correlationId: string;
};

export type Logger = {
  [Level in LogLevel]: (message: string, fields?: LogFields) => void;
};

export type LoggerOptions = {
  level: LogLevel;
  correlationId: string;
  /** Defaults to one JSON line on stdout. */
  sink?: (record: LogRecord) => void;
  now?: () => Date;
};

const LEVEL_SEVERITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

function writeJsonLine(record: LogRecord): void {
  console.log(JSON.stringify(record));
}

export function createLogger(options: LoggerOptions): Logger {
  const { level, correlationId, sink = writeJsonLine, now = () => new Date() } = options;
  const threshold = LEVEL_SEVERITY[level];

  const emit = (recordLevel: LogLevel) => (message: string, fields?: LogFields) => {
    if (LEVEL_SEVERITY[recordLevel] < threshold) {
      return;
    }

    sink({
      // Caller fields go first: the reserved keys below are the authority, so
      // a field named `correlationId` cannot smuggle a client's value in.
      ...fields,
      level: recordLevel,
      time: now().toISOString(),
      message,
      correlationId,
    });
  };

  return {
    debug: emit("debug"),
    info: emit("info"),
    warn: emit("warn"),
    error: emit("error"),
  };
}
