// src/pages/plo/PloFilterBox.tsx
//
// The search box over the strategy. Type a hand search - `AKT` for an ace, a
// king and a ten, `AA:$ds` for double-suited aces, `>SET` for a set or better
// - and the strategy becomes those hands': how often they take each action,
// and which of them do. It is GTO Wizard's "Search" above its hands, in its
// own language (lib/plo/handSearch.ts), so a search learned there reads here.
//
// It applies as it is typed, a moment after the last key. A search that
// cannot be read never replaces the one that is on: the box says what is wrong
// and the strategy keeps showing the last search, as theirs does.
//
// Under the box, while it has the focus: the searches run last on this
// browser, and the kinds of hand the range holds here (the range report's
// `hand_categories` and `draw_categories`) with their shares, narrowed by what
// is typed - "top pair" finds Top Pair, and picking it writes `TP`. The "?"
// opens the reference of every operator and word (PloSearchHelp).
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { CircleHelp, History, Search, X } from "lucide-react";
import { searchSyntaxError } from "@/lib/plo/handSearch";
import { readHistory, remember } from "@/lib/plo/handSearchHelp";
import { categoryLabel, type FlatCategory } from "@/lib/plo/spot";
import LoadingIndicator from "@/components/LoadingIndicator";
import PloSearchHelp from "./PloSearchHelp";

/** The search the strategy is narrowed to. */
export interface ActiveFilter {
  /** The search as typed, which is what the URL carries. */
  syntax: string;
  /** The kind of hand when the search is exactly one ("Set: Top Set"), else
   *  the search itself. */
  label: string;
  named: boolean;
  /** Whether the range here holds any hand of it. */
  present: boolean;
  /** Run over the whole range; false where only a hand type's own listing was
   *  to be had (a solve published without the range), which has no longer form. */
  exact: boolean;
  /** Combos the search matched, and the range's, when known. */
  combos: number | null;
  total: number | null;
}

/** Something to say under the box: a search this solve cannot run ("error"),
 *  or one it can only half run ("note"). */
export interface SearchProblem {
  tone: "error" | "note";
  text: string;
}

export interface PloFilterBoxProps {
  /** The search that is on, from the URL. */
  query: string | null;
  onFilter: (query: string | null) => void;
  /** The kinds of hand the range holds here. */
  categories: FlatCategory[];
  /** The kind of hand `query` is, when it is exactly one. */
  name: string | null;
  problem: SearchProblem | null;
  /** The search is on its way: the range is loading. */
  busy: boolean;
  /** The hand-type words this decision can be searched by; null while that is
   *  not known. */
  words: string[] | null;
  wordsUnavailable: string | null;
  /** The box was focused: the page may fetch what a search will need. */
  onTouch?: () => void;
  className?: string;
}

/** How long after the last key a search is applied. */
const APPLY_AFTER_MS = 300;
/** A search that has stood this long is one worth offering again. */
const REMEMBER_AFTER_MS = 1500;
const RECENT_SHOWN = 5;

const GROUP_HEADING: Record<FlatCategory["group"], string> = { made: "Made hands", draw: "Draws" };

type Option =
  | { kind: "recent"; query: string }
  | { kind: "category"; category: FlatCategory };

const optionQuery = (o: Option): string => (o.kind === "recent" ? o.query : o.category.row.filter_syntax);

