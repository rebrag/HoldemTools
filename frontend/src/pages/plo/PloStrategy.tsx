// src/pages/plo/PloStrategy.tsx
//
// The strategy at one decision. On a desktop it is the layout PLO players know
// from GTO Wizard: one column per action, headed by how often it is taken, with
// that action's hands listed under it and each list scrolling on its own, so
// the page itself never does. On a phone there is no room for columns: the
// actions are tiles, and one tile's hands are listed at a time.
//
// Both draw the same rows from the same document (`action_solutions`), which
// holds the top `limit` hands of every action already - no column asks for
// anything the page has not been sent.
//
// A search (`AKT`, `AA:$ds`, `>SET`, or one kind of hand from the list)
// changes what the columns show, not their shape: the page hands this
// component the actions already narrowed (`searchSolutions`, or
// `filterSolutions` where a solve has no whole range to search), and it prints
// their `filtered_*` numbers where it would print the whole range's.
//
// A heading of the hands table explains its column on hover and sorts by it on
// a click (PloColumnHeading, lib/plo/handOrder.ts). The order is one for every
// action's list, and the page hands the hands over already in it.
import React from "react";
import { ChevronRight, Play } from "lucide-react";
import {
  actionLabel,
  actionPotShare,
  canFollow,
  fixed,
  percent,
  shortCount,
  signed,
  whyNotFollow,
  type ActionSolution,
  type SolutionHand,
  type SpotAction,
} from "@/lib/plo/spot";
import type { HandOrder, SortField } from "@/lib/plo/handOrder";
import ColumnHeading from "./PloColumnHeading";
import PloFilterBox, { type ActiveFilter, type PloFilterBoxProps } from "./PloFilterBox";
import { HEADING, HandTiles, PANEL, SplitBar, SuitLegend } from "./ploParts";
import { colorOf } from "./ploLayout";

/** Rows asked for per action: GTO Wizard's own default, and the API's ceiling. */
export const HAND_LIMIT = 200;
export const HAND_LIMIT_MORE = 1000;

/** What following an action does, as its button says it. */
const followLabel = (action: SpotAction, nextStreet: string): string =>
  !canFollow(action)
    ? action.is_showdown
      ? "Showdown"
      : "Hand over"
    : action.next_street
    ? `Deal the ${nextStreet}`
    : "Play this";

const followTitle = (action: SpotAction, nextStreet: string): string =>
  whyNotFollow(action) ??
  (action.next_street
    ? `Pick the ${nextStreet} card and see how it is played after this`
    : `See ${action.next_position ?? "the next seat"}'s decision after this`);

/** How often the action is taken, and by how many combos: the filter's own
 *  numbers under a filter, the whole range's without one. */
const shownFrequency = (s: ActionSolution, filter: ActiveFilter | null): number =>
  filter ? s.filtered_frequency : s.overall_frequency;
const shownCombos = (s: ActionSolution, filter: ActiveFilter | null): number =>
  filter ? s.filtered_combos : s.total_combos;

/* ─────────────────────────── the hands of an action ────────────────────── */

/* The numbers share the row evenly, as far apart as the column is wide, with
   the hand taking a little more than a number's share: the eye finds a column
   by where it is, at any width. */
const HAND = "min-w-[5.25rem] flex-[1.35] basis-0";
const NUM = "min-w-[2.75rem] flex-1 basis-0 text-right tabular-nums";
/* The narrower a column, the fewer numbers a row keeps: weight goes first
   (it is 1.00 for most of a full range), then the gap to the next best
   action. Sized off the list's own width, not the window's. */
const WIDE = "hidden @[19rem]:flex";
const WIDER = "hidden @[24rem]:flex";
const WIDE_CELL = "hidden @[19rem]:block";
const WIDER_CELL = "hidden @[24rem]:block";

/** The order the hands are in, and the way to change it. */
export interface HandSort {
  order: HandOrder | null;
  onSort: (field: SortField) => void;
  /** The order was made over the whole range. False where the decision has
   *  none to sort, and only the hands already listed were put in order. */
  exact: boolean;
}

const evDiffText = (h: SolutionHand): string => (h.ev_diff == null ? "-" : signed(h.ev_diff));
/** Green where the action is the best one, red where it gives EV up; a hand
 *  that is indifferent (a mix) is neither. */
const evDiffTone = (h: SolutionHand): string =>
  h.ev_diff == null || Number(fixed(h.ev_diff)) === 0
    ? "text-slate-400"
    : h.ev_diff > 0
    ? "text-emerald-300"
    : "text-rose-300";

