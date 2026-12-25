// src/pages/spots/MultiwaySolutions.tsx
//
// /solutions/multiway: a solved hold'em flop of three or more players, walked
// one decision at a time.
//
// It is hold'em, so the strategy is the 13x13 grid the rest of Solutions
// draws (DecisionMatrix, ActionSummary, HandBreakdown). But the solve is not
// a board in the Solution Library: a library board is two seats, `oop` and
// `ip`, in one bundle a street, and a three-way tree has neither of those. So
// it is read the way a Pot-Limit Omaha solve is - a small document per
// decision, under the solve's own id, with each later street published the
// first time somebody deals its card - and it walks the line with the code
// /solutions/plo does (pages/plo/useSpotWalk.ts), under the same line strip,
// table and solve box.
//
// What differs from PLO is the document. A hold'em range is 1,326 hands at
// most, so there is no "top 200 hands" list: the acting seat's whole range is
// published at every decision, and lib/spots/holdemGrid.ts rolls it up to the
// 169 classes here.
//
// The solve is on sampled deals with similar hands grouped past the flop (a
// solve from before 2026-12-10 grouped them on the flop too), so the page says
// "sampled" and how many deals, and never an accuracy it does not have. Its
// EVs are the acting seat's alone past two players: the seat table shows a
// dash for the others, as the document does.
import React, { useEffect, useMemo, useState } from "react";
import type { User } from "firebase/auth";
import { Link } from "react-router-dom";
import useElementSize from "@/hooks/useElementSize";
import useWindowDimensions from "@/hooks/useWindowDimensions";
import LoadingIndicator from "@/components/LoadingIndicator";
import LoginSignupModal from "@/components/LoginSignupModal";
import { PloPendingError, spotApi } from "@/lib/plo/ploApi";
import type { RangeResponse } from "@/lib/plo/range";
import {
  appendAction,
  appendDeal,
  boardCards,
  canFollow,
  dealCount,
  dealtCards,
  gameAfter,
  rootAddress,
  type SpotGame,
} from "@/lib/plo/spot";
import { buildHoldemView, heaviestClass } from "@/lib/spots/holdemGrid";
import DecisionMatrix from "@/pages/solver/DecisionMatrix";
import ActionSummary from "@/pages/solver/ActionSummary";
import HandBreakdown from "@/pages/solver/HandBreakdown";
import { SOLUTION_BOX_W } from "@/pages/solver/SolutionBox";
import PloLine from "@/pages/plo/PloLine";
import PloSolveBox from "@/pages/plo/PloSolveBox";
import { SeatTable, SpotTable, ToAct } from "@/pages/plo/PloSidebar";
import { Bone, FactsSkeleton, SeatTableSkeleton } from "@/pages/plo/PloSkeletons";
import { DealCard, Pending } from "@/pages/plo/SpotInterludes";
import { HEADING, PANEL } from "@/pages/plo/ploParts";
import { tableWidthFor } from "@/pages/plo/ploLayout";
import { openingGame, useSpotPending, useSpotWalk, type Loaded } from "@/pages/plo/useSpotWalk";

/** api/spots: every solve that is read a decision at a time, here only hold'em's. */
const api = spotApi({ base: "/api/spots", game: "nlhe" });

/** From this width the page is the dashboard; under it, stacked. */
const DASHBOARD_MIN_W = 1024;

const Shell: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="mx-auto w-full max-w-6xl px-3 pb-16 pt-4 text-slate-200 sm:px-4">
    <h1 className="text-xl font-extrabold tracking-tight text-white">Multiway Solutions</h1>
    <p className="mb-4 text-sm text-emerald-50/80">
      Hold'em flops of three or more players, solved from your recorded hands or built on the Solver page. Follow a
      line and read the strategy at each decision.
    </p>
    {children}
  </div>
);

/** The grid, the summary and the breakdown while their document is on the way. */
const StrategySkeleton: React.FC<{ stacked?: boolean }> = ({ stacked = false }) => (
  <div
    className={stacked ? "grid gap-2" : "flex min-h-0 min-w-0 flex-1 gap-3"}
    role="status"
    aria-label="Loading the strategy"
    data-testid="multiway-skeleton"
  >
    <div className={`${PANEL} flex min-h-0 flex-col gap-2 p-2 ${stacked ? "" : "flex-[2]"}`}>
      <Bone className={stacked ? "aspect-square w-full" : "min-h-0 w-full flex-1"} />
      <Bone className="h-12 w-full" />
    </div>
    {!stacked && (
      <div className={`${PANEL} flex min-w-[16rem] flex-1 flex-col gap-2 p-2`}>
        <Bone className="h-4 w-24" />
        <Bone className="min-h-0 w-full flex-1" />
      </div>
    )}
  </div>
);

