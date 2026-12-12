"use client";

import { SignOutButton, useAuth } from "@clerk/nextjs";
import Link from "next/link";

import { Button } from "@/components/ui/button";

/**
 * The auth control rendered in `BrandHeader` by `RootLayout`.
 *
 * Seeded with `initialSignedIn` from the server so the first painted frame
 * matches the session with no flash, then kept live via `useAuth()` across
 * client-side sign-in and sign-out transitions where `RootLayout` does not
 * re-render.
 */
export function HeaderAuthAction({ initialSignedIn }: { initialSignedIn: boolean }) {
  const { isLoaded, isSignedIn } = useAuth();
  const signedIn = isLoaded ? isSignedIn : initialSignedIn;

  if (signedIn) {
    return (
      <SignOutButton redirectUrl="/">
        <Button type="button" variant="outline" size="sm" className="shrink-0">
          Sign out
        </Button>
      </SignOutButton>
    );
  }

  return (
    <Button asChild variant="outline" size="sm" className="shrink-0">
      <Link href="/sign-in">Sign in</Link>
    </Button>
  );
}
