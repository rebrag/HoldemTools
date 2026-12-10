// src/pages/plo/PloSolveBox.tsx
//
// The PLO half of the solution box (pages/solver/SolutionBox) at the head of
// the line strip: which solved spot is open, what it is, how good it is, and
// the way to another one. The frame is the one /solutions' sim sits in, so the
// two pages read as one tool.
//
// What qualifies every number on the page is said here, on the page - an
// accuracy, "Stopped early", "Sampled" - and the sentences behind those, with
// the two ranges, are behind the "i" (in the drawer, on a phone).
import React, { useState } from "react";
import { Link } from "react-router-dom";
import { Plus } from "lucide-react";
import SolutionBox, { DRAWER_HEADING } from "@/pages/solver/SolutionBox";
import { replayOpenUrl } from "@/lib/handHistoryLinks";
import {
  boardCards,
  dealCount,
  isHandSolve,
  sampledText,
  solveName,
  stoppedEarlyText,
  streetOfBoard,
  trimAmount,
  type PloSolve,
} from "@/lib/plo/spot";

const accuracyText = (pct: number): string => `${pct.toFixed(pct < 0.1 ? 3 : 2)}% of pot`;

const badge = "inline-flex items-center rounded-full border px-1.5 py-px text-[10px] font-semibold leading-tight";

/** Which half of Solutions the box is on. "holdem" is a hold'em solve read a
 *  decision at a time (three or more players, /solutions/multiway): the same
 *  box, with the game's own words. */
export type SolveBoxGame = "plo" | "holdem";

/** What the seats have behind, as one fact: one number when they all have the
 *  same (every PLO solve), the shortest and the deepest otherwise. */
function stacksFact(solve: PloSolve): string | null {
  const stacks = solve.players.flatMap((p) => (p.stack != null && Number.isFinite(Number(p.stack)) ? [Number(p.stack)] : []));
  if (stacks.length === 0) return null;
  const low = Math.min(...stacks);
  const high = Math.max(...stacks);
  return low === high ? `${trimAmount(low)} bb behind` : `${trimAmount(low)}-${trimAmount(high)} bb behind`;
}

