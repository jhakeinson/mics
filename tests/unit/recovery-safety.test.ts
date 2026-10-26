import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { recoveryCommands, recoveryTarget, quoteIdentifier } from "../../scripts/recovery-safety.mjs";

const source = "postgres://mics:secret@localhost:5434/mics_test";
const target = "postgres://mics:secret@localhost:5434/mics_recovery_drill";
const confirm = "localhost:5434/mics_recovery_drill";

describe("recovery target refusal before any I/O", () => {
  it("allows an explicitly confirmed distinct local scratch database", () => {
    expect(recoveryTarget(source, target, confirm)?.target.pathname).toBe("/mics_recovery_drill");
  });
  it.each([
    [source, source, "localhost:5434/mics_test"],
    [target, target, confirm],
    [source, target, undefined],
    [source, target, "localhost:5434/mics_recovery_other"],
    [source, target.replace("5434", "5432"), confirm.replace("5434", "5432")],
    [source, target.replace("localhost", "db.example.com"), "db.example.com:5434/mics_recovery_drill"],
    [source, target + "?host=production", confirm],
    [source, target + "?options=-c%20role=owner", confirm],
    [source, target + "#production", confirm],
    [source, target.replace("secret@", "@"), confirm],
    [source, "not a URL", confirm],
    [undefined, target, confirm],
    [source.replace("postgres:", "https:"), target, confirm],
  ])("refuses unsafe or ambiguous inputs without throwing", (from, to, confirmation) => {
    expect(recoveryTarget(from, to, confirmation)).toBeNull();
  });
  const hostedSource = "postgres://owner:secret@ep-source-123.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full";
  const hostedTarget = "postgres://owner:secret@ep-scratch-456.ap-southeast-1.aws.neon.tech/mics_recovery_drill?sslmode=verify-full";
  const hostedConfirm = "ep-scratch-456.ap-southeast-1.aws.neon.tech:5432/mics_recovery_drill";
  it("allows a separate explicitly confirmed direct hosted endpoint", () => {
    expect(recoveryTarget(hostedSource, hostedTarget, hostedConfirm)).not.toBeNull();
  });
  it("refuses same hosted endpoint, pooled endpoints and unverified TLS", () => {
    expect(recoveryTarget(hostedTarget.replace("mics_recovery_drill", "neondb"), hostedTarget, hostedConfirm)).toBeNull();
    expect(recoveryTarget(hostedSource, hostedTarget.replace("ep-scratch-456.", "ep-scratch-456-pooler."), hostedConfirm.replace("ep-scratch-456.", "ep-scratch-456-pooler."))).toBeNull();
    expect(recoveryTarget(hostedSource, hostedTarget.replace("verify-full", "require"), hostedConfirm)).toBeNull();
  });
});

describe("restore command safety", () => {
  it("restores atomically into an existing empty DB without destructive or credential flags", () => {
    const commands = recoveryCommands("snapshot-id", "mics_recovery_drill");
    expect(commands.restore).toEqual(["--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges", "--dbname", "mics_recovery_drill"]);
    expect(commands.dump).toContain("--snapshot");
    for (const flag of ["--clean", "--create", "--disable-triggers", "--password"]) {
      expect([...commands.dump, ...commands.restore]).not.toContain(flag);
    }
  });
  it("quotes introspected database identifiers, not arbitrary SQL", () => {
    expect(quoteIdentifier('x"; drop database prod; --')).toBe('"x""; drop database prod; --"');
  });
  it("keeps credentials out of argv and diagnostics and verifies cleanup before deletion", () => {
    const code = readFileSync(new URL("../../scripts/db-recovery-rehearsal.mts", import.meta.url), "utf8");
    expect(code).toContain("PGPASSWORD: decodeURIComponent(url.password)");
    expect(code).toContain('stdio: binary === "pg_dump"');
    expect(code).toContain('await open(archive, "wx", 0o600)');
    expect(code).toContain("dirname(resolved) !== parent");
    expect(code).not.toContain("console.error(error");
    expect(code).not.toContain("--clean");
    expect(code).not.toContain("drop database");
  });
});
