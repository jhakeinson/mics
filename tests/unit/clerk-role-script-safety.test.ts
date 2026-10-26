import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../scripts/clerk-role-matrix.mts", import.meta.url));

describe("Clerk executable refuses unsafe argv before reaching provider CLI", () => {
  it.each([
    [],
    ["--instance"],
    ["--instance", "dev", "--instance", "prod"],
    ["--instance", "dev", "--apply", "--apply"],
    ["--instance", "dev", "--allow-prod"],
    ["--instance", "prod"],
    ["--instance", "prod", "--apply", "--confirm-production", "prod"],
    ["--instance", "prod", "--allow-production", "--apply"],
    ["--instance", "prod", "--allow-production", "--apply", "--confirm-production", "dev"],
    ["--instance", "production", "--allow-production", "--apply", "--confirm-production", "prod"],
    ["--instance", "ins_123", "--allow-production"],
  ])("refuses %j without credential/provider access", (...argv) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", script, ...argv], {
      encoding: "utf8",
      // No Clerk binary is discoverable; an accidental provider call cannot succeed.
      env: { NODE_ENV: "test", PATH: "/nonexistent" },
      timeout: 10000,
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/refus/i);
    expect(result.stderr).not.toContain("reconciliation failed");
    expect(result.stdout).toBe("");
  });
});
