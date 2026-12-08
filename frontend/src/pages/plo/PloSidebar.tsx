// src/pages/plo/PloSidebar.tsx
//
// What sits beside the strategy: the table as it stands at this decision
// (the same PokerTable /solutions draws a hold'em node on), the pot and the
// price of a call, and the range report - an EV per seat, the acting seat's
// range by card, and how its EV is spread.
import React, { useMemo, useState } from "react";
import PokerTable, { type PokerTableSeatData } from "@/components/PokerTable";
import SolverTableCenter from "@/pages/solver/SolverTableCenter";
import {
  fixed,
  percent,
  shortCount,
  toCall,
  trimAmount,
  type PlayerReport,
  type PlayersResponse,
  type ReportRow,
  type SpotGame,
} from "@/lib/plo/spot";
import { HEADING, PANEL, SplitBar } from "./ploParts";

/* ───────────────────────────── the table ───────────────────────────────── */

/** The two seats, the chips in front of them, the pot and the board. The
 *  hole cards are four backs each: a solved spot has ranges, not hands. */
export const SpotTable: React.FC<{ game: SpotGame; board: string[]; width?: number }> = ({ game, board, width }) => {
  const seats: PokerTableSeatData[] = game.players.map((p) => {
    const bet = Number(p.chips_on_table) || 0;
    return {
      key: p.position,
      label: p.position,
      stackText: `${trimAmount(p.current_stack)} bb`,
      committedAmount: bet > 0 ? bet : undefined,
      committedText: bet > 0 ? `${trimAmount(bet)} bb` : undefined,
      holeCards: p.is_folded ? undefined : [null, null, null, null],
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
  /** Two columns, on a phone, where the list is as long as it likes. */
  columns?: boolean;
  /** Fill the height given, the rows sharing it: the desktop sidebar, where
   *  thirteen ranks have to fit whatever the window leaves. */
  fill?: boolean;
}> = ({ rows, colors, labels, columns = false, fill = false }) => {
  // The engine lists ranks from the deuce up; a poker player reads ace first.
  const ordered = useMemo(() => [...rows].reverse(), [rows]);
  return (
    <div className={fill ? "flex min-h-full flex-col" : ""} data-testid="plo-by-card">
      <div className="flex flex-shrink-0 items-center gap-2 text-[10px] uppercase tracking-wide text-slate-500">
        <span className="w-5 text-center">Card</span>
        <span className="w-10 text-right" title="Share of the range holding this rank">
          Range
        </span>
        <span>Strategy</span>
      </div>
      <div
        className={
          fill ? "mt-1 flex min-h-0 flex-1 flex-col" : `mt-1 grid gap-x-6 gap-y-1 ${columns ? "sm:grid-cols-2" : ""}`
        }
      >
        {ordered.map((row) => (
          <div
            key={row.name}
            className={`flex items-center gap-2 text-xs ${fill ? "max-h-7 min-h-[1.125rem] flex-1" : ""}`}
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

/** An EV and a combo count per seat. `compact` is one line a seat. */
const SeatEvs: React.FC<{ players: PlayersResponse; compact?: boolean }> = ({ players, compact = false }) => (
  <div className="grid grid-cols-2 gap-2">
    {players.players_report.map((p) => {
      const acting = p.player.position === players.game.active_position;
      const combos = p.num_combos.toLocaleString(undefined, { maximumFractionDigits: 1 });
      return (
        <div
          key={p.player.position}
          className={`rounded-lg border px-2.5 py-1.5 ${
            acting ? "border-emerald-400/40 bg-emerald-400/5" : "border-white/10 bg-slate-800/50"
          } ${compact ? "flex min-w-0 items-baseline gap-2 overflow-hidden" : ""}`}
          title={compact ? `${p.player.position}: ${combos} combos` : undefined}
          data-testid="plo-report-seat"
          data-position={p.player.position}
        >
          {compact ? (
            <>
              <span className="text-xs font-bold text-white">{p.player.position}</span>
              {p.ev != null && (
                <span className="whitespace-nowrap text-sm font-bold tabular-nums text-white" data-testid="plo-report-ev">
                  {fixed(p.ev)} <span className="text-[10px] font-medium text-slate-400">bb EV</span>
                </span>
              )}
              {/* The narrowest dashboard has room for the EV alone. */}
              <span
                className="ml-auto hidden whitespace-nowrap text-[11px] tabular-nums text-slate-400 xl:inline"
                title={`${combos} combos`}
              >
                {shortCount(p.num_combos)} combos
              </span>
            </>
          ) : (
            <>
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-xs font-bold text-white">{p.player.position}</span>
                <span className="truncate text-[11px] tabular-nums text-slate-400">{combos} combos</span>
              </div>
              {p.ev != null && (
                <div className="text-base font-bold leading-tight tabular-nums text-white" data-testid="plo-report-ev">
                  {fixed(p.ev)} <span className="text-[11px] font-medium text-slate-400">bb EV</span>
                </div>
              )}
            </>
          )}
        </div>
      );
    })}
  </div>
);

type ReportTab = "cards" | "ev";

/**
 * The range report. `tabbed` is the desktop sidebar, where the page does not
 * scroll and the two views take turns; without it (a phone) they are stacked.
 */
export const RangeReport: React.FC<{
  players: PlayersResponse;
  colors: Map<string, string>;
  labels: Map<string, string>;
  tabbed?: boolean;
}> = ({ players, colors, labels, tabbed = false }) => {
  const [tab, setTab] = useState<ReportTab>("cards");
  const acting = players.players_report.find((p) => p.player.position === players.game.active_position);
  const hasCards = !!acting && acting.single_cards.length > 0;
  const hasEv = !!acting && (acting.ev_data.length >= 2 || (acting.ev_diff_stats?.data_points.length ?? 0) > 0);

  if (!tabbed) {
    return (
      <div data-testid="plo-report">
        <SeatEvs players={players} />
        {acting && hasCards && (
          <div className="mt-4 grid gap-5">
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

  const shown: ReportTab = tab === "ev" && !hasEv ? "cards" : tab;
  const tabClass = (on: boolean) =>
    `rounded-md px-2.5 py-1 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${
      on ? "bg-white/10 text-white" : "text-slate-400 hover:bg-white/5 hover:text-slate-200"
    }`;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="plo-report">
      <div className="flex-shrink-0">
        <SeatEvs players={players} compact />
      </div>
      {acting && hasCards && (
        <>
          <div className="flex flex-shrink-0 items-center gap-1" role="tablist" aria-label="Range report">
            <button
              type="button"
              role="tab"
              aria-selected={shown === "cards"}
              onClick={() => setTab("cards")}
              className={tabClass(shown === "cards")}
              data-testid="plo-report-tab-cards"
            >
              Cards
            </button>
            {hasEv && (
              <button
                type="button"
                role="tab"
                aria-selected={shown === "ev"}
                onClick={() => setTab("ev")}
                className={tabClass(shown === "ev")}
                data-testid="plo-report-tab-ev"
              >
                EV
              </button>
            )}
            <span className="ml-auto truncate text-[11px] text-slate-500">{acting.player.position}'s range</span>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-width:thin]" role="tabpanel">
            {shown === "cards" ? (
              <ByCard rows={acting.single_cards} colors={colors} labels={labels} fill />
            ) : (
              <div className="grid gap-4">
                <EvCurve report={acting} />
                <EvAtStake report={acting} />
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};

/** The sidebar's report panel, with the states around the document. */
export const ReportPanel: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className = "" }) => (
  <section className={`${PANEL} flex min-h-0 flex-col p-2.5 ${className}`} aria-label="Ranges">
    {children}
  </section>
);
