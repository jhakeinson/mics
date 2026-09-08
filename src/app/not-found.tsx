import Link from "next/link";

import { FailureState } from "@/components/failure/failure-state";
import { Button } from "@/components/ui/button";
import { ERROR_MESSAGES } from "@/lib/errors/codes";

/**
 * The end of a URL that matches nothing, and of every `notFound()` call.
 *
 * It names neither the path nor the record that was asked for, and its wording
 * is `NOT_FOUND`'s from the error contract — "we couldn't find that, or you
 * don't have access to it" — because a page that said "no such resident" would
 * confirm the absence, and one that said it only for this tenant would confirm
 * the presence in another (CODING_STANDARDS 7.2, PRD §15, §79).
 */
export default function NotFound() {
  return (
    <FailureState title="We couldn't find that page." message={ERROR_MESSAGES.NOT_FOUND}>
      <Button asChild>
        <Link href="/">Go to the home page</Link>
      </Button>
    </FailureState>
  );
}
