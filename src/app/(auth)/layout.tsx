export default function AuthLayout({ children }: LayoutProps<"/">) {
  // Tenant branding replaces this shell once §65 lands.
  return (
    <main className="flex flex-1 items-center justify-center p-6">{children}</main>
  );
}
