import { SignIn } from "@clerk/nextjs";

import { currentTenant } from "@/modules/tenants/current-tenant";

/**
 * Clerk sign-in surface, whose post-sign-in landing route follows the
 * hostname: platform operators land on `/platform/municipalities` (there is
 * no platform `/dashboard`), while tenant staff land on `/dashboard`.
 */
export default async function SignInPage() {
  let fallbackRedirectUrl = "/dashboard";

  try {
    const resolved = await currentTenant();

    if (resolved.kind === "PLATFORM") {
      fallbackRedirectUrl = "/platform/municipalities";
    }
  } catch {
    // Keep rendering sign-in during a database outage (CODING_STANDARDS 7.1).
  }

  return <SignIn fallbackRedirectUrl={fallbackRedirectUrl} />;
}
