"use client";

import { createContext, useContext, type ReactNode } from "react";

import { UNKNOWN_CORRELATION_ID } from "./correlation";

/**
 * The current request's correlation id, made readable by the client components
 * that cannot ask for it themselves.
 *
 * An error boundary is a Client Component by React's rules, so it cannot call
 * `headers()`. It still has to give the user something to quote when they
 * contact their administrator (PRD §85, §86), and that something must be the
 * id the failure was logged under — not `error.digest`, which is a hash of the
 * error and belongs only in the log.
 *
 * The provider sits in `src/app/template.tsx`, above the boundary Next renders
 * for a failed segment, so an error page below it reads the id of the request
 * whose render failed.
 *
 * One failure it cannot cover: a render that fails in the browser reaches the
 * boundary without ever reaching the server, so there is no log line to
 * correlate. The reference still names the request that delivered the page,
 * which is the closest thing a support desk can search for.
 */
const CorrelationIdContext = createContext(UNKNOWN_CORRELATION_ID);

export function CorrelationIdProvider({ id, children }: { id: string; children: ReactNode }) {
  return <CorrelationIdContext.Provider value={id}>{children}</CorrelationIdContext.Provider>;
}

export function useCorrelationId(): string {
  return useContext(CorrelationIdContext);
}

/**
 * The id when there is a real one to quote, and `undefined` when there is not
 * — a unit test, a background render, a tree without the provider. Which of
 * the two the sentinel is stays inside this module: a page showing a reference
 * should not have to know what "unknown" means (CODING_STANDARDS 2.1).
 */
export function useCorrelationReference(): string | undefined {
  const id = useCorrelationId();

  return id === UNKNOWN_CORRELATION_ID ? undefined : id;
}
