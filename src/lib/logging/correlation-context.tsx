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
 * The provider sits in the root layout, above the boundary Next renders for a
 * failed segment, so any error page below it reads the id of the request that
 * failed.
 */
const CorrelationIdContext = createContext(UNKNOWN_CORRELATION_ID);

export function CorrelationIdProvider({ id, children }: { id: string; children: ReactNode }) {
  return <CorrelationIdContext.Provider value={id}>{children}</CorrelationIdContext.Provider>;
}

/**
 * The id, or the sentinel when there is no request behind the render. Callers
 * show a reference only when it is a real id: "unknown" is not something a
 * person can usefully quote (CODING_STANDARDS 2.1).
 */
export function useCorrelationId(): string {
  return useContext(CorrelationIdContext);
}