/** One action's hands: the header row and the rows, in a container the caller
 *  sizes and scrolls. Rows are plain blocks rather than table rows so the
 *  browser can skip the ones off screen - a thousand of them per action is
 *  what "Show 1,000" asks for. */
const HandsList: React.FC<{
  solution: ActionSolution;
  /** A sampled solve: its EVs are each hand group's average, not the hand's own. */
  grouped: boolean;
  filter: ActiveFilter | null;
  sort: HandSort;
  className?: string;
}> = ({ solution, grouped, filter, sort, className = "" }) => {
  const { hands } = solution;
  // The documents decide: a solve that kept no EVs lists the hands that take
  // the action most often instead (engine/src/io/spot.cpp).
  const hasEv = hands.some((h) => h.ev != null);
  if (hands.length === 0) {
    return (
      <p className={`px-2 py-3 text-xs text-slate-400 ${className}`} data-testid="plo-hands-none">
        {!filter
          ? "No hand takes this action here."
          : filter.named
          ? `No ${filter.label} takes this action here.`
          : filter.present
          ? "No hand of this search takes this action here."
          : "No hand in this range matches the search."}
      </p>
    );
  }
  return (
    <div className={`@container ${className}`} role="table" aria-label={`${actionLabel(solution.action)}: hands`}>
      <div
        role="row"
        className="sticky top-0 z-10 flex items-center gap-1 border-b border-white/10 bg-slate-900 px-2.5 py-1.5 text-[11px] font-medium text-slate-400 2xl:text-xs"
      >
        <ColumnHeading field="hand" label="Hand" align="left" order={sort.order} onSort={sort.onSort} className={HAND} />
        <ColumnHeading
          field="frequency"
          label="Freq %"
          tip="How often the hand takes this action."
          order={sort.order}
          onSort={sort.onSort}
          className={NUM}
        />
        {hasEv && (
          <>
            <ColumnHeading
              field="ev"
              label="EV bb"
              tip={
                grouped
                  ? "Expected value: what the hand's group wins on average taking this action, in big blinds. Similar hands share one number."
                  : "Expected value: what the hand wins on average taking this action, in big blinds, over everything that can follow."
              }
              order={sort.order}
              onSort={sort.onSort}
              className={NUM}
            />
            <ColumnHeading
              field="ev_diff"
              label="EV Diff bb"
              tip="How much better or worse this action is than the hand's next best one, in big blinds. Near zero, the hand can mix."
              order={sort.order}
              onSort={sort.onSort}
              className={`${NUM} ${WIDE}`}
            />
          </>
        )}
        <ColumnHeading
          field="weight"
          label="Weight"
          tip="How much of the hand is in the range here. 1.00 is all of it; less means it gets to this spot less often."
          order={sort.order}
          onSort={sort.onSort}
          className={`${NUM} ${WIDER}`}
        />
      </div>
      {hands.map((h) => (
        <div
          key={h.hand}
          role="row"
          className="flex h-[26px] items-center gap-1 border-b border-white/[0.04] px-2.5 text-[13px] [contain-intrinsic-size:auto_26px] [content-visibility:auto] odd:bg-white/[0.025] 2xl:h-[27px] 2xl:text-[15px]"
          data-testid="plo-hand-row"
          data-hand={h.hand}
        >
          <span role="cell" className={HAND}>
            <HandTiles hand={h.hand} />
          </span>
          <span role="cell" className={`${NUM} text-slate-100`}>
            {(h.frequency * 100).toFixed(0)}
          </span>
          {hasEv && (
            <>
              <span role="cell" className={`${NUM} text-white`}>
                {h.ev != null ? fixed(h.ev) : "-"}
              </span>
              <span
                role="cell"
                className={`${NUM} ${WIDE_CELL} ${evDiffTone(h)}`}
              >
                {evDiffText(h)}
              </span>
            </>
          )}
          <span role="cell" className={`${NUM} ${WIDER_CELL} text-slate-400`}>
            {h.weight.toFixed(2)}
          </span>
        </div>
      ))}
    </div>
  );
};

