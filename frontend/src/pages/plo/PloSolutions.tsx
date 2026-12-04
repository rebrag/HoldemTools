// src/pages/plo/PloSolutions.tsx
//
// /plo: walk a solved Pot-Limit Omaha spot one decision at a time.
//
// A PLO node cannot be drawn the way /solutions draws a hold'em one. There is
// no 13x13 grid of 169 hand classes: a full-range river holds 178,365 four-card
// hands a seat, which is more than a browser should be sent, let alone shown.
// So the page asks the API for one decision in three small documents - the
// tree (who acts, the pot, the actions), the strategy (each action's frequency
// and its top hands) and the range report (EV per seat, the range by card) -
// and those are GTO Wizard's three documents, field for field
// (docs/reference/gtowizard-api/, lib/plo/spot.ts). The selecting and the
// aggregating happen where the artifact is, in `engine spot`.
//
// The spot is in the URL (?solve=...&river_actions=X-R0.5), in the request's
// own field names, so a decision is a link.
//
// URL-only, like /compare and /multiway: there is no navbar slot. What it
// lists is the signed-in user's own PLO solves from /solver, whose documents
// the worker wrote at solve time and the API serves from storage - and, on a
// developer's machine, the artifacts in Engine:LocalArtifactsDir, read by the
// engine on request. The page cannot tell the two apart and does not need to.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { User } from "firebase/auth";
import { Link, useSearchParams } from "react-router-dom";
import { ArrowLeft, ChevronRight, Play } from "lucide-react";
import LoadingIndicator from "@/components/LoadingIndicator";
import LoginSignupModal from "@/components/LoginSignupModal";
import PlayingCard from "@/components/PlayingCard";
import { getColorForAction } from "@/lib/solver/utils";
import {
  fetchNextActions,
  fetchPlayers,
  fetchPloSolves,
  fetchSolution,
  type SolvesResult,
} from "@/lib/plo/ploApi";
import {
  actionLabel,
  actionPotShare,
  addressKey,
  addressTrail,
  appendAction,
  canFollow,
  handCards,
  lineSteps,
  mostPlayed,
  paletteLabel,
  percent,
  readAddress,
  rootAddress,
  solveName,
  stoppedEarlyText,
  toCall,
  trimAmount,
  truncateAddress,
  whyNotFollow,
  writeAddress,
  type ActionSolution,
  type NextActionsResponse,
  type PlayerReport,
  type PlayersResponse,
  type PloSolve,
  type ReportRow,
  type SolutionResponse,
  type SpotAction,
  type SpotAddress,
  type SpotGame,
} from "@/lib/plo/spot";

const panel =
  "rounded-2xl border border-white/10 bg-slate-900/90 shadow-lg shadow-black/20 backdrop-blur-sm";
const heading = "text-xs font-semibold uppercase tracking-wide text-slate-400";

/** Rows asked for per action: GTO Wizard's own default, and the API's ceiling. */
const HAND_LIMIT = 200;
const HAND_LIMIT_MORE = 1000;
/** Hands with less of themselves left in the range than this are not listed:
 *  GTO Wizard's own default. At 0 a fold's list, where every EV ties at zero,
 *  opens on hands that are barely there. */
const WEIGHT_FROM = 0.01;

const colorOf = (action: SpotAction): string => getColorForAction(paletteLabel(action));

/* ───────────────────────────── small pieces ────────────────────────────── */

const SUIT: Record<string, { glyph: string; className: string }> = {
  s: { glyph: "♠", className: "text-slate-200" },
  h: { glyph: "♥", className: "text-rose-400" },
  d: { glyph: "♦", className: "text-sky-400" },
  c: { glyph: "♣", className: "text-emerald-400" },
};

/** A hand as text, four-colour: dense enough for a long list on a phone. */
const HandText: React.FC<{ hand: string }> = React.memo(({ hand }) => (
  <span className="whitespace-nowrap font-mono text-[13px] font-semibold tracking-tight" aria-label={hand}>
    {handCards(hand).map((card, i) => {
      const suit = SUIT[card[1]] ?? SUIT.s;
      return (
        <span key={i} className={suit.className}>
          {card[0]}
          {suit.glyph}
        </span>
      );
    })}
  </span>
));
HandText.displayName = "HandText";

