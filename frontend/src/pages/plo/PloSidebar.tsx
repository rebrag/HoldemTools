// src/pages/plo/PloSidebar.tsx
//
// What sits beside the strategy: the table as it stands at this decision
// (the same PokerTable /solutions draws a hold'em node on), the pot and the
// price of a call, and the range report - an EV per seat, the acting seat's
// range by kind of hand, by draw and by card, and how its EV is spread.
import React, { useMemo, useState } from "react";
import { Contrast, Crown, ListFilter, Minus, Plus } from "lucide-react";
import PokerTable, { type PokerTableSeatData } from "@/components/PokerTable";
import SolverTableCenter from "@/pages/solver/SolverTableCenter";
import {
  categoryLabel,
  fixed,
  percent,
  shortCount,
  toCall,
  trimAmount,
  type HandCategory,
  type PlayerReport,
  type PlayersResponse,
  type ReportRow,
  type SpotGame,
} from "@/lib/plo/spot";
import { HEADING, PANEL, SplitBar } from "./ploParts";

/* ───────────────────────────── the table ───────────────────────────────── */

/** The seats, the chips in front of them, the pot and the board. The hole
 *  cards are backs - four each, or `holeCards` of them for another game: a
 *  solved spot has ranges, not hands. */
export const SpotTable: React.FC<{ game: SpotGame; board: string[]; width?: number; holeCards?: number }> = ({
  game,
  board,
  width,
  holeCards = 4,
}) => {
  const backs = Array<null>(holeCards).fill(null);
  const seats: PokerTableSeatData[] = game.players.map((p) => {
    const bet = Number(p.chips_on_table) || 0;
    return {
      key: p.position,
      label: p.position,
      stackText: `${trimAmount(p.current_stack)} bb`,
      committedAmount: bet > 0 ? bet : undefined,
      committedText: bet > 0 ? `${trimAmount(bet)} bb` : undefined,
      holeCards: p.is_folded ? undefined : backs,
      isButton: p.relative_postflop_position === "IP",
      isActive: p.position === game.active_position,
      folded: p.is_folded,
    };
  });
  // The pot's chips are what is in the middle; its label is the whole pot,
  // bets included, which is the number a pot-sized bet is measured against.
  const inFront = game.players.reduce((sum, p) => sum + (Number(p.chips_on_table) || 0), 0);
  const pot = Number(game.pot) || 0;
  return (
    <div className="mx-auto w-full" style={width ? { width } : undefined} data-testid="plo-table">
      <PokerTable
        size={seats.length}
        seats={seats}
        className="w-full"
        maxWidthClassName="max-w-none"
        cardBackWidth={24}
        potAmount={Math.max(0, pot - inFront)}
        potLabel={`Pot ${trimAmount(pot)} bb`}
        center={({ cardWidth }) => <SolverTableCenter board={board} cardWidth={cardWidth} />}
      />
    </div>
  );
};

/* ───────────────────────────── who is to act ───────────────────────────── */

const Stat: React.FC<{ label: string; children: React.ReactNode; testId?: string }> = ({ label, children, testId }) => (
  <div className="min-w-0" data-testid={testId}>
    <div className="text-[10px] uppercase tracking-wide text-slate-400">{label}</div>
    <div className="truncate text-sm font-semibold tabular-nums text-slate-100">{children}</div>
  </div>
);

/** Who is to act, the pot, and what a call costs. `stacks` adds what each seat
 *  has behind, for the phone, where there is no table to read it off;
 *  `compact` is the one line under the desktop table, which already shows the
 *  rest. */
