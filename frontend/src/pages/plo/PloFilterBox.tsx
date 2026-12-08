// src/pages/plo/PloFilterBox.tsx
//
// The search box over the strategy: type "set", "top pair" or "flush draw",
// pick the kind of hand, and the strategy becomes that kind's - how often it
// takes each action, and its own best hands. It is how a PLO player studies a
// spot: nobody learns 178,365 hands, they learn what sets do.
//
// What it offers is what the range report of this decision carries
// (`hand_categories`, `draw_categories`), so every option is a kind of hand
// the range actually holds here, with its share beside it. Picking one asks
// the API nothing: the report already has each category's numbers and hands.
import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { categoryLabel, type FlatCategory } from "@/lib/plo/spot";

export interface ActiveFilter {
  /** The category's `filter_syntax`, which is what the URL carries. */
  syntax: string;
  label: string;
  /** Whether the range here holds any hand of the kind. */
  present: boolean;
}

const GROUP_HEADING: Record<FlatCategory["group"], string> = { made: "Made hands", draw: "Draws" };

const PloFilterBox: React.FC<{
  categories: FlatCategory[];
  filter: ActiveFilter | null;
  onFilter: (syntax: string | null) => void;
  /** Why there is nothing to filter by here, when there is not. */
  unavailable?: string | null;
  className?: string;
}> = ({ categories, filter, onFilter, unavailable = null, className = "" }) => {
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  const matches = useMemo(() => {
    const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return categories;
    return categories.filter((c) => {
      const haystack = `${c.label} ${c.row.filter_syntax}`.toLowerCase();
      return words.every((w) => haystack.includes(w));
    });
  }, [categories, text]);
  useEffect(() => setCursor(0), [text, open]);

  const pick = (syntax: string) => {
    onFilter(syntax);
    setText("");
    setOpen(false);
    inputRef.current?.blur();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      setOpen(false);
      setText("");
      inputRef.current?.blur();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      const n = matches.length;
      if (n > 0) setCursor((c) => (c + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
    } else if (e.key === "Enter" && open && matches[cursor]) {
      e.preventDefault();
      pick(matches[cursor].row.filter_syntax);
    } else if (e.key === "Backspace" && text === "" && filter) {
      onFilter(null);
    }
  };

  const disabled = categories.length === 0;
  return (
    <div className={`relative min-w-0 ${className}`} data-testid="plo-filter">
      <div
        className={`flex h-8 items-center gap-1.5 rounded-lg border bg-slate-950/50 pl-2 pr-1 transition-colors focus-within:border-emerald-400/60 ${
          filter ? "border-emerald-400/40" : "border-white/10"
        } ${disabled ? "opacity-60" : ""}`}
      >
        <Search className="h-3.5 w-3.5 flex-shrink-0 text-slate-400" aria-hidden />
        {filter && (
          <span
            className={`inline-flex max-w-[60%] flex-shrink-0 items-center gap-1 rounded-md py-0.5 pl-2 pr-1 text-xs font-semibold ${
              filter.present ? "bg-emerald-400/20 text-emerald-100" : "bg-amber-400/15 text-amber-100"
            }`}
            data-testid="plo-filter-chip"
            data-syntax={filter.syntax}
          >
            <span className="truncate">{filter.label}</span>
            <button
              type="button"
              onClick={() => onFilter(null)}
              aria-label={`Clear the ${filter.label} filter`}
              title="Show the whole range again"
              className="inline-flex h-4 w-4 flex-shrink-0 items-center justify-center rounded transition-colors hover:bg-white/15 active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
              data-testid="plo-filter-clear"
            >
              <X className="h-3 w-3" aria-hidden />
            </button>
          </span>
        )}
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={open && !disabled}
          aria-controls={listId}
          aria-activedescendant={open && matches[cursor] ? `${listId}-${cursor}` : undefined}
          aria-autocomplete="list"
          aria-label="Filter the strategy by kind of hand"
          disabled={disabled}
          value={text}
          placeholder={
            disabled ? "No hand types here" : filter ? "Change filter" : "Filter: set, top pair, flush draw"
          }
          title={disabled ? (unavailable ?? undefined) : "Show how one kind of hand is played"}
          onChange={(e) => {
            setText(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
          className="h-full min-w-0 flex-1 bg-transparent text-[13px] text-slate-100 placeholder:text-slate-500 focus:outline-none disabled:cursor-not-allowed"
          data-testid="plo-filter-input"
        />
      </div>
      {open && !disabled && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Kinds of hand in this range"
          className="absolute left-0 top-full z-30 mt-1 max-h-[min(22rem,60vh)] w-full min-w-[16rem] overflow-y-auto rounded-lg border border-white/15 bg-slate-900 py-1 shadow-xl shadow-black/50 [scrollbar-width:thin]"
          /* A press on the list must not blur the input before the click lands. */
          onMouseDown={(e) => e.preventDefault()}
          data-testid="plo-filter-options"
        >
          {matches.length === 0 && (
            <li className="px-3 py-2 text-xs text-slate-400" data-testid="plo-filter-none">
              No kind of hand in this range matches "{text.trim()}".
            </li>
          )}
          {matches.map((c, i) => {
            const heading = i === 0 || matches[i - 1].group !== c.group ? GROUP_HEADING[c.group] : null;
            const active = filter?.syntax === c.row.filter_syntax;
            return (
              <React.Fragment key={`${c.group}:${c.row.name}`}>
                {heading && (
                  <li role="presentation" className="px-3 pb-0.5 pt-1.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                    {heading}
                  </li>
                )}
                <li
                  role="option"
                  id={`${listId}-${i}`}
                  aria-selected={i === cursor}
                  onMouseEnter={() => setCursor(i)}
                  onClick={() => pick(c.row.filter_syntax)}
                  className={`flex cursor-pointer items-center justify-between gap-3 py-1 pr-3 text-[13px] ${
                    c.depth > 0 && !text.trim() ? "pl-7" : "pl-3"
                  } ${i === cursor ? "bg-white/10 text-white" : "text-slate-200"} ${active ? "font-semibold text-emerald-200" : ""}`}
                  data-testid="plo-filter-option"
                  data-syntax={c.row.filter_syntax}
                >
                  <span className="truncate">{text.trim() ? c.label : categoryLabel(c.row.name)}</span>
                  <span className="flex-shrink-0 tabular-nums text-xs text-slate-400">
                    {(c.row.range_ratio * 100).toFixed(1)}%
                  </span>
                </li>
              </React.Fragment>
            );
          })}
        </ul>
      )}
    </div>
  );
};

export default PloFilterBox;
