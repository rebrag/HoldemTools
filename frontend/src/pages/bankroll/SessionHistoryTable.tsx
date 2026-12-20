// src/bankroll/SessionHistoryTable.tsx
// The session history, in whichever shape the window has room for: the full
// table (colgroup + header + rows) from 640px wide, and under that a list of
// two-line rows (SessionList), because eight columns in a phone's 340px left
// the date 25px and put the edit chip on top of the profit. Shared between
// the mobile layout and the desktop deck; `theme` only swaps colors.
import React from "react";
import useMediaQuery from "@/hooks/useMediaQuery";
import SessionList from "./SessionList";
import SessionTable, { type SessionTableTheme } from "./SessionTable";
import type { BankrollSession } from "./types";

/** Under Tailwind's `sm`. A window's width, not a touch test: the table needs
 *  the room wherever it is, and the desktop deck (1024px up) never has less. */
const PHONE = "(max-width: 639px)";

interface Props {
  sessions: BankrollSession[];
  onEdit: (session: BankrollSession) => void;
  onDelete: (id: string) => void;
  theme?: SessionTableTheme;
  /** Keep the column headings in view while the rows scroll under them, for a
   *  host that puts the table in a pane of its own. */
  stickyHeader?: boolean;
}

const THEMES = {
  light: {
    table: "w-full table-fixed divide-y divide-gray-200 text-left",
    thead: "bg-gray-50",
    th: "font-semibold text-gray-700 text-center",
  },
  dark: {
    table: "w-full table-fixed divide-y divide-white/10 text-left",
    thead: "bg-white/5",
    th: "font-semibold text-emerald-100/80 text-center",
  },
} as const;

/** The pinned heading's fill: opaque, since rows pass under it. */
const STICKY = {
  light: "sticky top-0 z-10 bg-gray-50",
  dark: "sticky top-0 z-10 bg-slate-950",
} as const;

const SessionHistoryTable: React.FC<Props> = ({
  sessions,
  onEdit,
  onDelete,
  theme = "light",
  stickyHeader = false,
}) => {
  const t = THEMES[theme];
  const phone = useMediaQuery(PHONE);

  if (phone) {
    return (
      <SessionList sessions={sessions} onEdit={onEdit} onDelete={onDelete} theme={theme} />
    );
  }

  return (
    <table className={t.table}>
      <colgroup>
        <col className="w-[12%]" />{/* Date */}
        <col className="w-[18%]" />{/* Location */}
        <col className="w-[14%]" />{/* Blinds */}
        <col className="w-[8%]" />{/* Hours */}
        <col className="w-[12%]" />{/* Buy-in */}
        <col className="w-[12%]" />{/* Cash-out */}
        <col className="w-[14%]" />{/* Profit */}
        <col className="w-[10%]" />{/* Actions */}
      </colgroup>
      <thead className={stickyHeader ? STICKY[theme] : t.thead}>
        <tr>
          <th className={`px-2 py-2 text-[11px] ${t.th}`}>Date</th>
          <th className={`px-2 py-2 text-[11px] ${t.th}`}>Location</th>
          <th className={`px-2 py-2 text-[11px] ${t.th}`}>Blinds</th>
          <th className={`px-1 py-2 text-[11px] ${t.th}`}>Hours</th>
          <th className={`px-2 py-2 text-[10px] ${t.th}`}>Buyin</th>
          <th className={`px-2 py-2 text-[10px] ${t.th}`}>Cashout</th>
          <th className={`px-2 py-2 text-[11px] ${t.th}`}>Profit</th>
          <th className={`px-2 py-2 text-[11px] ${t.th}`}>{/* Actions */}</th>
        </tr>
      </thead>
      <SessionTable
        sessions={sessions}
        onEdit={onEdit}
        onDelete={onDelete}
        theme={theme}
      />
    </table>
  );
};

export default SessionHistoryTable;