/** One bar split by action: widths are shares of the whole, in the order given. */
const SplitBar: React.FC<{
  parts: { key: string; share: number; color: string; title: string }[];
  className?: string;
}> = ({ parts, className = "h-2.5" }) => (
  <div className={`flex w-full overflow-hidden rounded-full bg-slate-800 ${className}`}>
    {parts.map((part) => (
      <div
        key={part.key}
        title={part.title}
        className="h-full transition-[width] duration-300 ease-out"
        style={{ width: `${Math.max(0, Math.min(1, part.share)) * 100}%`, backgroundColor: part.color }}
      />
    ))}
  </div>
);

const Stat: React.FC<{ label: string; children: React.ReactNode; testId?: string }> = ({ label, children, testId }) => (
  <div className="min-w-0" data-testid={testId}>
    <div className="text-[11px] uppercase tracking-wide text-slate-400">{label}</div>
    <div className="truncate text-sm font-semibold text-slate-100">{children}</div>
  </div>
);

const Shell: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="mx-auto w-full max-w-6xl px-3 pb-16 pt-4 text-slate-200 sm:px-4">
    <h1 className="text-xl font-extrabold tracking-tight text-white">PLO Solutions</h1>
    <p className="mb-4 text-sm text-emerald-50/80">
      Pot-Limit Omaha spots, solved exactly. Follow a line and read the strategy at each decision.
    </p>
    {children}
  </div>
);

/* ───────────────────────────── the sections ────────────────────────────── */

