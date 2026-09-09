import { z } from "zod";

import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { AppError } from "@/lib/errors/app-error";

/**
 * The demonstration surface for the error contract and the two fetch layers.
 * It exists so both paths are observable before a business endpoint does:
 *
 *   GET /api/diagnostics                    → the success payload
 *   GET /api/diagnostics?fail=unexpected    → the generic failure, detail logged
 *   GET /api/diagnostics?fail=not-found     → an intended contract failure
 *   GET /api/diagnostics?fail=anything-else → the validation failure
 *
 * It is not public. The proxy no longer gates `/api`, so this route is reached
 * unauthenticated — and `apiRoute` refuses it before the handler runs, which
 * is what makes it the demonstration surface for session resolution too
 * (PRD §63, CODING_STANDARDS 1.6).
 */
const querySchema = z.object({
  fail: z.enum(["unexpected", "not-found"]).optional(),
});

export const GET = apiRoute(async (context, request) => {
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
  // result union a caller receives carries the body, not the headers. Read
  // off the context rather than the headers a second time: the context's copy
  // is the request's one id (§86).
  return apiSuccess({
    status: "ok",
    correlationId: context.correlationId,
    checkedAt: new Date().toISOString(),
  });
});
