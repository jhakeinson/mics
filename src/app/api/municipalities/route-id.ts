import { z } from "zod";

/**
 * The municipality id out of a route parameter.
 *
 * Parsed as a UUID before it reaches a query, or an unparseable value would be
 * a driver error and a 500 rather than the contract's answer
 * (CODING_STANDARDS 2.1, §85). Shared by every `/api/municipalities/[id]/…`
 * handler so one of them cannot forget it.
 */
const idSchema = z.uuid();

export async function municipalityRouteId(
  params: Promise<{ id: string }>,
): Promise<string> {
  return idSchema.parse((await params).id);
}
