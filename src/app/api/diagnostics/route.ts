import { z } from "zod";

import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { AppError } from "@/lib/errors/app-error";
import { correlationId } from "@/lib/logging/server";

/**
 * The demonstration surface for the error contract and the two fetch layers.
 * It exists so both paths are observable before a business endpoint does:
 *
 *   GET /api/diagnostics                    → the success payload
 *   GET /api/diagnostics?fail=unexpected    → the generic failure, detail logged
 *   GET /api/diagnostics?fail=not-found     → an intended contract failure
 *   GET /api/diagnostics?fail=anything-else → the validation failure
 *
 * It is not public: the middleware requires a session for everything outside
 * `/sign-in`, `/sign-up` and the webhooks (PRD §63).
 */
const querySchema = z.object({
  fail: z.enum(["unexpected", "not-found"]).optional(),
});

export const GET = apiRoute(async (request) => {
  const { fail } = querySchema.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );

  if (fail === "unexpected") {
    // Deliberately the shape of a leak: a database string in the message,
    // which the caller must never see (CODING_STANDARDS 7.1).
    throw new Error('relation "residents" does not exist');
  }

  if (fail === "not-found") {
    throw new AppError("NOT_FOUND", {
      detail: "diagnostics has no records to look up",
      logFields: { requested: "not-found" },
    });
  }

  // The id is in the payload as well as the response header, because the
  // result union a caller receives carries the body, not the headers.
  return apiSuccess({
    status: "ok",
    correlationId: await correlationId(),
    checkedAt: new Date().toISOString(),
  });
});
