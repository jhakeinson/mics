import { randomBytes } from "node:crypto";

/**
 * UUID version 7 (RFC 9562) — the primary key for every table (ADR-0003).
 *
 * Generated in the application rather than by the database: `uuidv7()` only
 * arrived in Postgres 18, and both the Neon branches and the local test
 * container run older majors, so a `default` on the column could not be
 * expressed portably.
 */

/** Bit 48–51 hold the version; the top two bits of byte 8 hold the variant. */
const VERSION = 0x70;
const VARIANT = 0x80;

/**
 * RFC 9562 §6.2 method 2: `rand_a` carries a counter so ids minted inside one
 * millisecond still sort in creation order. It is seeded low — randomly, so the
 * id does not leak how many rows preceded it — and reseeded whenever the
 * millisecond moves.
 *
 * The counter is 12 bits, so ordering holds for a few thousand ids inside one
 * millisecond and then saturates; beyond that the 62 random bits still keep
 * them unique, which is the property the primary key depends on.
 */
const COUNTER_BITS = 12;
const COUNTER_MAX = (1 << COUNTER_BITS) - 1;
const COUNTER_SEED_CEILING = 1 << (COUNTER_BITS - 2);

let lastMilliseconds = -1;
let counter = 0;

function nextCounter(milliseconds: number): number {
  if (milliseconds !== lastMilliseconds) {
    lastMilliseconds = milliseconds;
    counter = randomBytes(2).readUInt16BE() % COUNTER_SEED_CEILING;

    return counter;
  }

  counter = Math.min(counter + 1, COUNTER_MAX);

  return counter;
}

function format(bytes: Buffer): string {
  const hex = bytes.toString("hex");

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

/** `at` is injectable so tests can assert ordering without waiting on a clock. */
export function uuidV7(at: Date = new Date()): string {
  // The timestamp field is unsigned, so a pre-epoch date has nowhere to go.
  const milliseconds = Math.max(0, at.getTime());
  const bytes = randomBytes(16);

  bytes.writeUIntBE(milliseconds, 0, 6);

  const sequence = nextCounter(milliseconds);

  bytes[6] = VERSION | ((sequence >>> 8) & 0x0f);
  bytes[7] = sequence & 0xff;
  bytes[8] = VARIANT | (bytes[8] & 0x3f);

  return format(bytes);
}

const UUID_V7_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * The mint time embedded in a v7 id, or `null` when the value is not one —
 * a sentinel rather than a throw, because callers read ids from the wire
 * (CODING_STANDARDS 2.1).
 */
export function uuidV7Timestamp(value: string): Date | null {
  if (!UUID_V7_PATTERN.test(value)) {
    return null;
  }

  const hex = value.replace(/-/g, "").slice(0, 12);

  return new Date(Number.parseInt(hex, 16));
}
