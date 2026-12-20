// src/pages/handhistory/HandDetailPane.tsx
// The selected hand, beside the list, on a desktop. A phone has no room beside
// anything, so there a hand's text opens under its own row (HandRow) and this
// pane is never mounted.
//
// It is the hand as a readout: when and where, what it was, the way into the
// replay, and the text of it with the streets picked out, so a hand can be
// read down the page without leaving the list or opening a tab. It scrolls by
// itself, like every pane of a desktop tool page (see viewportPage.ts).
import React, { useMemo } from "react";
import { Hourglass, Library, Pencil, Play } from "lucide-react";
import { VIEWPORT_SCROLL } from "@/components/layout/viewportPage";
import type { ToolRow } from "./types";

interface Props {
  row: ToolRow;
  /** The day header the hand sits under in the list. */
  day: string;
  /** Its session's label ("Hard Rock Tampa · 2/5 NL"), or "" for none. */
  meta: string;
  replayHref: string | null;
  editHref: string | null;
  solutionHref: string | null;
  /** Where a queued or running solve is followed; shown only without a solution. */
  solvingHref: string | null;
}

/** The serializer's first line, which says nothing about the hand. */
const BOILERPLATE = /^Hand converted by HoldemTools/i;
/** "Pre Flop: (pot: $4) ...", "Flop : ($49, 3 players) 6h 6d 7c". */
const STREET = /^(Pre ?Flop|Flop|Turn|River|Showdown|Summary)\s*:\s*(.*)$/i;
/** "Hero wins $319", "HJ wins the pot". */
const WINS = /\b(wins|collected)\b/i;

type Line =
  | { kind: "blank" }
  | { kind: "street"; name: string; rest: string }
  | { kind: "win" | "aside" | "text"; text: string };

function readLines(clean: string): { title: string; lines: Line[] } {
  const all = clean.split(/\r?\n/);
  while (all.length && (all[0].trim() === "" || BOILERPLATE.test(all[0]))) all.shift();
  // The serializer's own second line names the hand ("$3 NL - Holdem - 8
  // players"). A pasted hand may start on anything, and then the first line it
  // has is still the best name for it.
  const title = all.length ? all.shift()!.trim() : "Hand";
  while (all.length && all[0].trim() === "") all.shift();
  while (all.length && all[all.length - 1].trim() === "") all.pop();
  const lines = all.map<Line>((text) => {
    if (text.trim() === "") return { kind: "blank" };
    const street = STREET.exec(text);
    if (street) return { kind: "street", name: street[1], rest: street[2] };
    if (WINS.test(text)) return { kind: "win", text };
    // Indented lines are asides: the equity a showdown hand had on each street.
    if (/^\s+\(/.test(text)) return { kind: "aside", text: text.trim() };
    return { kind: "text", text };
  });
  return { title, lines };
}

const actionCls =
  "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-semibold transition-colors";

const HandDetailPane: React.FC<Props> = ({ row, day, meta, replayHref, editHref, solutionHref, solvingHref }) => {
  const { title, lines } = useMemo(() => readLines(row.clean), [row.clean]);
  // A new tab, as the row's own buttons open one on a desktop: the list and
  // the selection stay exactly where they are.
  const tab = { target: "_blank", rel: "noopener noreferrer" } as const;

  return (
    <aside
      aria-label="Selected hand"
      data-testid="hand-history-detail"
      className="hidden min-w-0 flex-col overflow-hidden rounded-2xl border border-white/10 bg-slate-900 lg:flex lg:min-h-0 lg:flex-1"
    >
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-white/10 px-4 py-3">
        <div className="min-w-0 flex-1 basis-48">
          <p className="truncate text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            {day}
            {meta && <span className="text-emerald-300/80"> · {meta}</span>}
          </p>
          <h2 className="mt-0.5 truncate text-sm font-semibold tracking-tight text-slate-100">{title}</h2>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {solutionHref ? (
            <a
              href={solutionHref}
              {...tab}
              className={`${actionCls} border-violet-400/40 bg-violet-500/10 text-violet-200 hover:bg-violet-500/20`}
            >
              <Library className="h-3.5 w-3.5" />
              Solution
            </a>
          ) : (
            solvingHref && (
              <a
                href={solvingHref}
                {...tab}
                className={`${actionCls} border-violet-400/40 bg-violet-500/10 text-violet-200 hover:bg-violet-500/20`}
              >
                <Hourglass className="h-3.5 w-3.5" />
                Being solved
              </a>
            )
          )}
          {editHref && (
            <a
              href={editHref}
              {...tab}
              className={`${actionCls} border-white/10 bg-white/5 text-slate-200 hover:bg-white/10`}
            >
              <Pencil className="h-3.5 w-3.5" />
              Edit
            </a>
          )}
          {replayHref && (
            <a
              href={replayHref}
              {...tab}
              className={`${actionCls} border-emerald-400/50 bg-emerald-500 text-white hover:bg-emerald-400`}
            >
              <Play className="h-3.5 w-3.5" fill="currentColor" />
              Open replay
            </a>
          )}
        </div>
      </header>

      {/* The hand's text. A list of lines rather than one <pre>, so a street
          can be a heading; it still copies out as the text it is. */}
      <div
        className={`flex-1 px-4 py-3 font-mono text-xs leading-relaxed text-slate-300 ${VIEWPORT_SCROLL}`}
        data-testid="hand-history-detail-text"
      >
        {lines.map((line, i) =>
          line.kind === "blank" ? (
            <div key={i} className="h-2.5" />
          ) : line.kind === "street" ? (
            <p key={i} className="mt-1 whitespace-pre-wrap border-t border-white/[0.06] pt-2 text-slate-100">
              <span className="mr-2 font-semibold uppercase tracking-wide text-emerald-300">{line.name}</span>
              {line.rest}
            </p>
          ) : (
            <p
              key={i}
              className={`whitespace-pre-wrap ${
                line.kind === "win"
                  ? "font-semibold text-amber-200"
                  : line.kind === "aside"
                    ? "pl-4 text-slate-500"
                    : ""
              }`}
            >
              {line.text}
            </p>
          )
        )}
      </div>
    </aside>
  );
};

export default React.memo(HandDetailPane);
