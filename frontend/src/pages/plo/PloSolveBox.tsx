// src/pages/plo/PloSolveBox.tsx
//
// The box at the head of the strip, where /solutions has its sim panel: which
// solved spot is open, what it is, how good it is, and the way to another one.
// What qualifies every number on the page is said here, on the page - an
// accuracy, "Stopped early", "Sampled" - and the sentences behind those, with
// the two ranges, are one tap away in the details.
import React from "react";
import { Link } from "react-router-dom";
import InfoButton from "@/components/InfoButton";
import GameSwitch from "@/pages/solver/GameSwitch";
import {
  boardCards,
  dealCount,
  sampledText,
  solveName,
  stoppedEarlyText,
  streetOfBoard,
  trimAmount,
  type PloSolve,
} from "@/lib/plo/spot";

const accuracyText = (pct: number): string => `${pct.toFixed(pct < 0.1 ? 3 : 2)}% of pot`;

const badge = "inline-flex items-center rounded-full border px-1.5 py-px text-[10px] font-semibold leading-tight";

const Details: React.FC<{ solve: PloSolve }> = ({ solve }) => {
  const stoppedEarly = stoppedEarlyText(solve);
  const sampled = sampledText(solve);
  const row = "flex items-baseline justify-between gap-4 border-b border-white/5 py-1.5 text-sm";
  return (
    <div className="grid gap-4 text-slate-200" data-testid="plo-details">
      <dl>
        <div className={row}>
          <dt className="text-slate-400">Board</dt>
          <dd className="font-mono font-semibold">{boardCards(solve.board).join(" ")}</dd>
        </div>
        <div className={row}>
          <dt className="text-slate-400">Pot</dt>
          <dd className="tabular-nums">{trimAmount(solve.pot)} bb</dd>
        </div>
        {solve.exploitable_pct_pot != null && (
          <div className={row}>
            <dt className="text-slate-400">Accuracy</dt>
            <dd className="tabular-nums">{accuracyText(solve.exploitable_pct_pot)}</dd>
          </div>
        )}
        {solve.decision_node_count != null && (
          <div className={row}>
            <dt className="text-slate-400">Decisions</dt>
            <dd className="tabular-nums">{solve.decision_node_count.toLocaleString()}</dd>
          </div>
        )}
      </dl>
      {stoppedEarly && (
        <p className="text-sm text-amber-200/90" data-testid="plo-stopped-early-text">
          {stoppedEarly} This is the strategy it had reached.
        </p>
      )}
      {sampled && (
        <p className="text-sm text-sky-200/80" data-testid="plo-sampled-text">
          {sampled}
        </p>
      )}
      <dl className="grid gap-3">
        {solve.players.map((p) => (
          <div key={p.position} data-testid="plo-range" data-position={p.position}>
            <dt className="text-xs font-semibold uppercase tracking-wide text-slate-400">
              {p.position} range
              {p.stack != null && <span className="font-normal normal-case"> · {trimAmount(p.stack)} bb</span>}
              {p.num_hands != null && (
                <span className="font-normal normal-case"> · {p.num_hands.toLocaleString()} hands</span>
              )}
            </dt>
            <dd className="mt-1 break-words rounded-lg border border-white/10 bg-slate-950/50 px-2.5 py-2 font-mono text-xs text-slate-200">
              {p.range === "*" ? "every hand" : (p.range ?? "-")}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
};

const PloSolveBox: React.FC<{
  solves: PloSolve[];
  solve: PloSolve;
  onPick: (id: string) => void;
}> = ({ solves, solve, onPick }) => {
  const stoppedEarly = stoppedEarlyText(solve);
  const sampled = sampledText(solve);
  const street = streetOfBoard(boardCards(solve.board).length);
  const stack = solve.players.find((p) => p.stack != null)?.stack;
  return (
    <div
      className="relative flex h-full flex-col justify-between gap-1 rounded-xl border border-hairline bg-surface/85 p-2 shadow-md"
      data-testid="plo-solve"
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-xs font-semibold text-slate-100" title={solveName(solve)}>
            {solve.label ? <span data-testid="plo-solve-name">{solve.label}</span> : solveName(solve)}
          </h1>
          <div className="mt-0.5 truncate text-[10px] tabular-nums text-slate-400">
            PLO · {street} · pot {trimAmount(solve.pot)} bb{stack != null && ` · ${trimAmount(stack)} bb behind`}
          </div>
        </div>
        <GameSwitch current="plo" />
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {solve.exploitable_pct_pot != null && (
          <span
            className={`${badge} border-emerald-400/30 bg-emerald-400/10 text-emerald-200`}
            title="How far this strategy is from unexploitable, as a share of the pot"
            data-testid="plo-accuracy"
          >
            {accuracyText(solve.exploitable_pct_pot)}
          </span>
        )}
        {stoppedEarly && (
          <span
            className={`${badge} border-amber-400/40 bg-amber-500/15 text-amber-200`}
            title={`${stoppedEarly} This is the strategy it had reached.`}
            data-testid="plo-stopped-early"
          >
            Stopped early
            {solve.target_exploitable_pct != null && ` · target ${Number(solve.target_exploitable_pct.toFixed(3))}%`}
          </span>
        )}
        {sampled && solve.sampled && (
          <span
            className={`${badge} border-sky-400/30 bg-sky-400/10 text-sky-200`}
            title={sampled}
            data-testid="plo-sampled"
          >
            {dealCount(solve.sampled.deals)} sampled deals
          </span>
        )}
      </div>

      <div className="flex items-center gap-1.5">
        {solves.length > 1 ? (
          <select
            value={solve.id}
            onChange={(e) => onPick(e.target.value)}
            aria-label="Solved spot"
            data-testid="plo-solve-picker"
            className="h-8 min-w-0 flex-1 rounded-lg border border-white/10 bg-slate-950/60 px-2 text-xs text-slate-100 transition-colors hover:border-white/25 focus:border-emerald-400/60 focus:outline-none"
          >
            {solves.map((s) => (
              <option key={s.id} value={s.id}>
                {s.board} - {solveName(s)}
              </option>
            ))}
          </select>
        ) : (
          <Link
            to="/solver"
            className="inline-flex h-8 min-w-0 flex-1 items-center rounded-lg border border-white/10 bg-slate-950/60 px-2 text-xs font-medium text-slate-300 transition-colors hover:border-emerald-400/50 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
          >
            <span className="truncate">Solve another spot</span>
          </Link>
        )}
        <InfoButton title="About this solve" description={solveName(solve)} size="md" className="flex-shrink-0">
          <Details solve={solve} />
        </InfoButton>
      </div>
    </div>
  );
};

export default PloSolveBox;
