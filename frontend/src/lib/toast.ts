// src/lib/toast.ts
// The app's one toast queue. A toast is a brief notice that floats over the
// page (drawn by `components/Toaster.tsx`, mounted once in App.tsx), so showing
// or clearing one never moves the content under it - see "UI: no layout shift"
// in frontend/CLAUDE.md.
//
// It is a plain module-level store, not a context: `toast.success("Saved")`
// works from a component, a hook, or a function in `lib/` that has no React in
// it. This file imports nothing, so a pure-logic spec can import it too.
//
// Use it for something that HAPPENED (saved, copied, deleted, a request that
// failed). Do not use it for a state that is still true a minute later ("Not
// connected", "Stopped early", a field that is invalid): that belongs in a
// permanent slot beside the thing it describes.

export type ToastTone = "success" | "error" | "info";

export interface ToastAction {
  /** One or two words: "Undo", "View", "Retry". */
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  /** A second, quieter line under the message. */
  description?: string;
  /** One button on the toast. Pressing it also dismisses the toast. */
  action?: ToastAction;
  /** How long the toast stays up. Defaults by tone (`TOAST_DURATION_MS`). */
  durationMs?: number;
  /** Showing a toast under an id that is already up replaces that toast in
   *  place and restarts its timer, e.g. one id for "Saving" then "Saved".
   *  Without one the id is the tone and the message, so the same notice fired
   *  twice is one toast, not two. */
  id?: string;
}

export interface ToastItem {
  id: string;
  tone: ToastTone;
  message: string;
  description?: string;
  action?: ToastAction;
  durationMs: number;
  /** Counts how many times this id has been shown again while it was up. The
   *  viewport restarts the dismiss timer when it changes. */
  revision: number;
}

/** The most toasts on screen at once; a fourth pushes the oldest out. */
export const TOAST_LIMIT = 3;

/** An error is read more slowly than a confirmation, and one with a button
 *  needs time to be reached. */
export const TOAST_DURATION_MS: Record<ToastTone, number> = {
  success: 4000,
  info: 4000,
  error: 7000,
};
const ACTION_MIN_DURATION_MS = 7000;

let items: readonly ToastItem[] = [];
const listeners = new Set<() => void>();

const emit = (): void => {
  for (const listener of listeners) listener();
};

/** For `useSyncExternalStore`. */
export function subscribeToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The toasts on screen, oldest first. The array is replaced, never mutated,
 *  so its identity is the store's snapshot. */
export function getToasts(): readonly ToastItem[] {
  return items;
}

function show(tone: ToastTone, message: string, options: ToastOptions = {}): string {
  const id = options.id ?? `${tone}:${message}`;
  const existing = items.find((item) => item.id === id);
  const fallback = options.action
    ? Math.max(TOAST_DURATION_MS[tone], ACTION_MIN_DURATION_MS)
    : TOAST_DURATION_MS[tone];
  const next: ToastItem = {
    id,
    tone,
    message,
    description: options.description,
    action: options.action,
    durationMs: options.durationMs ?? fallback,
    revision: existing ? existing.revision + 1 : 0,
  };
  items = existing
    ? items.map((item) => (item.id === id ? next : item))
    : [...items, next].slice(-TOAST_LIMIT);
  emit();
  return id;
}

/** Takes one toast down, or every toast when no id is given. */
function dismiss(id?: string): void {
  const next = id === undefined ? [] : items.filter((item) => item.id !== id);
  if (next.length === items.length) return;
  items = next;
  emit();
}

export const toast = {
  /** Something the user asked for worked: "Session saved", "Link copied". */
  success: (message: string, options?: ToastOptions): string => show("success", message, options),
  /** Something failed. Announced to screen readers at once (`role="alert"`). */
  error: (message: string, options?: ToastOptions): string => show("error", message, options),
  /** Anything else worth a passing mention. */
  info: (message: string, options?: ToastOptions): string => show("info", message, options),
  dismiss,
};