/** "200 of 14,761", and the way to the API's ceiling when there are more. */
const HandsFooter: React.FC<{
  solution: ActionSolution;
  limit: number;
  /** A hand type's own listing (a search that is not `exact`) has no longer
   *  form to ask for; a search over the whole range does. */
  filter: ActiveFilter | null;
  onMore: () => void;
}> = ({ solution, limit, filter, onMore }) => {
  const { hands, total_hands_rows_count: total } = solution;
  return (
    <div className="flex flex-shrink-0 items-center justify-between gap-2 border-t border-white/10 px-2 py-1 text-[11px] text-slate-400">
      <span className="tabular-nums" data-testid="plo-hands-count">
        {hands.length.toLocaleString()} of {total.toLocaleString()}
      </span>
      {(!filter || filter.exact) && hands.length < total && limit < HAND_LIMIT_MORE && (
        <button
          type="button"
          onClick={onMore}
          className="rounded-md border border-white/10 px-2 py-0.5 font-semibold text-slate-200 transition-colors hover:border-emerald-400/50 hover:text-white active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
          data-testid="plo-hands-more"
        >
          Show {Math.min(HAND_LIMIT_MORE, total).toLocaleString()}
        </button>
      )}
    </div>
  );
};

/* ───────────────────────────── desktop: columns ────────────────────────── */

