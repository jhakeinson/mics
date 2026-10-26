import { NextRequest, type NextResponse } from "next/server";
import { describe, expect, it, vi } from "vitest";

import { CORRELATION_HEADER } from "@/lib/logging/correlation";

type ProxyHandler = (auth: { protect: () => Promise<void> }, request: NextRequest) => Promise<NextResponse>;
const boundary = vi.hoisted(() => ({ handler: null as ProxyHandler | null }));

vi.mock("@clerk/nextjs/server", async (original) => ({
  ...await original<typeof import("@clerk/nextjs/server")>(),
  clerkMiddleware: (handler: ProxyHandler) => { boundary.handler = handler; return handler; },
}));

await import("@/proxy");

describe("page response correlation (#13, §86)", () => {
  it.each(["/", "/dashboard", "/sign-in", "/api/residents"])(
    "%s returns the minted id that was forwarded to server code", async (path) => {
      const protect = vi.fn(async () => {});
      const response = await boundary.handler!({ protect }, new NextRequest(`http://localhost${path}`, {
        headers: { host: "localhost", [CORRELATION_HEADER]: "attacker-controlled" },
      }));
      const id = response.headers.get(CORRELATION_HEADER);
      expect(id).toMatch(/^[a-f\d-]{36}$/);
      expect(id).not.toBe("attacker-controlled");
      expect(response.headers.get(`x-middleware-request-${CORRELATION_HEADER}`)).toBe(id);
      expect(protect).toHaveBeenCalledTimes(path === "/dashboard" ? 1 : 0);
    },
  );

  it("does not swallow Clerk's authentication control flow", async () => {
    const refusal = new Error("Clerk redirect control flow");
    await expect(boundary.handler!({ protect: async () => { throw refusal; } }, new NextRequest("http://localhost/dashboard")))
      .rejects.toBe(refusal);
  });
});
