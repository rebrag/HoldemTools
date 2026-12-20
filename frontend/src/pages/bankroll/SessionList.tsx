// src/pages/bankroll/SessionList.tsx
// The session history on a phone: one two-line row a session, in place of the
// table's eight columns, which do not fit 340px at a size anyone can read.
//
//   12/15/26  Hard Rock Tampa              +$1,500   [bin]
//   2/5 NL · $700 → $2,200                 5:24 hrs
//
// The figures the page is for, the result and the hours, are a right-aligned
// column of their own so they can be run down with the eye; the date leads
// the row, and only the location may be cut short. Everything left of the bin
// is one button that opens the session to edit, so the row is the tap target
// and needs no pencil; the bin is its own button, the row's full height.
import React, { useMemo } from "react";
import {
  NO_SESSIONS_TEXT,
  newestFirst,
  sessionDate,
  sessionHours,
  signedDollars,
  wholeDollars,
} from "./sessionRow";
import type { SessionTableTheme } from "./SessionTable";
import type { BankrollSession } from "./types";

interface Props {
  sessions: BankrollSession[];
  onEdit: (session: BankrollSession) => void;
  onDelete: (id: string) => void;
  theme?: SessionTableTheme;
}

const THEMES = {
  light: {
    list: "divide-y divide-gray-100 bg-white",
    empty: "px-3 py-3 text-center text-sm text-gray-500 bg-white",
    edit: "hover:bg-emerald-50/60 active:bg-emerald-50 focus-visible:ring-emerald-500",
    date: "text-gray-900",
    location: "text-gray-600",
    detail: "text-gray-500",
    hours: "text-gray-600",
    profitPos: "text-emerald-600",
    profitNeg: "text-rose-600",
    profitZero: "text-slate-700",
    remove: "focus-visible:ring-rose-500",
    removeChip:
      "border-rose-300/70 bg-white text-rose-600 group-hover:bg-rose-50 group-active:bg-rose-100",
  },
  dark: {
    list: "divide-y divide-white/5",
    empty: "px-3 py-3 text-center text-sm text-emerald-100/70",
    edit: "hover:bg-white/5 active:bg-white/10 focus-visible:ring-emerald-300",
    date: "text-emerald-50",
    location: "text-emerald-100/75",
    detail: "text-emerald-100/60",
    hours: "text-emerald-100/75",
    profitPos: "text-emerald-300",
    profitNeg: "text-rose-300",
    profitZero: "text-emerald-50/80",
    remove: "focus-visible:ring-rose-300",
    removeChip:
      "border-rose-300/30 bg-white/5 text-rose-300 group-hover:bg-rose-400/20 group-active:bg-rose-400/30",
  },
} as const;

/* The second line's facts, a dot between them. Each fact carries its dot in
   the padding on its left and the row is pulled left by that padding, so the
   first fact of a line has its dot outside the clipped box: when a long line
   wraps (a five-figure result beside five-figure buy-in, at 360px), neither
   line starts or ends on a stray dot. */
const DETAIL_ITEMS = "-ml-3 flex flex-wrap";
const DETAIL_ITEM =
  "relative pl-3 before:absolute before:left-0 before:w-3 before:text-center before:content-['·']";

/** A session read aloud: the row is one button, so it says all of itself. */
function spokenLabel(parts: Array<string | null>): string {
  return parts.filter(Boolean).join(", ");
}

// Memoized for the reason SessionTable is: the parent re-renders on every
// modal keystroke and on the live session's ticker, and a list of every
// session should only re-render when the sessions change.
const SessionList: React.FC<Props> = ({ sessions, onEdit, onDelete, theme = "light" }) => {
  const t = THEMES[theme];
  const ordered = useMemo(() => newestFirst(sessions), [sessions]);

  if (!sessions.length) {
    return <p className={t.empty}>{NO_SESSIONS_TEXT}</p>;
  }

  return (
    <ul className={t.list} data-testid="session-list">
      {ordered.map((s) => {
        const date = sessionDate(s.start);
        const hours = sessionHours(s.hours);
        const profit = s.profit ?? 0;
        const profitText = signedDollars(profit);
        const buyIn = wholeDollars(s.buyIn);
        const cashOut = wholeDollars(s.cashOut);
        const location = s.location?.trim() || null;
        const blinds = s.blinds?.trim() || null;
        // Bought in for, then left with: an arrow needs no heading over it.
        // One of the two alone is named, since an arrow from nothing says nothing.
        const money =
          buyIn && cashOut
            ? `${buyIn} \u2192 ${cashOut}`
            : buyIn
            ? `${buyIn} in`
            : cashOut
            ? `${cashOut} out`
            : null;
        const profitColor =
          profit > 0 ? t.profitPos : profit < 0 ? t.profitNeg : t.profitZero;

        return (
          <li key={s.id} className="flex items-stretch" data-testid="session-row">
            <button
              type="button"
              onClick={() => onEdit(s)}
              data-testid="session-edit"
              aria-label={spokenLabel([
                `Edit session${date ? ` of ${date}` : ""}`,
                location,
                blinds,
                hours && `${hours} hours`,
                `result ${profitText}`,
                buyIn && `buy-in ${buyIn}`,
                cashOut && `cash-out ${cashOut}`,
              ])}
              className={`flex min-w-0 flex-1 items-center gap-3 py-2 pl-3 pr-1 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset ${t.edit}`}
            >
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2 text-[13px] leading-5">
                  <span
                    data-testid="session-date"
                    className={`min-w-[7.5ch] shrink-0 font-semibold tabular-nums ${t.date}`}
                  >
                    {date ?? "No date"}
                  </span>
                  {location && (
                    <span data-testid="session-location" className={`min-w-0 truncate ${t.location}`}>
                      {location}
                    </span>
                  )}
                </span>
                {(blinds || money) && (
                  <span
                    data-testid="session-detail"
                    className={`block overflow-hidden text-[11px] leading-4 ${t.detail}`}
                  >
                    <span className={DETAIL_ITEMS}>
                      {blinds && (
                        <span data-testid="session-blinds" className={DETAIL_ITEM}>
                          {blinds}
                        </span>
                      )}
                      {money && (
                        <span
                          data-testid="session-money"
                          className={`whitespace-nowrap tabular-nums ${DETAIL_ITEM}`}
                        >
                          {money}
                        </span>
                      )}
                    </span>
                  </span>
                )}
              </span>

              <span className="shrink-0 text-right tabular-nums">
                <span
                  data-testid="session-profit"
                  className={`block text-sm font-semibold leading-5 ${profitColor}`}
                >
                  {profitText}
                </span>
                {hours && (
                  <span data-testid="session-hours" className={`block text-[11px] leading-4 ${t.hours}`}>
                    {hours} hrs
                  </span>
                )}
              </span>
            </button>

            <button
              type="button"
              onClick={() => onDelete(s.id)}
              data-testid="session-delete"
              aria-label={`Delete session${date ? ` of ${date}` : ""}`}
              className={`group flex w-11 shrink-0 items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset ${t.remove}`}
            >
              <span
                className={`inline-flex h-7 w-7 items-center justify-center rounded-full border transition-colors ${t.removeChip}`}
              >
                <svg viewBox="0 0 20 20" className="h-3.5 w-3.5" aria-hidden="true">
                  <path
                    d="M7 2h6l.75 1H17v2h-1v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5H3V3h3.25L7 2zm1 5v7h2V7H8zm4 0v7h2V7h-2z"
                    fill="currentColor"
                  />
                </svg>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
};

export default React.memo(SessionList);
