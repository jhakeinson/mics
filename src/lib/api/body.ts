/**
 * Reads a request body as JSON without letting a malformed one become a 500.
 *
 * A body that is not JSON is expected input from an untrusted client, not an
 * exception (CODING_STANDARDS 2.1), so it becomes `undefined` and the zod
 * contract refuses it as `VALIDATION_FAILED` — the same answer a well-formed
 * body with the wrong shape gets.
 */
export async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return (await request.json()) as unknown;
  } catch {
    return undefined;
  }
}