const SolveHeader: React.FC<{
  solves: PloSolve[];
  solve: PloSolve;
  onPick: (id: string) => void;
}> = ({ solves, solve, onPick }) => {
  const stoppedEarly = stoppedEarlyText(solve);
  return (
    <div className={`${panel} p-3 sm:p-4`} data-testid="plo-solve">
      {solve.label && (
        <h2 className="mb-2 truncate text-sm font-bold text-white" data-testid="plo-solve-name" title={solve.label}>
          {solve.label}
        </h2>
      )}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
        <div className="flex gap-1" aria-label={`Board ${solve.board}`} data-testid="plo-board">
          {handCards(solve.board).map((card) => (
            <PlayingCard key={card} code={card} size="sm" />
          ))}
        </div>
        <Stat label="Pot">{trimAmount(solve.pot)} bb</Stat>
        {solve.players.map((p) => (
          <Stat key={p.position} label={`${p.position} stack`}>
            {p.stack != null ? `${trimAmount(p.stack)} bb` : "-"}
          </Stat>
        ))}
        {solve.exploitable_pct_pot != null && (
          <Stat label="Accuracy" testId="plo-accuracy">
            {solve.exploitable_pct_pot.toFixed(solve.exploitable_pct_pot < 0.1 ? 3 : 2)}% of pot
          </Stat>
        )}
        {solves.length > 1 && (
          <label className="ml-auto flex min-w-0 flex-col text-[11px] uppercase tracking-wide text-slate-400">
            Solved spot
            <select
              value={solve.id}
              onChange={(e) => onPick(e.target.value)}
              data-testid="plo-solve-picker"
              className="mt-0.5 max-w-[16rem] rounded-lg border border-white/10 bg-slate-950/60 px-2 py-1.5 text-sm normal-case tracking-normal text-slate-100 focus:border-emerald-400/60 focus:outline-none"
            >
              {solves.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.board} - {solveName(s)}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {stoppedEarly && (
        <p className="mt-2 text-xs text-amber-200/90" data-testid="plo-stopped-early">
          {stoppedEarly} This is the strategy it had reached.
        </p>
      )}
      <dl className="mt-3 grid gap-x-6 gap-y-1 text-xs text-slate-400 sm:grid-cols-2">
        {solve.players.map((p) => (
          <div key={p.position} className="flex min-w-0 gap-2" data-testid="plo-range" data-position={p.position}>
            <dt className="shrink-0 font-semibold text-slate-300">{p.position} range</dt>
            <dd className="min-w-0 truncate" title={p.range ?? ""}>
              {p.range === "*" ? "every hand" : (p.range ?? "-")}
              {p.num_hands != null && <span className="text-slate-500"> ({p.num_hands.toLocaleString()} hands)</span>}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
};

/** The line so far. Each step goes back to the decision that followed it. */
const LineStrip: React.FC<{
  address: SpotAddress;
  trail: (NextActionsResponse | undefined)[];
  onGo: (address: SpotAddress) => void;
}> = ({ address, trail, onGo }) => {
  const steps = lineSteps(address);
  const chip =
    "inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-sm font-semibold transition-colors active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60";
  const idle = "border-white/10 bg-slate-800/70 text-slate-200 hover:border-emerald-400/50";
  const current = "border-emerald-400/60 bg-emerald-400/10 text-emerald-100";
  return (
    <nav className="flex flex-wrap items-center gap-1.5" aria-label="Line" data-testid="plo-line">
      {steps.length > 0 && (
        <button
          type="button"
          onClick={() => onGo(truncateAddress(address, steps.length - 1))}
          className={`${chip} ${idle}`}
          aria-label="Back one action"
          data-testid="plo-back"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden />
        </button>
      )}
      <button
        type="button"
        onClick={() => onGo(truncateAddress(address, 0))}
        className={`${chip} ${steps.length === 0 ? current : idle}`}
        aria-current={steps.length === 0 ? "step" : undefined}
        data-testid="plo-line-step"
        data-step="0"
      >
        River
      </button>
      {steps.map((step, i) => {
        // The action taken at step i is one of the actions offered at the
        // decision before it; until that decision has loaded, show the code.
        const taken = trail[i]?.next_actions.available_actions.find((a) => a.action.code === step.code)?.action;
        const isCurrent = i === steps.length - 1;
        return (
          <React.Fragment key={i}>
            <ChevronRight className="h-4 w-4 shrink-0 text-slate-500" aria-hidden />
            <button
              type="button"
              onClick={() => onGo(truncateAddress(address, i + 1))}
              className={`${chip} ${isCurrent ? current : idle}`}
              aria-current={isCurrent ? "step" : undefined}
              data-testid="plo-line-step"
              data-step={i + 1}
              data-code={step.code}
            >
              {taken ? (
                <>
                  <span className="text-xs font-medium text-slate-400">{taken.position}</span>
                  {actionLabel(taken)}
                </>
              ) : (
                step.code
              )}
            </button>
          </React.Fragment>
        );
      })}
    </nav>
  );
};

const ToAct: React.FC<{ game: SpotGame }> = ({ game }) => {
  const call = toCall(game);
  return (
    <div className="flex flex-wrap items-end gap-x-6 gap-y-2" data-testid="plo-to-act">
      <div>
        <div className={heading}>To act</div>
        <div className="text-lg font-extrabold text-white" data-testid="plo-active">
          {game.active_position}
        </div>
      </div>
      <Stat label="Pot" testId="plo-pot">
        {trimAmount(game.pot)} bb
      </Stat>
      {call > 0 && (
        <Stat label="To call" testId="plo-to-call">
          {trimAmount(call)} bb ({percent(Number(game.pot_odds), 0)} pot odds)
        </Stat>
      )}
      {game.players.map((p) => (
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

const ActionTiles: React.FC<{
  actions: ActionSolution[];
  selected: string | null;
  onSelect: (code: string) => void;
  onPlay: (action: SpotAction) => void;
}> = ({ actions, selected, onSelect, onPlay }) => (
  <div data-testid="plo-strategy">
    <SplitBar
      className="h-3"
      parts={actions.map((a) => ({
        key: a.action.code,
        share: a.overall_frequency,
        color: colorOf(a.action),
        title: `${actionLabel(a.action)} ${percent(a.overall_frequency)}`,
      }))}
    />
    <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
      {actions.map((a) => {
        const isSelected = a.action.code === selected;
        const share = actionPotShare(a.action);
        const blocked = whyNotFollow(a.action);
        return (
          <div
            key={a.action.code}
            className={`overflow-hidden rounded-xl border transition-colors ${
              isSelected ? "border-emerald-400/70 bg-slate-800" : "border-white/10 bg-slate-800/60"
            }`}
            data-testid="plo-action"
            data-code={a.action.code}
          >
            <button
              type="button"
              onClick={() => onSelect(a.action.code)}
              aria-pressed={isSelected}
              className="block w-full px-3 pb-2 pt-2.5 text-left transition-transform active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60"
              data-testid="plo-action-select"
            >
              <span className="flex items-center gap-2">
                <span className="h-3 w-3 shrink-0 rounded-sm" style={{ backgroundColor: colorOf(a.action) }} aria-hidden />
                <span className="truncate text-sm font-semibold text-white">{actionLabel(a.action)}</span>
              </span>
              <span className="mt-1 block text-2xl font-extrabold tabular-nums text-white" data-testid="plo-action-frequency">
                {percent(a.overall_frequency)}
              </span>
              <span className="block text-xs text-slate-400">
                {a.total_combos.toLocaleString(undefined, { maximumFractionDigits: 1 })} combos
                {share && ` · ${share}`}
              </span>
            </button>
            <button
              type="button"
              onClick={() => onPlay(a.action)}
              disabled={!canFollow(a.action)}
              title={blocked ?? `See ${a.action.next_position ?? "the next seat"}'s decision after this`}
              className="flex w-full items-center justify-center gap-1.5 border-t border-white/10 px-3 py-1.5 text-xs font-semibold text-emerald-200 transition-colors hover:bg-emerald-400/10 active:scale-[0.98] disabled:cursor-default disabled:text-slate-500 disabled:hover:bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/60"
              data-testid="plo-play"
            >
              {canFollow(a.action) ? (
                <>
                  <Play className="h-3 w-3" aria-hidden />
                  Play this
                </>
              ) : a.action.is_showdown ? (
                "Showdown"
              ) : a.action.is_hand_end ? (
                "Hand over"
              ) : (
                "Next street"
              )}
            </button>
          </div>
        );
      })}
    </div>
  </div>
);

const HandsTable: React.FC<{
  solution: ActionSolution;
  limit: number;
  onMore: () => void;
}> = ({ solution, limit, onMore }) => {
  const { hands, total_hands_rows_count: total } = solution;
  return (
    <div data-testid="plo-hands" data-code={solution.action.code}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className={heading}>{actionLabel(solution.action)}: hands by EV</h2>
        <span className="text-xs text-slate-400" data-testid="plo-hands-count">
          {hands.length.toLocaleString()} of {total.toLocaleString()}
        </span>
      </div>
      {hands.length === 0 ? (
        <p className="mt-3 text-sm text-slate-400" data-testid="plo-hands-none">
          No hand takes this action here.
        </p>
      ) : (
        <div className="mt-2 max-h-[28rem] overflow-y-auto rounded-lg border border-white/5">
          <table className="w-full text-right text-sm tabular-nums">
            <thead className="sticky top-0 bg-slate-900 text-[11px] uppercase tracking-wide text-slate-400">
              <tr>
                <th className="px-2 py-1.5 text-left font-semibold">Hand</th>
                <th className="px-2 py-1.5 font-semibold" title="How much of this hand is in the range here">
                  Weight
                </th>
                <th className="px-2 py-1.5 font-semibold" title="How often the hand takes this action">
                  Freq
                </th>
                <th className="px-2 py-1.5 font-semibold" title="The hand's EV taking this action, in big blinds">
                  EV
                </th>
                <th
                  className="hidden px-2 py-1.5 font-semibold sm:table-cell"
                  title="This action's EV minus the best other action's"
                >
                  vs next best
                </th>
              </tr>
            </thead>
            <tbody>
              {hands.map((h) => (
                <tr key={h.hand} className="border-t border-white/5 odd:bg-slate-800/30" data-testid="plo-hand-row">
                  <td className="px-2 py-1 text-left">
                    <HandText hand={h.hand} />
                  </td>
                  <td className="px-2 py-1 text-slate-300">{h.weight.toFixed(2)}</td>
                  <td className="px-2 py-1 text-slate-100">{percent(h.frequency, 0)}</td>
                  <td className="px-2 py-1 font-semibold text-white">{h.ev.toFixed(2)}</td>
                  <td className={`hidden px-2 py-1 sm:table-cell ${h.ev_diff >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
                    {h.ev_diff >= 0 ? "+" : ""}
                    {h.ev_diff.toFixed(2)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {hands.length < total && limit < HAND_LIMIT_MORE && (
        <button
          type="button"
          onClick={onMore}
          className="mt-2 rounded-lg border border-white/10 px-3 py-1.5 text-xs font-semibold text-slate-200 transition-colors hover:border-emerald-400/50 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
          data-testid="plo-hands-more"
        >
          Show the top {Math.min(HAND_LIMIT_MORE, total).toLocaleString()}
        </button>
      )}
    </div>
  );
};

const RANK_NAME: Record<string, string> = { T: "10", J: "J", Q: "Q", K: "K", A: "A" };

/** The acting seat's range by card: how much of it holds each rank, and what
 *  the hands holding it do. */
const ByCard: React.FC<{ rows: ReportRow[]; colors: Map<string, string>; labels: Map<string, string> }> = ({
  rows,
  colors,
  labels,
}) => {
  // The engine lists ranks from the deuce up; a poker player reads ace first.
  const ordered = useMemo(() => [...rows].reverse(), [rows]);
  return (
    <div data-testid="plo-by-card">
      <h3 className={heading}>Range by card</h3>
      <div className="mt-2 grid gap-x-6 gap-y-1 sm:grid-cols-2">
        {ordered.map((row) => (
          <div key={row.name} className="flex items-center gap-2 text-xs" data-testid="plo-card-row" data-card={row.name}>
            <span className="w-5 shrink-0 text-center text-sm font-bold text-white">{RANK_NAME[row.name] ?? row.name}</span>
            <span className="w-11 shrink-0 text-right tabular-nums text-slate-300" title="Share of the range holding this rank">
              {percent(row.range_ratio, 0)}
            </span>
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
      <h3 className={heading}>EV across the range</h3>
      <svg viewBox={`0 0 ${w} ${h}`} className="mt-2 h-20 w-full" preserveAspectRatio="none" role="img"
        aria-label={`EV from ${low.toFixed(2)} to ${high.toFixed(2)} big blinds, weakest hand to strongest`}>
        <path d={path} fill="none" stroke="#34d399" strokeWidth="2" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="flex justify-between text-[11px] text-slate-400">
        <span>
          weakest <span className="font-semibold text-slate-200">{low.toFixed(2)}</span>
        </span>
        <span>
          median <span className="font-semibold text-slate-200">{median.ev.toFixed(2)}</span>
        </span>
        <span>
          strongest <span className="font-semibold text-slate-200">{high.toFixed(2)}</span>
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
      <h3 className={heading}>How much the choice matters</h3>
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
      <div className="mt-1 flex justify-between text-[11px] text-slate-400">
        <span>{stats.total_min.toFixed(2)} bb</span>
        <span>best action over second best, by range weight</span>
        <span>{stats.total_max.toFixed(2)} bb</span>
      </div>
    </div>
  );
};

const RangeReport: React.FC<{
  players: PlayersResponse;
  colors: Map<string, string>;
  labels: Map<string, string>;
}> = ({ players, colors, labels }) => {
  const acting = players.players_report.find((p) => p.player.position === players.game.active_position);
  return (
    <div data-testid="plo-report">
      <div className="grid gap-2 sm:grid-cols-2">
        {players.players_report.map((p) => (
          <div
            key={p.player.position}
            className={`rounded-xl border px-3 py-2 ${
              p === acting ? "border-emerald-400/40 bg-emerald-400/5" : "border-white/10 bg-slate-800/50"
            }`}
            data-testid="plo-report-seat"
            data-position={p.player.position}
          >
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-sm font-bold text-white">{p.player.position}</span>
              <span className="text-xs text-slate-400">
                {p.num_combos.toLocaleString(undefined, { maximumFractionDigits: 1 })} combos
              </span>
            </div>
            <div className="text-lg font-extrabold tabular-nums text-white" data-testid="plo-report-ev">
              {p.ev.toFixed(2)} <span className="text-xs font-medium text-slate-400">bb EV</span>
            </div>
          </div>
        ))}
      </div>
      {acting && acting.single_cards.length > 0 && (
        <div className="mt-4 grid gap-5 lg:grid-cols-2">
          <ByCard rows={acting.single_cards} colors={colors} labels={labels} />
          <div className="grid gap-5">
            <EvCurve report={acting} />
            <EvAtStake report={acting} />
          </div>
        </div>
      )}
    </div>
  );
};

/* ───────────────────────────── the page ────────────────────────────────── */

type Loaded<T> = { key: string; data?: T; error?: string };

const PloSolutions: React.FC<{ user?: User | null }> = ({ user }) => {
  const signedIn = !!user;
  const [searchParams, setSearchParams] = useSearchParams();
  const [showLogin, setShowLogin] = useState(false);

  const address = useMemo(() => readAddress(searchParams), [searchParams]);
  const key = addressKey(address);
  const go = useCallback(
    (next: SpotAddress, replace = false) => setSearchParams(writeAddress(next), { replace }),
    [setSearchParams]
  );

  /* The solved spots there are. */
  const [solves, setSolves] = useState<SolvesResult | null>(null);
  useEffect(() => {
    if (!signedIn) return;
    let alive = true;
    void fetchPloSolves().then((result) => {
      if (alive) setSolves(result);
    });
    return () => {
      alive = false;
    };
  }, [signedIn]);

  const list = solves?.state === "ok" ? solves.solves : null;
  const solve = list?.find((s) => s.id === address.solve) ?? null;
  // No spot named, or one that is not there: open the newest.
  useEffect(() => {
    if (list && list.length > 0 && !solve) go(rootAddress(list[0].id), true);
  }, [list, solve, go]);

  /* The tree: one small document per decision from the root to here, kept, so
     the line strip can name every action taken and going back costs nothing. */
  const trailCache = useRef(new Map<string, NextActionsResponse>());
  const [, setTrailVersion] = useState(0);
  const [treeError, setTreeError] = useState<Loaded<never> | null>(null);
  const trailAddresses = useMemo(() => addressTrail(address), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!signedIn || !solve) return;
    const controller = new AbortController();
    for (const step of trailAddresses) {
      const stepKey = addressKey(step);
      if (trailCache.current.has(stepKey)) continue;
      fetchNextActions(step, controller.signal)
        .then((doc) => {
          trailCache.current.set(stepKey, doc);
          setTrailVersion((v) => v + 1);
        })
        .catch((e: unknown) => {
          if (controller.signal.aborted) return;
          // Only the decision being looked at fails the page; an earlier one
          // just leaves its step showing the action's code.
          if (stepKey === key) setTreeError({ key, error: e instanceof Error ? e.message : "This spot could not be loaded." });
        });
    }
    return () => controller.abort();
  }, [signedIn, solve, trailAddresses, key]);
  const trail = trailAddresses.map((a) => trailCache.current.get(addressKey(a)));
  const tree = trail[trail.length - 1];

  /* The strategy and the range report for the decision being looked at. */
  const [limit, setLimit] = useState(HAND_LIMIT);
  const [solution, setSolution] = useState<Loaded<SolutionResponse> | null>(null);
  const [players, setPlayers] = useState<Loaded<PlayersResponse> | null>(null);
  useEffect(() => setLimit(HAND_LIMIT), [key]);
  useEffect(() => {
    if (!signedIn || !solve) return;
    const controller = new AbortController();
    const solutionKey = `${key}#${limit}`;
    fetchSolution(address, { limit, weight_from: WEIGHT_FROM, show_zero_action_combos: false }, controller.signal)
      .then((data) => setSolution({ key: solutionKey, data }))
      .catch((e: unknown) => {
        if (!controller.signal.aborted)
          setSolution({ key: solutionKey, error: e instanceof Error ? e.message : "The strategy could not be loaded." });
      });
    return () => controller.abort();
  }, [signedIn, solve, key, limit]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!signedIn || !solve) return;
    const controller = new AbortController();
    fetchPlayers(address, controller.signal)
      .then((data) => setPlayers({ key, data }))
      .catch((e: unknown) => {
        if (!controller.signal.aborted)
          setPlayers({ key, error: e instanceof Error ? e.message : "The range report could not be loaded." });
      });
    return () => controller.abort();
  }, [signedIn, solve, key]); // eslint-disable-line react-hooks/exhaustive-deps

  // A response belongs to the decision it was asked for. The strategy of the
  // decision just left stays on screen under a new limit, never under a new line.
  const strategy = solution?.key.startsWith(`${key}#`) ? solution : null;
  const report = players?.key === key ? players : null;
  const actions = strategy?.data?.action_solutions ?? null;

  const [picked, setPicked] = useState<{ key: string; code: string } | null>(null);
  const selected = (picked?.key === key ? picked.code : null) ?? (actions ? mostPlayed(actions) : null);
  const selectedSolution = actions?.find((a) => a.action.code === selected) ?? null;

  const { colors, labels } = useMemo(() => {
    const colorMap = new Map<string, string>();
    const labelMap = new Map<string, string>();
    for (const a of tree?.next_actions.available_actions ?? []) {
      colorMap.set(a.action.code, colorOf(a.action));
      labelMap.set(a.action.code, actionLabel(a.action));
    }
    return { colors: colorMap, labels: labelMap };
  }, [tree]);

  /* ---- gates ---- */
  if (!signedIn) {
    return (
      <Shell>
        <div className={`${panel} max-w-md p-5`} data-testid="plo-signed-out">
          <p className="text-base font-semibold text-white">Sign in to see PLO solutions</p>
          <p className="mt-2 text-sm text-slate-300">Solved spots are served to signed-in accounts.</p>
          <button
            type="button"
            onClick={() => setShowLogin(true)}
            className="mt-4 rounded-lg bg-emerald-400 px-4 py-2 text-sm font-semibold text-slate-900 transition-colors hover:bg-emerald-300 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
          >
            Sign in
          </button>
        </div>
        <LoginSignupModal open={showLogin} onClose={() => setShowLogin(false)} />
      </Shell>
    );
  }
  if (!solves) {
    return (
      <Shell>
        <LoadingIndicator variant="ring" size={20} className="text-emerald-100/60" />
      </Shell>
    );
  }
  if (solves.state === "off") {
    return (
      <Shell>
        <div className={`${panel} max-w-md p-5`} data-testid="plo-off">
          <p className="text-base font-semibold text-white">Not switched on yet</p>
          <p className="mt-2 text-sm text-slate-300">PLO solutions are not switched on for this site yet.</p>
        </div>
      </Shell>
    );
  }
  if (solves.state === "error") {
    return (
      <Shell>
        <div className={`${panel} max-w-md p-5 text-sm text-rose-200`} data-testid="plo-error" role="alert">
          {solves.message}
        </div>
      </Shell>
    );
  }
  if (solves.solves.length === 0) {
    return (
      <Shell>
        <div className={`${panel} max-w-md p-5`} data-testid="plo-empty">
          <p className="text-base font-semibold text-white">No solved spots yet</p>
          <p className="mt-2 text-sm text-slate-300">
            You have no solved PLO spots. Build a river in the Solver and it shows up here when it is done.
          </p>
          <Link
            to="/solver"
            data-testid="plo-to-solver"
            className="mt-4 inline-flex rounded-lg bg-emerald-400 px-4 py-2 text-sm font-semibold text-slate-900 transition-colors hover:bg-emerald-300 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
          >
            Open the Solver
          </Link>
        </div>
      </Shell>
    );
  }
  if (!solve) {
    return (
      <Shell>
        <LoadingIndicator variant="ring" size={20} className="text-emerald-100/60" />
      </Shell>
    );
  }

  const failed = treeError?.key === key ? treeError.error : null;
  const busy = <LoadingIndicator variant="ring" size={18} className="text-emerald-100/60" />;

  return (
    <Shell>
      <div className="grid gap-3">
        <SolveHeader solves={solves.solves} solve={solve} onPick={(id) => go(rootAddress(id))} />

        <div className={`${panel} grid gap-4 p-3 sm:p-4`}>
          <LineStrip address={address} trail={trail} onGo={go} />
          {failed ? (
            <div className="text-sm text-rose-200" data-testid="plo-spot-error" role="alert">
              <p>{failed}</p>
              <button
                type="button"
                onClick={() => go(rootAddress(solve.id))}
                className="mt-2 rounded-lg border border-white/10 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:border-emerald-400/50"
              >
                Back to the start
              </button>
            </div>
          ) : tree ? (
            <ToAct game={tree.next_actions.game} />
          ) : (
            busy
          )}
        </div>

        {!failed && (
          <>
            <div className={`${panel} grid gap-4 p-3 sm:p-4`}>
              <h2 className={heading}>Strategy</h2>
              {strategy?.error ? (
                <p className="text-sm text-rose-200" role="alert" data-testid="plo-strategy-error">
                  {strategy.error}
                </p>
              ) : actions ? (
                <>
                  <ActionTiles
                    actions={actions}
                    selected={selected}
                    onSelect={(code) => setPicked({ key, code })}
                    onPlay={(action) =>
                      tree && go(appendAction(address, tree.next_actions.game.current_street.type, action.code))
                    }
                  />
                  {selectedSolution && (
                    <HandsTable solution={selectedSolution} limit={limit} onMore={() => setLimit(HAND_LIMIT_MORE)} />
                  )}
                </>
              ) : (
                busy
              )}
            </div>

            <div className={`${panel} grid gap-4 p-3 sm:p-4`}>
              <h2 className={heading}>Ranges</h2>
              {report?.error ? (
                <p className="text-sm text-rose-200" role="alert" data-testid="plo-report-error">
                  {report.error}
                </p>
              ) : report?.data ? (
                <RangeReport players={report.data} colors={colors} labels={labels} />
              ) : (
                busy
              )}
            </div>
          </>
        )}
      </div>
    </Shell>
  );
};

export default PloSolutions;
