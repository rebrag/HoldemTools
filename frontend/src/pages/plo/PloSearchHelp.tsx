// src/pages/plo/PloSearchHelp.tsx
//
// "Operators & macros": the reference the search box opens. Every piece of the
// hand search with what it means and an example, searchable, grouped the way
// GTO Wizard's panel groups its own (lib/plo/handSearchHelp.ts has the rows).
// A click on a row writes it into the search box.
//
// A hand-type word needs a solve that carries it: `words` is the list this
// decision's range reads, and a word outside it is shown off with the reason.
import React, { useMemo, useState } from "react";
import { CornerDownLeft, Search, X } from "lucide-react";
import { HELP_GROUPS, HELP_ROWS, helpMatches, type HelpGroup, type HelpRow } from "@/lib/plo/handSearchHelp";

const PloSearchHelp: React.FC<{
  /** The hand-type words this decision can be searched by; null while that is
   *  not known, and empty where there are none. */
  words: string[] | null;
  /** Said of a hand-type word that is not in `words`. */
  wordsUnavailable: string | null;
  onInsert: (token: string) => void;
  onClose: () => void;
  className?: string;
}> = ({ words, wordsUnavailable, onInsert, onClose, className = "" }) => {
  const [text, setText] = useState("");
  const [group, setGroup] = useState<HelpGroup | null>(null);
  const known = useMemo(() => (words ? new Set(words) : null), [words]);
  const rows = useMemo(
    () => helpMatches(HELP_ROWS, text).filter((row) => !group || row.group === group),
    [text, group]
  );
  const off = (row: HelpRow): boolean => !!row.word && !!known && !known.has(row.word);

  return (
    <aside
      className={`flex min-h-0 flex-col overflow-hidden rounded-xl border border-white/15 bg-slate-900 shadow-2xl shadow-black/60 ${className}`}
      aria-label="Operators and macros"
      data-testid="plo-search-help"
    >
      <header className="flex flex-shrink-0 items-center justify-between gap-2 border-b border-white/10 px-3 py-2">
        <h3 className="text-sm font-semibold text-slate-100">Operators &amp; macros</h3>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close the reference"
          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-white/10 hover:text-white active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
          data-testid="plo-search-help-close"
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      </header>
      <div className="flex-shrink-0 space-y-2 px-3 py-2">
        <label className="flex h-8 items-center gap-1.5 rounded-lg border border-white/10 bg-slate-950/50 px-2 focus-within:border-emerald-400/60">
          <Search className="h-3.5 w-3.5 flex-shrink-0 text-slate-400" aria-hidden />
          <input
            type="text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Find: suited, wrap, pair…"
            aria-label="Search the reference"
            className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-slate-100 placeholder:text-slate-500 focus:outline-none"
            data-testid="plo-search-help-input"
          />
        </label>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Show one group">
          {HELP_GROUPS.map((g) => {
            const on = group === g.id;
            return (
              <button
                key={g.id}
                type="button"
                aria-pressed={on}
                onClick={() => setGroup(on ? null : g.id)}
                className={`rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${
                  on
                    ? "border-emerald-400/60 bg-emerald-400/15 text-emerald-100"
                    : "border-white/10 text-slate-300 hover:border-white/25 hover:text-white"
                }`}
                data-testid="plo-search-help-group"
                data-group={g.id}
              >
                {g.label}
              </button>
            );
          })}
        </div>
      </div>
      <ul className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2 [scrollbar-width:thin]">
        {rows.length === 0 && <li className="px-2 py-3 text-xs text-slate-400">Nothing in the reference matches.</li>}
        {rows.map((row, i) => {
          const heading = !group && (i === 0 || rows[i - 1].group !== row.group);
          const disabled = off(row);
          const body = (
            <>
              <code
                className={`mt-px w-[4.75rem] flex-shrink-0 font-mono text-[12px] font-semibold ${
                  disabled ? "text-slate-500" : "text-emerald-200"
                }`}
              >
                {row.show}
              </code>
              <span className="min-w-0 flex-1">
                <span className={`block text-[12px] leading-snug ${disabled ? "text-slate-500" : "text-slate-200"}`}>
                  {row.text}
                </span>
                {row.example && !disabled && (
                  <span className="mt-0.5 block text-[11px] leading-snug text-slate-400">{row.example}</span>
                )}
                {disabled && wordsUnavailable && (
                  <span className="mt-0.5 block text-[11px] leading-snug text-amber-200/80">{wordsUnavailable}</span>
                )}
              </span>
            </>
          );
          return (
            <React.Fragment key={`${row.group}:${row.show}`}>
              {heading && (
                <li role="presentation" className="px-2 pb-1 pt-2.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                  {HELP_GROUPS.find((g) => g.id === row.group)?.label}
                </li>
              )}
              <li>
                {row.token && !disabled ? (
                  <button
                    type="button"
                    onClick={() => onInsert(row.token as string)}
                    title={`Add ${row.token} to the search`}
                    className="group flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-white/[0.07] active:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60"
                    data-testid="plo-search-help-row"
                    data-token={row.token}
                  >
                    {body}
                    <CornerDownLeft
                      className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-slate-500 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
                      aria-hidden
                    />
                  </button>
                ) : (
                  <div
                    className="flex items-start gap-2 px-2 py-1.5"
                    data-testid="plo-search-help-row"
                    data-off={disabled ? "yes" : undefined}
                  >
                    {body}
                  </div>
                )}
              </li>
            </React.Fragment>
          );
        })}
      </ul>
    </aside>
  );
};

export default PloSearchHelp;