const ActionColumn: React.FC<{
  solution: ActionSolution;
  limit: number;
  grouped: boolean;
  filter: ActiveFilter | null;
  sort: HandSort;
  nextStreet: string;
  onPlay: (action: SpotAction) => void;
  onMore: () => void;
}> = ({ solution, limit, grouped, filter, sort, nextStreet, onPlay, onMore }) => {
  const { action } = solution;
  const color = colorOf(action);
  const follow = canFollow(action);
  const share = actionPotShare(action);
  const frequency = shownFrequency(solution, filter);
  return (
    <div
      className="flex min-h-0 min-w-[14.5rem] flex-1 flex-col overflow-hidden rounded-lg border border-white/10 bg-slate-950/40"
      data-testid="plo-action"
      data-code={action.code}
    >
      {/* The header is the action: how often, how many combos, and - where the
          tree goes on - the way down it, as the hold'em action tiles are. */}
      <button
        type="button"
        onClick={() => onPlay(action)}
        disabled={!follow}
        title={followTitle(action, nextStreet)}
        className="group flex-shrink-0 px-3 pb-2.5 pt-2 text-left transition-[filter,transform] enabled:hover:brightness-125 enabled:active:scale-[0.99] disabled:cursor-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/70"
        style={{ backgroundColor: `color-mix(in srgb, ${color} 34%, #0b1220)` }}
        data-testid="plo-play"
      >
        <span className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate text-[15px] font-medium text-white 2xl:text-base">
            {actionLabel(action)}
            {share && <span className="ml-2 text-[13px] font-normal text-white/60 2xl:text-sm">{share}</span>}
          </span>
          <span
            className={`inline-flex flex-shrink-0 items-center gap-0.5 text-[11px] font-semibold ${
              follow ? "text-white/80 group-hover:text-white" : "text-white/45"
            }`}
            data-testid="plo-follow"
          >
            {followLabel(action, nextStreet)}
            {follow && <ChevronRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" aria-hidden />}
          </span>
        </span>
        <span className="mt-1 flex items-baseline justify-between gap-2">
          <span className="text-xl font-bold leading-none tabular-nums tracking-tight text-white 2xl:text-[22px]" data-testid="plo-action-frequency">
            {percent(frequency)}
          </span>
          <span className="truncate text-xs tabular-nums text-white/75 2xl:text-[13px]">
            {shortCount(shownCombos(solution, filter))} combos
          </span>
        </span>
        <span className="mt-2 block h-1.5 w-full overflow-hidden rounded-full bg-black/35">
          <span
            className="block h-full rounded-full transition-[width] duration-300 ease-out"
            style={{ width: `${Math.max(0, Math.min(1, frequency)) * 100}%`, backgroundColor: color }}
          />
        </span>
      </button>
      <div className="no-scrollbar min-h-0 flex-1 overflow-y-auto" data-testid="plo-hands" data-code={action.code}>
        <HandsList solution={solution} grouped={grouped} filter={filter} sort={sort} />
      </div>
      <HandsFooter solution={solution} limit={limit} filter={filter} onMore={onMore} />
    </div>
  );
};

export interface PloStrategyProps {
  actions: ActionSolution[];
  /** Combos in the acting seat's range here. */
  totalCombos: number | null;
  limit: number;
  /** A sampled solve: its EVs are each hand group's average. */
  grouped: boolean;
  /** The street an action that ends this one opens ("river"). */
  nextStreet: string;
  onPlay: (action: SpotAction) => void;
  onMore: () => void;
  /** The search the actions were narrowed to, when they were. */
  filter: ActiveFilter | null;
  /** The search box: what is typed, what it offers and what it has to say. */
  search: PloFilterBoxProps;
  /** The order of the hands, set from the table's headings. */
  sort: HandSort;
}

/** "Combos: 1.1% (2.8k / 270.7k)" under a search, as GTO Wizard writes it;
 *  the range's combos without one. */
const CombosReadout: React.FC<{ totalCombos: number; filter: ActiveFilter | null }> = ({ totalCombos, filter }) => {
  const matched = filter?.combos ?? null;
  return (
    <span
      className="flex-shrink-0 whitespace-nowrap text-[13px] font-semibold tabular-nums text-slate-100 2xl:text-sm"
      title={
        filter
          ? "Combos of the search in the range of the seat to act, of all its combos"
          : "Combos in the range of the seat to act"
      }
      data-testid="plo-combos"
    >
      Combos:{" "}
      {filter && matched != null ? (
        <>
          <span className="text-emerald-300">{totalCombos > 0 ? ((matched / totalCombos) * 100).toFixed(1) : "0.0"}%</span>{" "}
          <span className="font-normal text-slate-300">
            ({shortCount(matched)} / {shortCount(totalCombos)})
          </span>
        </>
      ) : (
        shortCount(totalCombos)
      )}
    </span>
  );
};

/** One line under the strategy: what the numbers are. */
const SORT_NAME: Record<SortField, string> = {
  hand: "hand",
  frequency: "frequency",
  ev: "EV",
  ev_diff: "EV difference",
  weight: "weight",
};

/** Said where a sort could only reorder what was listed. */
const LISTED_ONLY =
  "This decision's whole range is not in the page, so the sort is over the hands already listed, not over every hand of the range.";

const StrategyNotes: React.FC<{ actions: ActionSolution[]; grouped: boolean; sort: HandSort }> = ({
  actions,
  grouped,
  sort,
}) => {
  const hasEv = actions.some((a) => a.hands.some((h) => h.ev != null));
  // Nothing listed (a search the range holds none of): nothing to say of it.
  if (!actions.some((a) => a.hands.length > 0)) return null;
  return (
    <>
      {sort.order ? (
        <span
          className={`flex-shrink-0 whitespace-nowrap text-[11px] ${sort.exact ? "hidden text-slate-400 2xl:inline" : "text-amber-200/90"}`}
          title={sort.exact ? undefined : LISTED_ONLY}
          data-testid="plo-sort-note"
          data-exact={sort.exact ? "yes" : "no"}
        >
          {sort.exact
            ? `By ${SORT_NAME[sort.order.field]}, ${sort.order.direction === "asc" ? "lowest" : "highest"} first`
            : "Sorted within the hands listed"}
        </span>
      ) : (
        <span className="hidden flex-shrink-0 whitespace-nowrap text-[11px] text-slate-400 2xl:inline">
          {hasEv ? "Top hands by EV, in bb" : "The hands that take each action most"}
        </span>
      )}
      {grouped && hasEv && (
        <span
          className="min-w-0 truncate text-[11px] text-sky-200/80"
          title="Each EV is the average of the hand's group over the sampled deals, so similar hands share one."
          data-testid="plo-ev-grouped"
        >
          Each EV is the average of the hand's group over the sampled deals, so similar hands share one.
        </span>
      )}
    </>
  );
};

/** Desktop: every action side by side, each with its own scrolling list. */
export const StrategyColumns: React.FC<PloStrategyProps> = ({
  actions,
  totalCombos,
  limit,
  grouped,
  nextStreet,
  onPlay,
  onMore,
  filter,
  search,
  sort,
}) => (
  <section className={`${PANEL} flex min-h-0 min-w-0 flex-1 flex-col`} data-testid="plo-strategy" aria-label="Strategy">
    <header className="flex flex-shrink-0 items-center gap-3 px-3 pb-1 pt-2">
      <h2 className="sr-only">Strategy</h2>
      {totalCombos != null && <CombosReadout totalCombos={totalCombos} filter={filter} />}
      <PloFilterBox {...search} className="w-[clamp(13rem,24vw,21rem)] flex-shrink-0" />
      <StrategyNotes actions={actions} grouped={grouped} sort={sort} />
      <span className="ml-auto flex-shrink-0">
        <SuitLegend />
      </span>
    </header>
    {/* While a search is on its way the columns are the last ones, dimmed. */}
    <div
      className={`flex min-h-0 flex-1 gap-2 overflow-x-auto p-2 transition-opacity duration-150 ${search.busy ? "opacity-50" : ""}`}
      aria-busy={search.busy || undefined}
    >
      {actions.map((a) => (
        <ActionColumn
          key={a.action.code}
          solution={a}
          limit={limit}
          grouped={grouped}
          filter={filter}
          sort={sort}
          nextStreet={nextStreet}
          onPlay={onPlay}
          onMore={onMore}
        />
      ))}
    </div>
  </section>
);

/* ───────────────────────────── phone: tiles ────────────────────────────── */

/** Phone: the actions as tiles, and the selected tile's hands under them. */
export const StrategyTiles: React.FC<
  PloStrategyProps & { selected: string | null; onSelect: (code: string) => void }
> = ({
  actions,
  limit,
  grouped,
  nextStreet,
  onPlay,
  onMore,
  selected,
  onSelect,
  totalCombos,
  filter,
  search,
  sort,
}) => {
  const selectedSolution = actions.find((a) => a.action.code === selected) ?? null;
  return (
    <section className={`${PANEL} grid gap-3 p-3`} data-testid="plo-strategy" aria-label="Strategy">
      <div className="flex items-center justify-between gap-2">
        <h2 className={HEADING}>Strategy</h2>
        <SuitLegend />
      </div>
      <PloFilterBox {...search} />
      {totalCombos != null && <CombosReadout totalCombos={totalCombos} filter={filter} />}
      <SplitBar
        className="h-2.5"
        parts={actions.map((a) => ({
          key: a.action.code,
          share: shownFrequency(a, filter),
          color: colorOf(a.action),
          title: `${actionLabel(a.action)} ${percent(shownFrequency(a, filter))}`,
        }))}
      />
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {actions.map((a) => {
          const isSelected = a.action.code === selected;
          const share = actionPotShare(a.action);
          const color = colorOf(a.action);
          return (
            <div
              key={a.action.code}
              className={`overflow-hidden rounded-xl border transition-colors ${
                isSelected ? "border-white/70" : "border-white/10"
              }`}
              style={{ backgroundColor: `color-mix(in srgb, ${color} ${isSelected ? 40 : 26}%, #0b1220)` }}
              data-testid="plo-action"
              data-code={a.action.code}
            >
              <button
                type="button"
                onClick={() => onSelect(a.action.code)}
                aria-pressed={isSelected}
                className="block w-full px-3 pb-2 pt-2.5 text-left transition-transform active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/70"
                data-testid="plo-action-select"
              >
                <span className="block truncate text-sm font-semibold text-white">{actionLabel(a.action)}</span>
                <span className="mt-1 block text-2xl font-bold tabular-nums tracking-tight text-white" data-testid="plo-action-frequency">
                  {percent(shownFrequency(a, filter))}
                </span>
                <span className="block truncate text-xs text-white/70">
                  {shortCount(shownCombos(a, filter))} combos
                  {share && ` · ${share}`}
                </span>
              </button>
              <button
                type="button"
                onClick={() => onPlay(a.action)}
                disabled={!canFollow(a.action)}
                title={followTitle(a.action, nextStreet)}
                className="flex w-full items-center justify-center gap-1.5 border-t border-white/15 bg-black/20 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-black/35 active:scale-[0.98] disabled:cursor-default disabled:text-white/45 disabled:hover:bg-black/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/70"
                data-testid="plo-play"
              >
                {canFollow(a.action) && <Play className="h-3 w-3" aria-hidden />}
                <span data-testid="plo-follow">{followLabel(a.action, nextStreet)}</span>
              </button>
            </div>
          );
        })}
      </div>
      {selectedSolution && (
        <div>
          <h3 className={HEADING}>
            {actionLabel(selectedSolution.action)}:{" "}
            {sort.order
              ? `hands by ${SORT_NAME[sort.order.field]}`
              : selectedSolution.hands.some((h) => h.ev != null)
              ? "hands by EV"
              : "hands that take it most"}
          </h3>
          {sort.order && !sort.exact && (
            <p className="mt-1 text-xs text-amber-200/90" data-testid="plo-sort-note" data-exact="no">
              {LISTED_ONLY}
            </p>
          )}
          {grouped && selectedSolution.hands.some((h) => h.ev != null) && (
            <p className="mt-1 text-xs text-sky-200/80" data-testid="plo-ev-grouped">
              Each EV is the average of the hand's group over the sampled deals, so similar hands share one.
            </p>
          )}
          <div className="mt-2 overflow-hidden rounded-lg border border-white/10 bg-slate-950/40">
            <div
              className="max-h-[26rem] overflow-y-auto"
              data-testid="plo-hands"
              data-code={selectedSolution.action.code}
            >
              <HandsList solution={selectedSolution} grouped={grouped} filter={filter} sort={sort} />
            </div>
            <HandsFooter solution={selectedSolution} limit={limit} filter={filter} onMore={onMore} />
          </div>
        </div>
      )}
    </section>
  );
};
