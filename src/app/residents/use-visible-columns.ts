"use client";

import { useCallback, useSyncExternalStore } from "react";

import {
  PINNED_RESIDENT_COLUMN,
  RESIDENT_COLUMNS,
  type ResidentColumn,
} from "./columns";

/**
 * Which of §50's columns this reader wants to see — **client state, and only
 * that** (PRD §50.1, CODING_STANDARDS 6.5; #79).
 *
 * §50.1 says it in one line: *"Column visibility is client state and may stay
 * in the browser. The row set must not."* This file is the whole of the first
 * half, and it is deliberately unable to be any of the second:
 *
 * - **It imports nothing about the query.** No `ResidentListQuery`, no
 *   `./query.ts`, no router. There is no expression in here that could reach
 *   an address, so a column choice cannot become a request — and the module
 *   graph is what says so, rather than a convention somebody has to keep.
 * - **Nothing it returns decides which rows arrive.** The rows are the
 *   server's answer to the address, already narrowed by the tenant predicate,
 *   the actor's scope and §52's filters; hiding a column removes a `<td>` and
 *   never a `<tr>`. There is no client-side row filter anywhere on this
 *   screen, which is the property §50.1 rules out and the reason a barangay
 *   user's restriction is enforced by the query (§52, §61).
 *
 * The other direction matters too, and is the same absence read backwards: the
 * filters are in the address and cannot reach this state. **A shared link
 * therefore carries the sender's filters, sort and page, and the recipient's
 * own column choice applies** — which is exactly #79's criterion, and it falls
 * out of the two halves having no import between them.
 *
 * ## Why `localStorage`, and why through `useSyncExternalStore`
 *
 * Persisted, because a column choice that reset on every navigation is not a
 * choice: a clerk who works without the barangay column would re-hide it on
 * every page of the registry. And in `localStorage` rather than a cookie,
 * because a cookie would travel to the server on every request — which is the
 * one thing this state must never do.
 *
 * `useSyncExternalStore` because `localStorage` *is* an external store, and
 * because it is the one hook that answers the server render and the first
 * client render with the same value: `getServerSnapshot` is the full table, so
 * the markup React hydrates against is the markup the server sent, and the
 * reader's own choice is applied in the re-render immediately after. Reading
 * storage during render instead would be a hydration mismatch on the screen
 * this whole phase is about; loading it in an effect would be a `setState` in
 * an effect, which cascades a render and is what `react-hooks/set-state-in-effect`
 * refuses.
 *
 * The subscription is the `storage` event, so two tabs of the registry agree
 * rather than diverging until one of them is reloaded.
 *
 * A storage failure is not an error worth reporting to anybody: a browser with
 * storage disabled or full gets the full table and a menu that works for the
 * length of the visit. The reads and writes are guarded for that.
 */

/**
 * Where the choice is kept.
 *
 * Not scoped to the municipality, deliberately. This is a preference about a
 * table's shape rather than tenant data — it contains no resident, no id and
 * nothing about a municipality, only which of seven fixed column names a
 * person finds useful — and somebody who hides the barangay column on one
 * tenant's registry means the same thing on another's. The key names the
 * screen so a later table's choice cannot collide with it.
 */
const STORAGE_KEY = "mics.residents.hidden-columns";

/** Every column shown, which is what a reader who has chosen nothing sees —
 * and what the server renders, having no way to know otherwise. */
const NOTHING_HIDDEN: ReadonlySet<ResidentColumn> = new Set();

const KNOWN_COLUMNS: ReadonlySet<string> = new Set(RESIDENT_COLUMNS);

/**
 * The store `useSyncExternalStore` reads, cached.
 *
 * Cached because `getSnapshot` must be referentially stable between changes:
 * parsing storage on every call would hand React a new `Set` each time and
 * re-render for ever. `null` means "not read yet", so the parse happens once
 * per document and then only when something changes it.
 *
 * Module state, which is per document in the browser. The server never reads
 * it — `getServerSnapshot` is a constant, and nothing writes outside an event
 * handler — so there is no request-shared mutable state here.
 */
let cached: ReadonlySet<ResidentColumn> | null = null;

const listeners = new Set<() => void>();

function getSnapshot(): ReadonlySet<ResidentColumn> {
  cached ??= readHiddenColumns();

  return cached;
}

function getServerSnapshot(): ReadonlySet<ResidentColumn> {
  return NOTHING_HIDDEN;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener("storage", onStorageChanged);

  return () => {
    listeners.delete(listener);

    if (listeners.size === 0) {
      window.removeEventListener("storage", onStorageChanged);
    }
  };
}

/** Another tab changed the choice: drop the cache and let React re-read. */
function onStorageChanged(event: StorageEvent): void {
  if (event.key !== null && event.key !== STORAGE_KEY) {
    return;
  }

  cached = null;
  emit();
}

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function store(hidden: ReadonlySet<ResidentColumn>): void {
  cached = hidden;
  writeHiddenColumns(hidden);
  emit();
}

export type VisibleColumns = {
  /** Whether a column renders. The name always does; see
   * `PINNED_RESIDENT_COLUMN`. */
  readonly shows: (column: ResidentColumn) => boolean;
  /** Show a hidden column, or hide a shown one. */
  readonly toggle: (column: ResidentColumn) => void;
  /** Whether anything is hidden at all — what puts a count on the menu, and
   * what decides whether *Show all* has anything to do. */
  readonly anyHidden: boolean;
  readonly showAll: () => void;
};

export function useVisibleColumns(): VisibleColumns {
  const hidden = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  const toggle = useCallback(
    (column: ResidentColumn) => {
      if (column === PINNED_RESIDENT_COLUMN) {
        return;
      }

      const next = new Set(getSnapshot());

      if (!next.delete(column)) {
        next.add(column);
      }

      store(next);
    },
    [],
  );

  const showAll = useCallback(() => store(new Set()), []);

  return {
    shows: (column) => column === PINNED_RESIDENT_COLUMN || !hidden.has(column),
    toggle,
    anyHidden: hidden.size > 0,
    showAll,
  };
}

/**
 * The stored choice, as a set of column names this build actually has.
 *
 * Filtered against `RESIDENT_COLUMNS` rather than trusted, because
 * `localStorage` is input like any other (CODING_STANDARDS 2.1, 2.4): it
 * outlives deployments, so a column renamed or removed in a later phase leaves
 * a name here that means nothing, and a reader could have written anything
 * into it by hand. A sentinel and never a throw — the whole registry must not
 * fail to render over a stale preference.
 */
function readHiddenColumns(): ReadonlySet<ResidentColumn> {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);

    if (stored === null) {
      return NOTHING_HIDDEN;
    }

    const parsed: unknown = JSON.parse(stored);

    if (!Array.isArray(parsed)) {
      return NOTHING_HIDDEN;
    }

    return new Set(
      parsed.filter(
        (value): value is ResidentColumn =>
          typeof value === "string" &&
          KNOWN_COLUMNS.has(value) &&
          value !== PINNED_RESIDENT_COLUMN,
      ),
    );
  } catch {
    return NOTHING_HIDDEN;
  }
}

function writeHiddenColumns(hidden: ReadonlySet<ResidentColumn>): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...hidden]));
  } catch {
    // A browser that will not store it still renders the table the reader
    // asked for, for as long as they are on it. There is nothing to tell them.
  }
}