const PloFilterBox: React.FC<PloFilterBoxProps> = ({
  query,
  onFilter,
  categories,
  name,
  problem,
  busy,
  words,
  wordsUnavailable,
  onTouch,
  className = "",
}) => {
  const [text, setText] = useState(query ?? "");
  const [syntaxError, setSyntaxError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const [cursor, setCursor] = useState(-1);
  const [history, setHistory] = useState<string[]>(readHistory);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const timer = useRef<number | null>(null);
  /* The search this box last knew to be on: a change of `query` that is not
     this one came from somewhere else (a hand type's row, a link) and replaces
     what is typed. */
  const applied = useRef(query ?? "");
  const listId = useId();

  useEffect(() => {
    const next = query ?? "";
    if (next === applied.current) return;
    applied.current = next;
    setText(next);
    setSyntaxError(null);
  }, [query]);
  useEffect(
    () => () => {
      if (timer.current != null) window.clearTimeout(timer.current);
    },
    []
  );

  const apply = useCallback(
    (raw: string) => {
      if (timer.current != null) window.clearTimeout(timer.current);
      timer.current = null;
      const next = raw.trim();
      const wrong = next ? searchSyntaxError(next) : null;
      setSyntaxError(wrong);
      if (wrong || next === applied.current) return;
      applied.current = next;
      onFilter(next || null);
    },
    [onFilter]
  );

  const type = (value: string) => {
    setText(value);
    if (timer.current != null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => apply(value), APPLY_AFTER_MS);
  };

  const put = (value: string) => {
    setText(value);
    apply(value);
  };

  /* A search that stays on, and reads, is remembered. */
  useEffect(() => {
    if (!query || problem?.tone === "error") return;
    const id = window.setTimeout(() => setHistory(remember(query)), REMEMBER_AFTER_MS);
    return () => window.clearTimeout(id);
  }, [query, problem]);

  /* What the list offers: with nothing typed, the last searches and every kind
     of hand in the range; with something typed, the ones it finds by name. */
  const typed = text.trim();
  const options = useMemo<Option[]>(() => {
    const wordsTyped = typed.toLowerCase().split(/\s+/).filter(Boolean);
    const found =
      wordsTyped.length === 0
        ? categories
        : categories.filter((c) => {
            const haystack = `${c.label} ${c.row.filter_syntax}`.toLowerCase();
            return wordsTyped.every((w) => haystack.includes(w));
          });
    const recent = history
      .filter((q) => q !== typed && (wordsTyped.length === 0 || q.toLowerCase().startsWith(typed.toLowerCase())))
      .slice(0, RECENT_SHOWN);
    return [
      ...recent.map((q): Option => ({ kind: "recent", query: q })),
      // The kind the box already holds is not a suggestion.
      ...found.filter((c) => c.row.filter_syntax !== typed).map((c): Option => ({ kind: "category", category: c })),
    ];
  }, [categories, history, typed]);
  useEffect(() => setCursor(-1), [typed, open]);

  /* A kind of hand from the list is a search whatever it is written as: a
     solve published by an older engine names its kinds in codes this page's
     grammar does not read (`ND`, `=NFD`), and they still select the kind's own
     listing. So a pick is applied as it stands, not checked as typing is. */
  const pick = (o: Option) => {
    const value = optionQuery(o);
    if (o.kind === "recent") {
      put(value);
    } else {
      if (timer.current != null) window.clearTimeout(timer.current);
      timer.current = null;
      setText(value);
      setSyntaxError(null);
      if (value !== applied.current) {
        applied.current = value;
        onFilter(value);
      }
    }
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      if (open || help) {
        setOpen(false);
        setHelp(false);
      } else {
        inputRef.current?.blur();
      }
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      const n = options.length;
      if (n > 0) setCursor((c) => (e.key === "ArrowDown" ? (c + 1) % n : (c <= 0 ? n : c) - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      // A kind's name is not a search: Enter on "top pair" takes the kind found.
      const byName = typed && searchSyntaxError(typed) ? options.find((o) => o.kind === "category") : undefined;
      if (open && cursor >= 0 && options[cursor]) pick(options[cursor]);
      else if (open && byName) pick(byName);
      else apply(text);
    }
  };

  /* The reference closes on a press anywhere else. */
  useEffect(() => {
    if (!help) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setHelp(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [help]);

  // What a kind's name is typed as ("top pair") is not a search, and says so
  // only once the list that offers it has gone.
  const named = options.some((o) => o.kind === "category");
  const wrong = syntaxError && !(open && named) ? syntaxError : null;
  const said: SearchProblem | null = wrong
    ? { tone: "error", text: wrong }
    : !syntaxError && typed === (query ?? "")
    ? problem
    : null;
  const showList = open && !help && options.length > 0;
  const tone =
    said?.tone === "error"
      ? "border-rose-400/70"
      : `focus-within:border-emerald-400/60 ${query ? "border-emerald-400/40" : "border-white/10"}`;

  return (
    <div ref={rootRef} className={`relative min-w-0 ${className}`} data-testid="plo-filter">
      <div
        className={`@container flex h-8 items-center gap-1.5 rounded-lg border bg-slate-950/50 pl-2 pr-1 transition-colors ${tone}`}
      >
        {busy ? (
          <LoadingIndicator variant="ring" size={14} className="flex-shrink-0 text-emerald-300" />
        ) : (
          <Search className="h-3.5 w-3.5 flex-shrink-0 text-slate-400" aria-hidden />
        )}
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={showList}
          aria-controls={listId}
          aria-activedescendant={showList && cursor >= 0 ? `${listId}-${cursor}` : undefined}
          aria-autocomplete="list"
          aria-label="Search the strategy by hand"
          aria-invalid={said?.tone === "error" || undefined}
          value={text}
          maxLength={120}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          placeholder="Search: AKT, AA:$ds, >SET"
          title="Show how some hands are played: AKT, AA:$ds, >SET. The ? lists every operator."
          onChange={(e) => {
            type(e.target.value);
            setOpen(true);
          }}
          onFocus={() => {
            setOpen(true);
            onTouch?.();
          }}
          onBlur={() => {
            setOpen(false);
            // Leaving the box is a decision about what is in it.
            if (text.trim() !== applied.current) apply(text);
          }}
          onKeyDown={onKeyDown}
          className="h-full min-w-0 flex-1 bg-transparent font-mono text-[13px] text-slate-100 placeholder:font-sans placeholder:text-slate-500 focus:outline-none"
          data-testid="plo-filter-input"
        />
        {name && typed === query && (
          <span
            className="hidden max-w-[45%] flex-shrink truncate rounded bg-emerald-400/15 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-100 @[13rem]:inline"
            data-testid="plo-filter-chip"
            data-syntax={query}
          >
            {name}
          </span>
        )}
        {text !== "" && (
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              put("");
              inputRef.current?.focus();
            }}
            aria-label="Clear the search"
            title="Show the whole range again"
            className="inline-flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-white/10 hover:text-white active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            data-testid="plo-filter-clear"
          >
            <X className="h-3.5 w-3.5" aria-hidden />
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            setHelp((h) => !h);
            setOpen(false);
          }}
          aria-label="Operators and macros"
          aria-expanded={help}
          title="Operators & macros: everything a search can say"
          className={`inline-flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md transition-colors active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${
            help ? "bg-emerald-400/20 text-emerald-100" : "text-slate-400 hover:bg-white/10 hover:text-white"
          }`}
          data-testid="plo-filter-help"
        >
          <CircleHelp className="h-4 w-4" aria-hidden />
        </button>
      </div>

      {said && !help && (
        <div
          role={said.tone === "error" ? "alert" : "status"}
          className={`absolute left-0 top-full z-30 mt-1 w-full min-w-[17rem] rounded-lg border bg-slate-900 px-3 py-2 text-xs leading-snug shadow-xl shadow-black/50 ${
            said.tone === "error" ? "border-rose-400/40 text-rose-100" : "border-amber-300/30 text-amber-100"
          } ${showList ? "hidden" : ""}`}
          data-testid="plo-filter-problem"
          data-tone={said.tone}
        >
          <p>
            {/[.!?]$/.test(said.text) ? said.text : `${said.text}.`}
            {wrong && applied.current ? " Showing your last search." : ""}
          </p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => put("")}
              className="rounded-md border border-white/15 px-2 py-0.5 font-semibold text-slate-100 transition-colors hover:border-white/40 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
              data-testid="plo-filter-problem-clear"
            >
              Clear search
            </button>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setHelp(true);
                setOpen(false);
              }}
              className="rounded-md border border-white/15 px-2 py-0.5 font-semibold text-slate-100 transition-colors hover:border-white/40 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              Operators &amp; macros
            </button>
          </div>
        </div>
      )}

      {showList && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Recent searches and the kinds of hand in this range"
          className="absolute left-0 top-full z-30 mt-1 max-h-[min(22rem,60vh)] w-full min-w-[17rem] overflow-y-auto rounded-lg border border-white/15 bg-slate-900 py-1 shadow-xl shadow-black/50 [scrollbar-width:thin]"
          /* A press on the list must not blur the input before the click lands. */
          onMouseDown={(e) => e.preventDefault()}
          data-testid="plo-filter-options"
        >
          {options.map((o, i) => {
            const before = options[i - 1];
            const heading =
              o.kind === "recent"
                ? i === 0
                  ? "Recent"
                  : null
                : before?.kind !== "category" || before.category.group !== o.category.group
                ? GROUP_HEADING[o.category.group]
                : null;
            const value = optionQuery(o);
            return (
              <React.Fragment key={`${o.kind}:${o.kind === "recent" ? o.query : `${o.category.group}:${o.category.row.name}`}`}>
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
                  onClick={() => pick(o)}
                  className={`flex cursor-pointer items-center gap-2 py-1 pr-3 text-[13px] ${
                    o.kind === "category" && o.category.depth > 0 && !typed ? "pl-7" : "pl-3"
                  } ${i === cursor ? "bg-white/10 text-white" : "text-slate-200"}`}
                  data-testid={o.kind === "recent" ? "plo-filter-recent" : "plo-filter-option"}
                  data-syntax={value}
                >
                  {o.kind === "recent" ? (
                    <>
                      <History className="h-3.5 w-3.5 flex-shrink-0 text-slate-500" aria-hidden />
                      <span className="min-w-0 flex-1 truncate font-mono">{o.query}</span>
                    </>
                  ) : (
                    <>
                      <span className="min-w-0 flex-1 truncate">
                        {typed ? o.category.label : categoryLabel(o.category.row.name)}
                      </span>
                      <code className="flex-shrink-0 font-mono text-[11px] text-slate-500">{value}</code>
                      <span className="w-11 flex-shrink-0 text-right text-xs tabular-nums text-slate-400">
                        {(o.category.row.range_ratio * 100).toFixed(1)}%
                      </span>
                    </>
                  )}
                </li>
              </React.Fragment>
            );
          })}
        </ul>
      )}

      {help && (
        <PloSearchHelp
          words={words}
          wordsUnavailable={wordsUnavailable}
          onInsert={(token) => {
            // After a word that would run into it, a new word starts a new part.
            const joined = /[A-Za-z0-9\]]$/.test(text) && /^[A-Za-z0-9$]/.test(token) ? `${text}:${token}` : `${text}${token}`;
            put(joined);
          }}
          onClose={() => setHelp(false)}
          className="absolute left-0 top-full z-40 mt-1 h-[min(34rem,70vh)] w-[27rem] max-w-[calc(100vw-2.5rem)]"
        />
      )}
    </div>
  );
};

export default PloFilterBox;
