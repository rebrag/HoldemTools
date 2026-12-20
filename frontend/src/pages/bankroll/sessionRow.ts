// src/pages/bankroll/sessionRow.ts
// What one session says in the session history, whichever layout draws it:
// the table (SessionTable) and the phone's list (SessionList) read the same
// order and the same strings from here, so they cannot disagree.
import { formatHours, formatMoney } from "./utils";
import type { BankrollSession } from "./types";

export const NO_SESSIONS_TEXT = "No sessions yet. Add one above to get started.";

const startTime = (s: BankrollSession): number => {
  const t = s.start ? new Date(s.start).getTime() : 0;
  return Number.isNaN(t) ? 0 : t;
};

/** A copy, newest session first; one with no start sorts last. */
export function newestFirst(sessions: BankrollSession[]): BankrollSession[] {
  return [...sessions].sort((a, b) => startTime(b) - startTime(a));
}

/**
 * The day a session started, in the reader's own format with a two-digit
 * year ("12/15/26"). Null when the session has no start.
 *
 * Two digits because the table's date column is an eighth of its width: in
 * the desktop deck's card at 1024px "12/15/2026" was cut to "12/15/20...".
 */
export function sessionDate(start: string | null): string | null {
  if (!start) return null;
  const date = new Date(start);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString(undefined, {
    year: "2-digit",
    month: "numeric",
    day: "numeric",
  });
}

/** "$1,500": an amount put on or taken off the table, to the dollar. */
export function wholeDollars(amount: number | null | undefined): string | null {
  if (amount == null) return null;
  return `$${Math.round(amount).toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
}

/** "+$1,500", "-$300", "$0": a result with its sign in front of the dollar,
 *  as the page's stat tiles write theirs. */
export function signedDollars(amount: number | null | undefined): string {
  const value = amount ?? 0;
  if (value > 0) return `+$${formatMoney(value)}`;
  if (value < 0) return `-$${formatMoney(-value)}`;
  return "$0";
}

/** "5:24", or null for a session with no time on it. */
export function sessionHours(hours: number | null | undefined): string | null {
  if (hours == null || !Number.isFinite(hours) || hours <= 0) return null;
  return formatHours(hours);
}
