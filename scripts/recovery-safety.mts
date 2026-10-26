/** #13 / §74: fail closed before connecting; never return user input in refusals. */
export type RecoveryTarget = { source: URL; target: URL };
export function recoveryTarget(
  sourceValue: string | undefined,
  targetValue: string | undefined,
  confirmation: string | undefined,
): RecoveryTarget | null {
  try {
    if (!sourceValue || !targetValue) return null;
    const source = new URL(sourceValue);
    const target = new URL(targetValue);
    for (const url of [source, target]) {
      if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.username || !url.password || url.hash) return null;
      // Reject libpq overrides/service files/options that could redirect an otherwise safe URL.
      if ([...url.searchParams.keys()].some((key) => key !== "sslmode")) return null;
      if (url.hostname.includes("-pooler")) return null;
    }
    if (!/^\/mics_recovery_[a-z0-9_]+$/.test(target.pathname)) return null;
    if (confirmation !== `${target.hostname}:${target.port || "5432"}${target.pathname}`) return null;
    const local = (url: URL) => ["localhost", "127.0.0.1"].includes(url.hostname) && url.port === "5434";
    if (local(source) && local(target)) {
      if (source.pathname === target.pathname) return null;
    } else {
      if (![source, target].every((url) => /^ep-[a-z0-9-]+\.[a-z0-9.-]+\.neon\.tech$/.test(url.hostname) && (!url.port || url.port === "5432") && url.searchParams.get("sslmode") === "verify-full")) return null;
      // Hosted recovery may not share an endpoint with the source, even in another database.
      if (source.hostname === target.hostname) return null;
    }
    return { source, target };
  } catch { return null; }
}

export function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

/** Dump/restore flags deliberately exclude --clean, --create and credential arguments. */
export function recoveryCommands(snapshot: string, database: string) {
  return {
    dump: ["--format=custom", "--no-owner", "--no-privileges", "--snapshot", snapshot],
    restore: ["--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges", "--dbname", database],
  };
}