export const ToAct: React.FC<{ game: SpotGame; stacks?: boolean; compact?: boolean; className?: string }> = ({
  game,
  stacks = false,
  compact = false,
  className = "",
}) => {
  const call = toCall(game);
  if (compact) {
    const label = "text-slate-400";
    const value = "font-semibold tabular-nums text-slate-100";
    return (
      <div
        className={`flex flex-wrap items-baseline justify-center gap-x-4 gap-y-0.5 text-xs ${className}`}
        data-testid="plo-to-act"
      >
        <span>
          <span className={label}>To act </span>
          <span className="font-bold text-emerald-300" data-testid="plo-active">
            {game.active_position}
          </span>
        </span>
        <span data-testid="plo-pot">
          <span className={label}>Pot </span>
          <span className={value}>{trimAmount(game.pot)} bb</span>
        </span>
        {call > 0 && (
          <span data-testid="plo-to-call">
            <span className={label}>To call </span>
            <span className={value}>{trimAmount(call)} bb</span>
            <span className={label}> ({percent(Number(game.pot_odds), 0)} pot odds)</span>
          </span>
        )}
      </div>
    );
  }
  return (
    <div className={`flex flex-wrap items-end gap-x-5 gap-y-2 ${className}`} data-testid="plo-to-act">
      <div>
        <div className="text-[10px] uppercase tracking-wide text-slate-400">To act</div>
        <div className="text-base font-bold leading-tight text-emerald-300" data-testid="plo-active">
          {game.active_position}
        </div>
      </div>
      <Stat label="Pot" testId="plo-pot">
        {trimAmount(game.pot)} bb
      </Stat>
      {call > 0 && (
        <Stat label="To call" testId="plo-to-call">
          {trimAmount(call)} bb <span className="font-normal text-slate-400">({percent(Number(game.pot_odds), 0)} pot odds)</span>
        </Stat>
      )}
      {stacks &&
        game.players.map((p) => (
          <Stat key={p.position} label={`${p.position} behind`}>
            {trimAmount(p.current_stack)} bb
            {Number(p.chips_on_table) > 0 && (
              <span className="font-normal text-slate-400"> · in for {trimAmount(p.chips_on_table)}</span>
            )}
          </Stat>
        ))}
    </div>
  );
};

/* ───────────────────────────── the range report ────────────────────────── */

const RANK_NAME: Record<string, string> = { T: "10", J: "J", Q: "Q", K: "K", A: "A" };

/** The acting seat's range by card: how much of it holds each rank, and what
 *  the hands holding it do. */
const ByCard: React.FC<{
  rows: ReportRow[];
  colors: Map<string, string>;
  labels: Map<string, string>;
  /** Two columns, where the list is as long as it likes. */
  columns?: boolean;
}> = ({ rows, colors, labels, columns = false }) => {
  // The engine lists ranks from the deuce up; a poker player reads ace first.
  const ordered = useMemo(() => [...rows].reverse(), [rows]);
  return (
    <div data-testid="plo-by-card">
      <div className="flex flex-shrink-0 items-center gap-2 text-[10px] uppercase tracking-wide text-slate-500">
        <span className="w-5 text-center">Card</span>
        <span className="w-10 text-right" title="Share of the range holding this rank">
          Range
        </span>
        <span>Strategy</span>
      </div>
      <div className={`mt-1 grid gap-x-6 gap-y-1 ${columns ? "sm:grid-cols-2" : ""}`}>
        {ordered.map((row) => (
          <div
            key={row.name}
            className="flex items-center gap-2 text-xs"
            data-testid="plo-card-row"
            data-card={row.name}
          >
            <span className="w-5 shrink-0 text-center text-sm font-bold leading-none text-white">
              {RANK_NAME[row.name] ?? row.name}
            </span>
            <span className="w-10 shrink-0 text-right tabular-nums text-slate-300">{percent(row.range_ratio, 0)}</span>
            <SplitBar
              className="h-2"
              parts={row.actions_frequencies.map((f) => ({
                key: f.action,
                share: f.frequency,
                color: colors.get(f.action) ?? "#64748b",
                title: `${labels.get(f.action) ?? f.action} ${percent(f.frequency)}`,
              }))}
            />
          </div>
        ))}
      </div>
    </div>
  );
};

