import { AppShell } from "@/components/chrome/app-shell";
import { CorrelationIdProvider } from "@/lib/logging/correlation-context";
import { correlationId } from "@/lib/logging/server";
import { resolveNavigation } from "@/modules/navigation/server";

/**
 * Publishes the current request's correlation id to the error boundary below
 * it (PRD §85, §86) and mounts the navigation shell when the request resolves
 * to an authorized tenant or platform actor (#45).
 *
 * A template rather than the layout, because a layout is rendered once and
 * then preserved across client-side navigations: the id it captured would be
 * the first document's, and the navigation model would stay frozen across
 * role or capability changes. A template is re-rendered on every navigation,
 * so both the correlation id and the navigation shell reflect the current
 * request. `error.tsx` nests inside `template.tsx`, which is what makes the
 * correlation id reach it.
 *
 * When `navigation` is `null` (public routes, unauthenticated visitors,
 * unknown hostnames, unscoped actors, or an outage), `{children}` renders
 * directly with no wrapper markup.
 *
 * Reading the request here is what makes every route server-rendered on
 * demand. §64.1 puts the tenant's branding on the document per request anyway,
 * so a prerendered tree was never the destination.
 */
export default async function RootTemplate({ children }: LayoutProps<"/">) {
  const [id, navigation] = await Promise.all([
    correlationId(),
    resolveNavigation(),
  ]);

  return (
    <CorrelationIdProvider id={id}>
      {navigation === null ? (
        children
      ) : (
        <AppShell navigation={navigation}>{children}</AppShell>
      )}
    </CorrelationIdProvider>
  );
}