const Details: React.FC<{ solve: PloSolve; game: SolveBoxGame }> = ({ solve, game }) => {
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
      {isHandSolve(solve) && (
        <p className="text-sm text-slate-300" data-testid="plo-from-hand">
          Queued from a hand you recorded, with the pot and{" "}
          {game === "plo" ? "the shorter stack" : "each player's stack"} from the hand and the ranges chosen when it
          was queued.
          {solve.hand_history_id != null && (
            <>
              {" "}
              <a
                href={replayOpenUrl(String(solve.hand_history_id))}
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium text-emerald-300 underline-offset-2 hover:underline"
                data-testid="plo-hand-replay"
              >
                Replay the hand
              </a>
            </>
          )}
        </p>
      )}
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
              {p.preset ? (
                // A whole preflop range, named rather than written out.
                <span className="font-sans" data-testid="plo-range-preset">
                  Preset: {p.preset.name ?? "a range that is no longer in the catalogue"}
                </span>
              ) : p.range === "*" ? (
                "every hand"
              ) : (
                (p.range ?? "-")
              )}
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
  /** Default "plo". */
  game?: SolveBoxGame;
}> = ({ solves, solve, onPick, game = "plo" }) => {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const stoppedEarly = stoppedEarlyText(solve);
  const sampled = sampledText(solve);
  const street = streetOfBoard(boardCards(solve.board).length);
  const stacks = stacksFact(solve);
  /* A hold'em solve of this kind comes from a recorded hand and nowhere else,
     so the way to another one is the recorder, not the Solver. */
  const another =
    game === "plo"
      ? { to: "/solver", label: "Solve another spot" }
      : { to: "/hand-history/create", label: "Record a hand to solve" };
  const name = solve.label || solveName(solve);

  const fromHand = isHandSolve(solve);

  const facts = [
    game === "plo" ? `PLO ${street.toLowerCase()}` : `${solve.players.length}-way hold'em ${street.toLowerCase()}`,
    `pot ${trimAmount(solve.pot)} bb`,
    ...(stacks ? [stacks] : []),
  ];

  /* A phone's card has one line under the name, and what must not be missed
     goes on it: that the solve stopped short, or that its numbers are sampled. */
  const note = stoppedEarly ? (
    <span className="font-semibold text-amber-200">Stopped early</span>
  ) : sampled ? (
    <span className="font-semibold text-sky-200">Sampled</span>
  ) : solve.exploitable_pct_pot != null ? (
    <span className="text-emerald-200">{accuracyText(solve.exploitable_pct_pot)}</span>
  ) : undefined;

  const badges =
    fromHand || solve.exploitable_pct_pot != null || stoppedEarly || (sampled && solve.sampled) ? (
      <>
        {fromHand && (
          <span
            className={`${badge} border-white/15 bg-white/5 text-slate-200`}
            title="Queued from a hand you recorded"
            data-testid="plo-from-hand-badge"
          >
            From a hand
          </span>
        )}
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
          <span className={`${badge} border-sky-400/30 bg-sky-400/10 text-sky-200`} title={sampled} data-testid="plo-sampled">
            {dealCount(solve.sampled.deals)} sampled deals
          </span>
        )}
      </>
    ) : undefined;

  /* The way to another solved spot, and to solving one. `roomy` is the
     drawer's: the same two controls at a size a thumb can hit. */
  const picker = (roomy: boolean) => (
    <>
      {solves.length > 1 && (
        <select
          value={solve.id}
          onChange={(e) => {
            setDrawerOpen(false);
            onPick(e.target.value);
          }}
          aria-label="Solved spot"
          data-testid="plo-solve-picker"
          className={`min-w-0 rounded-lg border border-hairline bg-white/5 px-2 text-slate-100 shadow-sm transition-colors hover:border-white/25 hover:bg-white/10 focus:border-accent/60 focus:outline-none focus:ring-1 focus:ring-accent/40 ${
            roomy ? "h-11 w-full flex-none text-sm" : "h-9 flex-1 text-xs"
          }`}
        >
          {solves.map((s) => (
            <option key={s.id} value={s.id} className="bg-slate-900">
              {s.board} - {solveName(s)}
            </option>
          ))}
        </select>
      )}
      <Link
        to={another.to}
        title={another.label}
        aria-label={another.label}
        data-testid="plo-solve-another"
        className={`inline-flex items-center justify-center gap-1.5 rounded-lg border border-hairline bg-white/5 font-medium text-slate-300 shadow-sm transition-colors hover:border-emerald-400/50 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/60 ${
          roomy ? "h-11 px-3 text-sm" : "h-9 text-xs"
        } ${roomy ? "w-full flex-none" : solves.length > 1 ? "w-9 flex-shrink-0" : "min-w-0 flex-1 px-2"}`}
      >
        <Plus size={roomy ? 16 : 15} strokeWidth={2.2} className="flex-shrink-0 text-emerald-400" aria-hidden />
        {(roomy || solves.length <= 1) && <span className="truncate">{another.label}</span>}
      </Link>
    </>
  );

  return (
    <SolutionBox
      game={game}
      showSwitch
      switchHome={game === "holdem"}
      title={name}
      facts={facts}
      note={note}
      badges={badges}
      details={<Details solve={solve} game={game} />}
      controls={picker(false)}
      drawerControls={
        <section>
          <h3 className={DRAWER_HEADING}>Solved spot</h3>
          <div className="flex flex-col gap-2">{picker(true)}</div>
        </section>
      }
      drawerOpen={drawerOpen}
      onDrawerOpenChange={setDrawerOpen}
      resetKey={solve.id}
      testId="plo-solve"
      titleTestId={solve.label ? "plo-solve-name" : undefined}
    />
  );
};

export default PloSolveBox;