/** EV across the range, weakest hand to strongest: one point per percentile. */
const EvCurve: React.FC<{ report: PlayerReport }> = ({ report }) => {
  const points = report.ev_data;
  if (points.length < 2) return null;
  const evs = points.map((p) => p.ev);
  const low = Math.min(...evs);
  const high = Math.max(...evs);
  const span = high - low || 1;
  const w = 300;
  const h = 72;
  const path = points
    .map((p, i) => {
      const x = (p.percentile / 100) * w;
      const y = h - ((p.ev - low) / span) * (h - 6) - 3;
      return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const median = points[Math.floor(points.length / 2)];
  return (
    <div data-testid="plo-ev-curve">
      <h3 className={HEADING}>EV across the range</h3>
      <svg
        viewBox={`0 0 ${w} ${h}`}
        className="mt-2 h-20 w-full"
        preserveAspectRatio="none"
        role="img"
        aria-label={`EV from ${low.toFixed(2)} to ${high.toFixed(2)} big blinds, weakest hand to strongest`}
      >
        <path d={path} fill="none" stroke="#34d399" strokeWidth="2" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="flex justify-between text-[11px] text-slate-400">
        <span>
          weakest <span className="font-semibold text-slate-200">{fixed(low)}</span>
        </span>
        <span>
          median <span className="font-semibold text-slate-200">{fixed(median.ev)}</span>
        </span>
        <span>
          strongest <span className="font-semibold text-slate-200">{fixed(high)}</span>
        </span>
      </div>
    </div>
  );
};

/** How much the choice matters: the best action's EV over the second best's. */
const EvAtStake: React.FC<{ report: PlayerReport }> = ({ report }) => {
  const stats = report.ev_diff_stats;
  if (!stats || stats.data_points.length === 0) return null;
  return (
    <div data-testid="plo-ev-at-stake">
      <h3 className={HEADING}>How much the choice matters</h3>
      <div className="mt-2 flex h-16 items-end gap-0.5">
        {stats.data_points.map((bin, i) => (
          <div
            key={i}
            className="flex-1 rounded-t bg-emerald-400/70"
            style={{ height: `${Math.max(bin.height_ratio > 0 ? 4 : 0, bin.height_ratio * 100)}%` }}
            title={`${bin.min_value.toFixed(2)} to ${bin.max_value.toFixed(2)} bb`}
          />
        ))}
      </div>
      <div className="mt-1 flex justify-between gap-2 text-[11px] text-slate-400">
        <span>{fixed(stats.total_min)} bb</span>
        <span className="truncate">best action over second best, by range weight</span>
        <span>{fixed(stats.total_max)} bb</span>
      </div>
    </div>
  );
};

/** An EV and a combo count per seat, as two cards: the phone's form. */
const SeatEvs: React.FC<{ players: PlayersResponse }> = ({ players }) => (
  <div className="grid grid-cols-2 gap-2">
    {players.players_report.map((p) => {
      const acting = p.player.position === players.game.active_position;
      const combos = p.num_combos.toLocaleString(undefined, { maximumFractionDigits: 1 });
      return (
        <div
          key={p.player.position}
          className={`rounded-lg border px-2.5 py-1.5 ${
            acting ? "border-emerald-400/40 bg-emerald-400/5" : "border-white/10 bg-slate-800/50"
          }`}
          data-testid="plo-report-seat"
          data-position={p.player.position}
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-xs font-bold text-white">{p.player.position}</span>
            <span className="truncate text-[11px] tabular-nums text-slate-400">{combos} combos</span>
          </div>
          {p.ev != null && (
            <div className="text-base font-bold leading-tight tabular-nums text-white" data-testid="plo-report-ev">
              {fixed(p.ev)} <span className="text-[11px] font-medium text-slate-400">bb EV</span>
            </div>
          )}
        </div>
      );
    })}
  </div>
);

const SEAT_COLS = "grid grid-cols-[minmax(0,1fr)_4.5rem_4.5rem] items-center gap-2 px-2";

/**
 * Position, EV and combos per seat: the small table under the felt, where a
 * PLO player looks for it. The seat to act is the lit row with the crown.
 */
export const SeatTable: React.FC<{ players: PlayersResponse; className?: string }> = ({ players, className = "" }) => (
  <div className={`mx-auto w-full max-w-[19rem] text-xs 2xl:text-[13px] ${className}`} role="table" aria-label="Seats">
    <div role="row" className={`${SEAT_COLS} pb-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500`}>
      <span role="columnheader">Position</span>
      <span role="columnheader" className="text-right">
        EV bb
      </span>
      <span role="columnheader" className="text-right">
        Combos
      </span>
    </div>
    {players.players_report.map((p) => {
      const acting = p.player.position === players.game.active_position;
      const combos = p.num_combos.toLocaleString(undefined, { maximumFractionDigits: 1 });
      return (
        <div
          key={p.player.position}
          role="row"
          className={`${SEAT_COLS} rounded-md py-1 ${acting ? "bg-white/[0.08]" : ""}`}
          data-testid="plo-report-seat"
          data-position={p.player.position}
          aria-current={acting ? "true" : undefined}
        >
          <span role="cell" className="flex min-w-0 items-center gap-1.5 font-bold text-white">
            {p.player.position}
            {acting && <Crown className="h-3.5 w-3.5 flex-shrink-0 text-emerald-300" aria-label="to act" />}
          </span>
          {p.ev != null ? (
            <span role="cell" className="text-right font-semibold tabular-nums text-white" data-testid="plo-report-ev">
              {fixed(p.ev)}
            </span>
          ) : (
            <span role="cell" className="text-right text-slate-500">
              -
            </span>
          )}
          <span role="cell" className="text-right tabular-nums text-slate-300" title={`${combos} combos`}>
            {shortCount(p.num_combos)}
          </span>
        </div>
      );
    })}
  </div>
);

/* ───────────────────────────── the breakdown table ─────────────────────── */

/** A share of the range as a percent with one decimal: "62.2". */
const weightText = (ratio: number): string => (ratio * 100).toFixed(1);

type Row = ReportRow & Partial<Pick<HandCategory, "subcategories">>;

/**
 * One breakdown of the acting seat's range - by kind of hand, by draw, by
 * card - as the table a PLO player already reads: the whole range's bar on
 * top, then a row per group with its share of the range and what its hands
 * do. A group that has kinds of its own (a set is a top, middle or bottom
 * set) opens on its "+".
 *
 * A row's bar is as long as its share (the largest group fills the track), so
 * the column reads as "how much of the range is this, and how is it played"
 * at once; the toggle beside "Strategy" stretches every bar to full width, for
 * comparing how two groups are played when one of them is small.
 *
 * With `onFilter` there is a fourth column: the button that makes the row the
 * strategy's filter, so the columns beside the table show that kind of hand
 * alone.
 */
const BreakdownTable: React.FC<{
  /** The first column's heading: what a row is. */
  heading: string;
  rows: Row[];
  nameOf: (row: Row) => string;
  /** The whole range's strategy, for the bar on top. */
  overall?: { action: string; frequency: number }[];
  colors: Map<string, string>;
  labels: Map<string, string>;
  testId: string;
  rowTestId: string;
  /** The active filter's `filter_syntax`, and the way to set or clear one. */
  filter?: string | null;
  onFilter?: (syntax: string | null) => void;
  /** Share the height of a panel that does not scroll the page (the desktop
   *  sidebar): rows stretch to fill it. Without it a row has its own height. */
  fill?: boolean;
}> = ({ heading, rows, nameOf, overall, colors, labels, testId, rowTestId, filter = null, onFilter, fill = false }) => {
  const [stretched, setStretched] = useState(false);
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const largest = Math.max(...rows.map((r) => r.range_ratio), 0) || 1;
  const parts = (freqs: { action: string; frequency: number }[]) =>
    freqs.map((f) => ({
      key: f.action,
      share: f.frequency,
      color: colors.get(f.action) ?? "#64748b",
      title: `${labels.get(f.action) ?? f.action} ${percent(f.frequency)}`,
    }));
  const cols = onFilter
    ? "grid grid-cols-[minmax(7.5rem,1.3fr)_3.5rem_minmax(0,1.2fr)_2.25rem] items-center gap-2"
    : "grid grid-cols-[minmax(3.25rem,0.9fr)_3.5rem_minmax(0,1.6fr)] items-center gap-3";
  // A row is open if it was opened, or if the active filter is under it:
  // a filter is never applied from a row that cannot be seen.
  const isOpen = (row: Row) =>
    opened.has(row.name) || (!!filter && (row.subcategories ?? []).some((sub) => sub.filter_syntax === filter));
  const toggle = (name: string) =>
    setOpened((prev) => {
      const next = new Set(prev);
      if (!next.delete(name)) next.add(name);
      return next;
    });
  const shown: { row: Row; depth: number }[] = [];
  for (const row of rows) {
    shown.push({ row, depth: 0 });
    if (isOpen(row)) for (const sub of row.subcategories ?? []) shown.push({ row: sub, depth: 1 });
  }
  const tree = rows.some((r) => (r.subcategories?.length ?? 0) > 0);
  return (
    <div className={fill ? "flex min-h-full flex-col" : ""} data-testid={testId}>
      {overall && overall.length > 0 && (
        <div className={`${cols} flex-shrink-0 px-1 pb-1.5`} data-testid="plo-range-bar">
          <span className="col-span-2 text-sm font-semibold text-white 2xl:text-[15px]">Range</span>
          <SplitBar className="h-3 rounded-[4px]" parts={parts(overall)} />
        </div>
      )}
      <div className={`${cols} flex-shrink-0 px-1 pb-1 text-[11px] text-slate-400 2xl:text-xs`}>
        <span>{heading}</span>
        <span className="whitespace-nowrap text-right" title="Share of the range in this group">
          Weight %
        </span>
        <span className="flex items-center gap-1.5">
          Strategy
          <button
            type="button"
            onClick={() => setStretched((v) => !v)}
            aria-pressed={stretched}
            aria-label="Stretch every bar to full width"
            title={stretched ? "Bars are full width: show each group's share again" : "Bars are as long as the group's share: stretch them to compare"}
            className={`inline-flex h-4 w-4 items-center justify-center rounded-[3px] border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${
              stretched ? "border-emerald-300/60 bg-emerald-400/20 text-emerald-200" : "border-white/20 text-slate-400 hover:text-slate-200"
            }`}
            data-testid="plo-bars-stretch"
          >
            <Contrast className="h-3 w-3" aria-hidden />
          </button>
        </span>
        {onFilter && <span className="text-right">Filter</span>}
      </div>
      <div className={fill ? "flex min-h-0 flex-1 flex-col" : ""}>
        {shown.map(({ row, depth }) => {
          const name = nameOf(row);
          const subs = row.subcategories?.length ?? 0;
          const open = isOpen(row);
          const active = !!filter && filter === row.filter_syntax;
          return (
            <div
              key={row.name}
              className={`${cols} rounded-md px-1 text-[13px] 2xl:text-sm ${
                fill ? "max-h-8 min-h-[1.375rem] flex-1" : "h-8"
              } ${
                active ? "bg-emerald-400/10" : ""
              }`}
              data-testid={rowTestId}
              data-name={row.name}
              data-card={row.name}
              data-syntax={row.filter_syntax}
              data-depth={depth}
            >
              <span className={`flex min-w-0 items-center gap-1 ${depth > 0 ? "pl-5" : ""}`}>
                {tree && depth === 0 && (
                  subs > 0 ? (
                    <button
                      type="button"
                      onClick={() => toggle(row.name)}
                      aria-expanded={open}
                      aria-label={`${open ? "Hide" : "Show"} the kinds of ${name}`}
                      className="inline-flex h-4 w-4 flex-shrink-0 items-center justify-center rounded-[3px] text-slate-400 transition-colors hover:bg-white/10 hover:text-white active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
                      data-testid="plo-category-expand"
                    >
                      {open ? <Minus className="h-3 w-3" aria-hidden /> : <Plus className="h-3 w-3" aria-hidden />}
                    </button>
                  ) : (
                    <span className="h-4 w-4 flex-shrink-0" aria-hidden />
                  )
                )}
                <span className={`truncate ${depth > 0 ? "font-medium text-slate-200" : "font-semibold text-white"}`} title={name}>
                  {name}
                </span>
              </span>
              <span className="text-right tabular-nums text-slate-100">{weightText(row.range_ratio)}</span>
              <span className="block h-2.5 overflow-hidden rounded-[4px] bg-slate-700/50">
                <span
                  className="block h-full transition-[width] duration-300 ease-out"
                  style={{ width: `${(stretched ? 1 : Math.min(1, row.range_ratio / largest)) * 100}%` }}
                >
                  <SplitBar className="h-full rounded-none bg-transparent" parts={parts(row.actions_frequencies)} />
                </span>
              </span>
              {onFilter && (
                <button
                  type="button"
                  onClick={() => onFilter(active ? null : row.filter_syntax)}
                  aria-pressed={active}
                  aria-label={active ? `Stop filtering by ${name}` : `Show only ${name} in the strategy`}
                  title={active ? "Show the whole range again" : `Show only ${name} in the strategy`}
                  className={`inline-flex h-5 w-5 items-center justify-center justify-self-end rounded-[4px] transition-colors active:scale-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${
                    active ? "bg-emerald-400/25 text-emerald-200" : "text-slate-500 hover:bg-white/10 hover:text-white"
                  }`}
                  data-testid="plo-category-filter"
                >
                  <ListFilter className="h-3.5 w-3.5" aria-hidden />
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};

type ReportTab = "categories" | "draws" | "cards" | "ev";

const TAB_NAME: Record<ReportTab, string> = { categories: "Categories", draws: "Draws", cards: "Cards", ev: "EV" };

/** Said where a solve has no hand types to show, so the gap is not a puzzle. */
const NoCategories: React.FC = () => (
  <p className="mt-3 text-[11px] leading-snug text-slate-500" data-testid="plo-no-categories">
    No hand types here: this spot was solved by an engine from before it grouped hands by kind (set, top pair, flush
    draw). A new solve of the spot has them.
  </p>
);

/**
 * The range report. `tabbed` is the desktop sidebar, where the page does not
 * scroll and the views take turns; without it (a phone) they are stacked.
 */
export const RangeReport: React.FC<{
  players: PlayersResponse;
  colors: Map<string, string>;
  labels: Map<string, string>;
  tabbed?: boolean;
  /** The whole range's strategy at this decision, for the bar on top. */
  overall?: { action: string; frequency: number }[];
  /** The strategy's filter, as a category's `filter_syntax`, and its setter. */
  filter?: string | null;
  onFilter?: (syntax: string | null) => void;
}> = ({ players, colors, labels, tabbed = false, overall, filter = null, onFilter }) => {
  const [tab, setTab] = useState<ReportTab | null>(null);
  const acting = players.players_report.find((p) => p.player.position === players.game.active_position);
  const hasCards = !!acting && acting.single_cards.length > 0;
  const hasEv = !!acting && (acting.ev_data.length >= 2 || (acting.ev_diff_stats?.data_points.length ?? 0) > 0);
  const made = acting?.hand_categories ?? [];
  const draws = acting?.draw_categories ?? [];
  // The cards a poker player reads ace first; the engine lists them deuce up.
  const cardRows = acting ? [...acting.single_cards].reverse() : [];

  const table = (which: "categories" | "draws" | "cards") =>
    which === "cards" ? (
      <BreakdownTable
        heading="Card"
        rows={cardRows}
        nameOf={(row) => RANK_NAME[row.name] ?? row.name}
        overall={overall}
        colors={colors}
        labels={labels}
        testId="plo-by-card"
        rowTestId="plo-card-row"
        fill={tabbed}
      />
    ) : (
      <BreakdownTable
        heading={which === "draws" ? "Draw" : "Hand Type"}
        rows={which === "draws" ? draws : made}
        nameOf={(row) => categoryLabel(row.name)}
        overall={overall}
        colors={colors}
        labels={labels}
        testId={which === "draws" ? "plo-by-draw" : "plo-by-category"}
        rowTestId="plo-category-row"
        filter={filter}
        onFilter={onFilter}
        fill={tabbed}
      />
    );

  if (!tabbed) {
    return (
      <div data-testid="plo-report">
        <SeatEvs players={players} />
        {acting && hasCards && (
          <div className="mt-4 grid gap-5">
            {made.length > 0 && (
              <div>
                <h3 className={`${HEADING} mb-2`}>Range by hand type</h3>
                {table("categories")}
              </div>
            )}
            {draws.length > 0 && (
              <div>
                <h3 className={`${HEADING} mb-2`}>Range by draw</h3>
                {table("draws")}
              </div>
            )}
            <div>
              <h3 className={`${HEADING} mb-2`}>Range by card</h3>
              <ByCard rows={acting.single_cards} colors={colors} labels={labels} columns />
            </div>
            <EvCurve report={acting} />
            <EvAtStake report={acting} />
          </div>
        )}
      </div>
    );
  }

  const tabs: ReportTab[] = [
    ...(made.length > 0 ? (["categories"] as const) : []),
    ...(draws.length > 0 ? (["draws"] as const) : []),
    "cards",
    ...(hasEv ? (["ev"] as const) : []),
  ];
  // The tab the user chose while it exists here; otherwise the first there
  // is, which is the hand types wherever a solve has them.
  const shown: ReportTab = tab && tabs.includes(tab) ? tab : tabs[0];
  const tabClass = (on: boolean) =>
    `-mb-px rounded-t-md border-b-2 px-2.5 py-1.5 text-[13px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 2xl:px-3 2xl:text-sm ${
      on ? "border-emerald-300 text-emerald-200" : "border-transparent text-slate-400 hover:text-slate-200"
    }`;
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="plo-report">
      {acting && hasCards && (
        <>
          <div
            className="flex flex-shrink-0 items-center gap-0.5 border-b border-white/10"
            role="tablist"
            aria-label="Range report"
          >
            {tabs.map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                aria-selected={shown === t}
                onClick={() => setTab(t)}
                className={tabClass(shown === t)}
                data-testid={`plo-report-tab-${t}`}
              >
                {TAB_NAME[t]}
              </button>
            ))}
            <span className="ml-auto hidden truncate pr-1 text-[11px] text-slate-500 2xl:inline">
              {acting.player.position}'s range
            </span>
          </div>
          {/* Scrolls down only. A row used to reach past this box by its own
              highlight (a negative margin), and a box that scrolls one way
              scrolls the other as soon as anything overhangs it. */}
          <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden pt-2.5 [scrollbar-width:thin]" role="tabpanel">
            {shown === "ev" ? (
              <div className="grid gap-4">
                <EvCurve report={acting} />
                <EvAtStake report={acting} />
              </div>
            ) : (
              table(shown)
            )}
            {shown === "cards" && made.length === 0 && <NoCategories />}
          </div>
        </>
      )}
    </div>
  );
};

/** The sidebar's report panel, with the states around the document. */
export const ReportPanel: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className = "" }) => (
  <section className={`${PANEL} flex min-h-0 flex-col px-3 pb-2.5 pt-1.5 ${className}`} aria-label="Ranges">
    {children}
  </section>
);
