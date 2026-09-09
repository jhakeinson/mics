/**
 * The shell the sign-in and sign-up pages sit in (PRD §65).
 *
 * It carries no branding of its own, and that is the decision rather than an
 * omission: the tenant's seal, application name and header line are in the
 * root layout's chrome, which every route renders through, so a staff member
 * can tell which portal they are signing in to before they authenticate
 * (story 8) — and the same page repeating the same seal and the same name
 * directly under the header would be duplication, not branding.
 */
export default function AuthLayout({ children }: LayoutProps<"/">) {
  return (
    <main className="flex flex-1 items-center justify-center p-6">{children}</main>
  );
}