const MultiwaySolutions: React.FC<{ user?: User | null }> = ({ user }) => {
  const signedIn = !!user;
  const [showLogin, setShowLogin] = useState(false);

  const walk = useSpotWalk({ signedIn, api });
  const { address, key, go, solves, solve, ownCards, trail, waiting, before, closing, tree, report, markPending, retry } =
    walk;

  /* The strategy: the acting seat's whole range at this decision. */
  const [range, setRange] = useState<Loaded<RangeResponse> | null>(null);
  useEffect(() => {
    if (!signedIn || !solve || waiting !== "no") return;
    const controller = new AbortController();
    api
      .fetchRangeOrWait(address, controller.signal)
      .then((data) => setRange({ key, data }))
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        if (e instanceof PloPendingError) return markPending(key, e);
        setRange({ key, error: e instanceof Error ? e.message : "The strategy could not be loaded." });
      });
    return () => controller.abort();
  }, [signedIn, solve, key, waiting, retry]); // eslint-disable-line react-hooks/exhaustive-deps
  const strategy = range?.key === key ? range : null;

  const pendingHere = useSpotPending(walk, !!(tree && strategy?.data && report?.data));

  const ownBoard = useMemo(() => (solve ? boardCards(solve.board) : []), [solve]);
  const cardsOut = useMemo(() => [...ownBoard, ...dealtCards(address, ownCards)], [ownBoard, key, ownCards]); // eslint-disable-line react-hooks/exhaustive-deps

  /* The range as the grid reads it. A document this page cannot read is said,
     not drawn wrong. */
  const view = useMemo(() => {
    if (!strategy?.data || !tree) return null;
    try {
      return {
        data: buildHoldemView(
          strategy.data,
          tree.next_actions.available_actions.map((a) => a.action),
          cardsOut
        ),
      };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "The strategy could not be read." };
    }
  }, [strategy, tree, cardsOut]);

  /* The hand whose combos the breakdown shows: the one pinned by a click, else
     the one under the pointer, else the one the range holds most of. */
  const [pinned, setPinned] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const opening = useMemo(() => (view?.data ? heaviestClass(view.data) : null), [view]);
  const breakdownHand = pinned ?? hover ?? opening;

  const { windowWidth } = useWindowDimensions();
  const dashboard = windowWidth >= DASHBOARD_MIN_W;
  const side = useElementSize<HTMLElement>();

  /* ---- gates ---- */
  if (!signedIn) {
    return (
      <Shell>
        <div className={`${PANEL} max-w-md p-5`} data-testid="multiway-signed-out">
          <p className="text-base font-semibold text-white">Sign in to see your solutions</p>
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
        <div className={`${PANEL} max-w-md p-5`} data-testid="multiway-off">
          <p className="text-base font-semibold text-white">Not switched on yet</p>
          <p className="mt-2 text-sm text-slate-300">Multiway solutions are not switched on for this site yet.</p>
        </div>
      </Shell>
    );
  }
  if (solves.state === "error") {
    return (
      <Shell>
        <div className={`${PANEL} max-w-md p-5 text-sm text-rose-200`} data-testid="multiway-error" role="alert">
          {solves.message}
        </div>
      </Shell>
    );
  }
  if (solves.solves.length === 0) {
    return (
      <Shell>
        <div className={`${PANEL} max-w-md p-5`} data-testid="multiway-empty">
          <p className="text-base font-semibold text-white">No solved multiway flops yet</p>
          <p className="mt-2 text-sm text-slate-300">
            Record a hold'em hand that reaches the flop with three or more players. When the solver can take it, the
            hand is offered a solve as soon as it is saved, and the solution shows up here. Or build the flop yourself
            on the Solver page, with three players picked.
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Link
              to="/hand-history/create"
              data-testid="multiway-to-recorder"
              className="inline-flex rounded-lg bg-emerald-400 px-4 py-2 text-sm font-semibold text-slate-900 transition-colors hover:bg-emerald-300 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              Record a hand
            </Link>
            <Link
              to="/solutions/nlh"
              className="text-sm font-semibold text-emerald-200 underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              Heads-up solutions
            </Link>
          </div>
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

  const failed = walk.failed;
  const waitingForSolver = !!pendingHere && !tree && !failed;
  const atDecision = !failed && waiting !== "yes" && !waitingForSolver;

  /* The table as it stands: this decision's own document; a line waiting for
     its card is the decision before with the closing action applied; otherwise
     the last table the page knew, with nobody to act. */
  const lastKnown = [...trail].reverse().find((doc) => doc)?.next_actions.game;
  const tableGame: SpotGame = tree
    ? tree.next_actions.game
    : waiting === "yes" && before && closing
    ? gameAfter(before.next_actions.game, closing)
    : lastKnown
    ? { ...lastKnown, active_position: "", players: lastKnown.players.map((p) => ({ ...p, chips_on_table: "0" })) }
    : openingGame(solve);

  /* An action's panel plays it: the summary knows it by its label. */
  const playLabel = (label: string) => {
    if (!tree || !view?.data) return;
    const code = view.data.codes[view.data.labels.indexOf(label)];
    const action = tree.next_actions.available_actions.find((a) => a.action.code === code)?.action;
    if (!action || !canFollow(action)) return;
    setPinned(null);
    go(appendAction(address, tree.next_actions.game.current_street.type, action.code));
  };

  const interlude =
    waiting === "yes" ? (
      <DealCard board={cardsOut} after={closing} onDeal={(card) => go(appendDeal(address, solve.board, card))} />
    ) : waitingForSolver && pendingHere ? (
      <Pending message={pendingHere.message} gaveUp={walk.gaveUp} onRetry={walk.askAgain} />
    ) : failed ? (
      <div className="text-sm text-rose-200" data-testid="multiway-spot-error" role="alert">
        <p>{failed}</p>
        <button
          type="button"
          onClick={() => go(rootAddress(solve.id))}
          className="mt-2 rounded-lg border border-white/10 px-3 py-1.5 text-xs font-semibold text-slate-200 transition-colors hover:border-emerald-400/50 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
        >
          Back to the start
        </button>
      </div>
    ) : null;

  const strategyFailure = strategy?.error ?? view?.error ?? null;
  const strategyError = strategyFailure ? (
    <p className="text-sm text-rose-200" role="alert" data-testid="multiway-strategy-error">
      {strategyFailure}
    </p>
  ) : null;
  const reportError = report?.error ? (
    <p className="text-sm text-rose-200" role="alert" data-testid="plo-report-error">
      {report.error}
    </p>
  ) : null;

  const acting = tree?.next_actions.game.active_position ?? "";
  /* What qualifies every number in the grid, said beside it. */
  const sampledNote = solve.sampled ? (
    <span className="text-[11px] text-sky-200/80" data-testid="multiway-sampled-note">
      Sampled, {dealCount(solve.sampled.deals)} deals. Similar hands share a strategy on the turn and river; accuracy is not measured.
    </span>
  ) : null;

  const box = <PloSolveBox game="holdem" solves={solves.solves} solve={solve} onPick={(id) => go(rootAddress(id))} />;
  const line = (
    <PloLine
      address={address}
      ownBoard={ownBoard}
      rootPot={solve.pot}
      trail={trail}
      awaitingCard={waiting === "yes"}
      loading={atDecision && !tree}
      onGo={go}
    />
  );

  const matrix = view?.data ? (
    <DecisionMatrix
      gridData={view.data.grid}
      heightMode="normalized"
      reachByHand={view.data.reachByHand}
      selectedHand={pinned}
      onHandSelect={(hand) => setPinned((current) => (current === hand ? null : hand))}
      onHandHover={setHover}
    />
  ) : null;
  const summary = view?.data ? (
    <div data-testid="multiway-actions">
      <ActionSummary data={view.data.summary} onActionClick={playLabel} compact />
    </div>
  ) : null;
  const breakdown = view?.data ? (
    <HandBreakdown
      data={view.data.grid}
      hand={breakdownHand}
      board={cardsOut}
      comboDetail={view.data.comboDetail}
      displayMode="strategy"
      chipEv={false}
      className="h-full"
    />
  ) : null;
  const strategyHeading = (
    <div className="flex flex-shrink-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 px-1">
      <h2 className={HEADING} data-testid="multiway-acting">
        {acting ? `${acting}'s strategy` : "Strategy"}
        {view?.data && (
          <span className="ml-2 font-normal normal-case tracking-normal text-slate-400">
            {view.data.combos.toLocaleString(undefined, { maximumFractionDigits: 1 })} combos
          </span>
        )}
      </h2>
      {sampledNote}
    </div>
  );
  const breakdownHeading = (
    <h2 className={`${HEADING} flex-shrink-0 px-1`} data-testid="multiway-breakdown-hand">
      {breakdownHand ? `${breakdownHand}, combo by combo` : "Combo by combo"}
      {pinned && (
        <button
          type="button"
          onClick={() => setPinned(null)}
          className="ml-2 font-normal normal-case tracking-normal text-emerald-300 underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
        >
          unpin
        </button>
      )}
    </h2>
  );

  /* ---- the dashboard: one window, nothing scrolls ---- */
  if (dashboard) {
    return (
      <div
        /* Fixed under the navbar, as /solutions/plo is: out of flow, so the
           page cannot grow a scrollbar whatever a panel inside it does. */
        className="fixed inset-x-0 bottom-0 top-12 flex flex-col gap-2 overflow-hidden p-1 text-slate-200"
        data-testid="multiway-page"
        data-layout="dashboard"
      >
        <div className="mt-1 flex flex-shrink-0 items-stretch gap-3 px-2 sm:px-4">
          <div className={SOLUTION_BOX_W}>{box}</div>
          <div className="relative flex min-w-0 flex-1 items-stretch">{line}</div>
        </div>

        <div className="flex min-h-0 flex-1 gap-3 px-2 pb-2 sm:px-4">
          {interlude ? (
            <section className={`${PANEL} flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto p-4`}>{interlude}</section>
          ) : strategyError ? (
            <section className={`${PANEL} min-w-0 flex-1 p-4`}>{strategyError}</section>
          ) : view?.data ? (
            <>
              {/* The grid is a square, so its column is as wide as the window is
                  tall; the breakdown takes what is left. */}
              <section
                className={`${PANEL} flex min-h-0 min-w-0 max-w-[calc(100dvh-17rem)] flex-[2] flex-col gap-1.5 p-2`}
                aria-label="Strategy"
              >
                {strategyHeading}
                <div className="flex min-h-0 flex-1 justify-center">
                  <div className="aspect-square h-full max-w-full" data-testid="multiway-grid">
                    {matrix}
                  </div>
                </div>
                <div className="flex-shrink-0">{summary}</div>
              </section>
              <section className={`${PANEL} flex min-h-0 min-w-[16rem] flex-1 flex-col gap-1.5 p-2`} aria-label="Hand">
                {breakdownHeading}
                <div className="min-h-0 flex-1">{breakdown}</div>
              </section>
            </>
          ) : (
            <StrategySkeleton />
          )}

          <aside
            ref={side.ref}
            className="flex min-h-0 w-[clamp(20rem,23vw,29rem)] flex-shrink-0 flex-col gap-2"
            aria-label="Table"
          >
            <section className={`${PANEL} flex flex-shrink-0 flex-col gap-1.5 px-2 pb-2 pt-1`} aria-label="Table">
              <SpotTable
                game={tableGame}
                board={cardsOut}
                holeCards={2}
                width={tableWidthFor(side.width, side.height) || undefined}
              />
              {atDecision &&
                (reportError ??
                  (report?.data ? (
                    <SeatTable players={report.data} />
                  ) : (
                    <SeatTableSkeleton seats={tableGame.players.length} />
                  )))}
              {atDecision && (tree ? <ToAct game={tree.next_actions.game} compact /> : <FactsSkeleton className="h-4" />)}
            </section>
            {atDecision && report?.data && report.data.players_report.length > 2 && (
              <p className={`${PANEL} px-3 py-2 text-[11px] leading-snug text-slate-400`} data-testid="multiway-ev-note">
                With three or more players the solve keeps an EV for the seat to act only, so the other seats show a
                dash. It is the solve's running estimate, not an exact value.
              </p>
            )}
          </aside>
        </div>
      </div>
    );
  }

  /* ---- a phone: the same pieces, stacked, and the page scrolls ---- */
  return (
    <div
      className="mx-auto grid w-full max-w-3xl grid-cols-1 gap-3 px-2 pb-16 pt-2 text-slate-200 sm:px-4"
      data-testid="multiway-page"
      data-layout="stacked"
    >
      <div className="flex items-stretch gap-2 sm:gap-3">
        <div className={SOLUTION_BOX_W}>{box}</div>
        <div className="relative flex min-w-0 flex-1 items-stretch">{line}</div>
      </div>

      <div className={`${PANEL} p-3`}>
        {interlude ?? (tree ? <ToAct game={tree.next_actions.game} stacks /> : <FactsSkeleton className="h-10" />)}
      </div>

      {atDecision &&
        (strategyError ? (
          <div className={`${PANEL} p-3`}>{strategyError}</div>
        ) : view?.data ? (
          <>
            <section className={`${PANEL} grid gap-2 p-2`} aria-label="Strategy">
              {strategyHeading}
              <div className="aspect-square w-full" data-testid="multiway-grid">
                {matrix}
              </div>
              {summary}
            </section>
            <section className={`${PANEL} grid gap-2 p-2`} aria-label="Hand">
              {breakdownHeading}
              <div className="h-72">{breakdown}</div>
            </section>
          </>
        ) : (
          <StrategySkeleton stacked />
        ))}

      {atDecision && (
        <section className={`${PANEL} grid gap-2 p-3`} aria-label="Seats">
          <h2 className={HEADING}>Seats</h2>
          {reportError ??
            (report?.data ? (
              <SeatTable players={report.data} />
            ) : (
              <SeatTableSkeleton seats={tableGame.players.length} />
            ))}
        </section>
      )}
    </div>
  );
};

export default MultiwaySolutions;
