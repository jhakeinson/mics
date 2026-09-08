import { CorrelationIdProvider } from "@/lib/logging/correlation-context";
import { correlationId } from "@/lib/logging/server";

/**
 * Publishes the current request's correlation id to the error boundary below
 * it (PRD §85, §86).
 *
 * A template rather than the layout, because a layout is rendered once and
 * then preserved across client-side navigations: the id it captured would be
 * the first document's, and the reference on the failure page would name a
 * request that did not fail. A template is re-rendered on every navigation, so
 * the id is the one the failing render was logged under. `error.tsx` nests
 * inside `template.tsx`, which is what makes the value reach it.
 *
 * Reading the request here is what makes every route server-rendered on
 * demand. §64.1 puts the tenant's branding on the document per request anyway,
 * so a prerendered tree was never the destination.
 */
export default async function RootTemplate({ children }: LayoutProps<"/">) {
  return <CorrelationIdProvider id={await correlationId()}>{children}</CorrelationIdProvider>;
}
