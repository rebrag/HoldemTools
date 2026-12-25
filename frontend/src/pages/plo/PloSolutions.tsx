// src/pages/plo/PloSolutions.tsx
//
// /solutions/plo: the Pot-Limit Omaha half of Solutions. It walks a solved
// spot one decision at a time, and on a desktop it is a dashboard that fits
// the window - the line across the top as /solutions draws a hold'em one, the
// strategy as a column per action with its hands (the layout PLO players know
// from GTO Wizard), and the table and the range report beside it. Each list
// scrolls on its own; the page does not. A phone stacks the same pieces and
// scrolls.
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
// A solve that starts on the turn is walked across the river card the way
// GTO Wizard's is: an action that ends the turn says a card comes next
// (`next_street`), the page asks which, appends it to `board` and asks again.
// Nothing is requested for a line that is waiting for its card - there is no
// decision there - so that state is drawn from the decision before it.
//
// A solve that starts on the flop crosses two deals the same way, with one
// difference the page can see: its flop was published when it was solved, and
// each later street is worked out the first time somebody deals its card. The
// API answers such a decision with a 202 and asks the solver for it, and the
// page waits and asks again (every `retry_after_ms`, never while the tab is
// hidden, and not past PENDING_GIVE_UP_MS). A flop is also solved on sampled
// deals over groups of similar hands, so its EVs are each group's average
// over the deals that reached it, and the strategy says so. Where there is
// none - a flop solved before it kept them, or a group too few deals reached
// - the lists and the range report leave the EV out rather than print a zero.
//
// What it lists is the signed-in user's own PLO solves from /solver, whose
// documents the worker wrote at solve time and the API serves from storage -
// and, on a developer's machine, the artifacts in Engine:LocalArtifactsDir,
// read by the engine on request. The page cannot tell the two apart and does
// not need to. /plo, its first address, redirects here.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { User } from "firebase/auth";
import { Link, useSearchParams } from "react-router-dom";
import useElementSize from "@/hooks/useElementSize";
import useWindowDimensions from "@/hooks/useWindowDimensions";
import LoginSignupModal from "@/components/LoginSignupModal";
import { ploApi, PloPendingError } from "@/lib/plo/ploApi";
import { HandSearchError, compileSearch, searchSyntaxError } from "@/lib/plo/handSearch";
import { decodeRange, searchSolutions, type DecodedRange } from "@/lib/plo/range";
import { nextOrder, sortListed, type HandOrder, type SortField } from "@/lib/plo/handOrder";
import {
  actionLabel,
  appendAction,
  appendDeal,
  boardCards,
  dealtCards,
  gameAfter,
  mostPlayed,
  readFilter,
  flatCategories,
  filterSolutions,
  rootAddress,
  streetOfBoard,
  writeAddress,
  type ActionSolution,
  type SolutionResponse,
  type SpotAction,
  type SpotGame,
} from "@/lib/plo/spot";
import PloLine, { PloLineOpening } from "./PloLine";
import { DealCard, Pending } from "./SpotInterludes";
import { openingGame, useSpotPending, useSpotWalk, type Loaded } from "./useSpotWalk";
import PloSolveBox from "./PloSolveBox";
import { SOLUTION_BOX_W, SolutionBoxOpening } from "@/pages/solver/SolutionBox";
import { RangeReport, ReportPanel, SeatTable, SpotTable, ToAct } from "./PloSidebar";
import type { ActiveFilter, SearchProblem } from "./PloFilterBox";
import { HAND_LIMIT, HAND_LIMIT_MORE, StrategyColumns, StrategyTiles } from "./PloStrategy";
import {
  FactsSkeleton,
  ReportSkeleton,
  SeatTableSkeleton,
  StrategyColumnsSkeleton,
  StrategyTilesSkeleton,
} from "./PloSkeletons";
import { HEADING, PANEL } from "./ploParts";
import { TABLE_ASPECT } from "@/components/PokerTable";
import { colorOf, tableWidthFor } from "./ploLayout";

/** Hands with less of themselves left in the range than this are not listed:
 *  GTO Wizard's own default. At 0 a fold's list, where every EV ties at zero,
 *  opens on hands that are barely there. */
const WEIGHT_FROM = 0.01;

/** Said by the search box where a decision has no whole range to search: a
 *  solve published before the search, or a river of a solve that starts on the
 *  turn, whose rivers are too many to publish a range each. */
const NO_RANGE =
  "The whole range was not published for this decision, so only the hand types in the list can be searched here.";
/** And where it has no hand types either: a solve from before both. */
const NO_SEARCH =
  "This spot was solved by an engine from before the search, so there is nothing to search by here. A new solve of the spot has it.";
/** Said of a hand-type word in a range that carries no classes. */
const NO_CLASSES = "This solve does not say what each hand is on the board, so only cards and $ shapes can be searched.";

/** Decoded ranges kept: the decision on screen and the ones just left. */
const RANGES_KEPT = 4;

/** From this width the page is the dashboard; under it, the stacked phone
 *  layout. The same line /solutions draws between its study view and its
 *  mobile one (useSolverLayout). */
const DASHBOARD_MIN_W = 1024;

/* ───────────────────────────── small pieces ────────────────────────────── */

/** The page before there is a spot to show: a sign-in prompt, an empty list,
 *  an API that does not have the feature. */
const Shell: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="mx-auto w-full max-w-6xl px-3 pb-16 pt-4 text-slate-200 sm:px-4">
    <h1 className="text-xl font-extrabold tracking-tight text-white">PLO Solutions</h1>
    <p className="mb-4 text-sm text-emerald-50/80">
      Your Pot-Limit Omaha solves. Follow a line and read the strategy at each decision.
    </p>
    {children}
  </div>
);

/* The page's two frames: the strip (the solution box, the line beside it) and
   what stands under it. They are components so that the page while it is still
   finding its solve and the page once it has one are the same elements in the
   same places: the box and the line are on screen from the first frame, where
   /solutions' own were a moment ago, and are filled in rather than drawn late. */

interface FrameProps {
  box: React.ReactNode;
  line: React.ReactNode;
  /** Still finding the solve to open. */
  opening?: boolean;
  children: React.ReactNode;
}

/** One window, nothing scrolls but the lists. Fixed under the navbar rather
 *  than sized to the window in flow: an element out of flow adds nothing to
 *  the document's height, so the page cannot grow a scrollbar whatever a panel
 *  inside it does. */
const DashboardFrame: React.FC<FrameProps> = ({ box, line, opening = false, children }) => (
  <div
    className="fixed inset-x-0 bottom-0 top-12 flex flex-col gap-2 overflow-hidden p-1 text-slate-200"
    data-testid={opening ? "plo-opening" : "plo-page"}
    data-layout="dashboard"
  >
    <div className="mt-1 flex flex-shrink-0 items-stretch gap-3 px-2 sm:px-4">
      <div className={SOLUTION_BOX_W}>{box}</div>
      <div className="relative flex min-w-0 flex-1 items-stretch">{line}</div>
    </div>
    <div className="flex min-h-0 flex-1 gap-3 px-2 pb-2 sm:px-4">{children}</div>
  </div>
);

/** A phone: the same pieces, stacked, and the page scrolls. The strip is where
 *  /solutions has its own, to the pixel, so the box does not move when the game
 *  is switched; the panels under it keep to a readable width. */
const StackedFrame: React.FC<FrameProps> = ({ box, line, opening = false, children }) => (
  <div
    className="grid w-full grid-cols-1 gap-3 px-3 pb-16 pt-2 text-slate-200 sm:px-5"
    data-testid={opening ? "plo-opening" : "plo-page"}
    data-layout="stacked"
  >
    <div className="flex items-stretch gap-2 sm:gap-3">
      <div className={SOLUTION_BOX_W}>{box}</div>
      <div className="relative flex min-w-0 flex-1 items-stretch">{line}</div>
    </div>
    <div className="mx-auto grid w-full max-w-3xl grid-cols-1 gap-3">{children}</div>
  </div>
);

/* ───────────────────────────── the page ────────────────────────────────── */


const PloSolutions: React.FC<{ user?: User | null }> = ({ user }) => {
  const signedIn = !!user;
  const [searchParams, setSearchParams] = useSearchParams();
  const [showLogin, setShowLogin] = useState(false);

  /* The search: an expression of the hand search (`AKT`, `AA:$ds`, `>SET`; a
     category's `filter_syntax` is one), kept in the URL beside the spot so a
     searched decision is a link too. It stays on as the line is walked -
     studying how sets play means following them down. */
  const filter = useMemo(() => readFilter(searchParams), [searchParams]);
  const keepFilter = useCallback(
    (params: URLSearchParams) => {
      if (filter) params.set("filter", filter);
    },
    [filter]
  );

  /* The walk itself - which solve is open, the line in the URL, the tree
     document of every decision from the root to here, the range report, a
     line waiting for its card, a street the solver is still working out - is
     useSpotWalk's, shared with /solutions/multiway. */
  const walk = useSpotWalk({ signedIn, api: ploApi, decorate: keepFilter });
  const { address, key, go, solves, solve, ownCards, trail, waiting, before, closing, tree, report, markPending, retry } =
    walk;
  const setFilter = useCallback(
    (syntax: string | null) => {
      const params = writeAddress(address);
      if (syntax) params.set("filter", syntax);
      setSearchParams(params, { replace: true });
    },
    [setSearchParams, address]
  );

  /* The strategy for the decision being looked at. */
  const [limit, setLimit] = useState(HAND_LIMIT);
  const [solution, setSolution] = useState<Loaded<SolutionResponse> | null>(null);
  useEffect(() => setLimit(HAND_LIMIT), [key]);
  useEffect(() => {
    if (!signedIn || !solve || waiting !== "no") return;
    const controller = new AbortController();
    const solutionKey = `${key}#${limit}`;
    ploApi
      .fetchSolution(address, { limit, weight_from: WEIGHT_FROM, show_zero_action_combos: false }, controller.signal)
      .then((data) => setSolution({ key: solutionKey, data }))
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        if (e instanceof PloPendingError) return markPending(key, e);
        setSolution({ key: solutionKey, error: e instanceof Error ? e.message : "The strategy could not be loaded." });
      });
    return () => controller.abort();
  }, [signedIn, solve, key, limit, waiting, retry]); // eslint-disable-line react-hooks/exhaustive-deps

  // A response belongs to the decision it was asked for. The strategy of the
  // decision just left stays on screen under a new limit, never under a new line.
  const strategy = solution?.key.startsWith(`${key}#`) ? solution : null;
  const actions = strategy?.data?.action_solutions ?? null;

  /* The whole range of the seat to act, which a typed search runs over here in
     the page: a published solve has no artifact left to ask, so the selecting
     cannot happen where it does for the three documents above. It is half a
     megabyte for a full range, so it is asked for only once a search is on or
     the box has been focused at this decision, and only after the strategy -
     which says the decision is there, so this request never waits on a street
     or asks the solver for one. No range (a 404) is an answer, not a failure:
     the search then falls back to the hand types the range report lists. */
  type WholeRange = { key: string; range: DecodedRange | null; error?: string };
  const rangeCache = useRef(new Map<string, DecodedRange | null>());
  const [rangeState, setRangeState] = useState<WholeRange | null>(null);
  const [touched, setTouched] = useState<string | null>(null);
  /* The order of the hands, from a heading of their table. It is the page's
     rather than a decision's: a reader who is looking at the lightest hands
     of a range goes on looking at them down the line. Like a search it is
     answered from the whole range, so it asks for one. */
  const [order, setOrder] = useState<HandOrder | null>(null);
  const onSort = useCallback((field: SortField) => setOrder((current) => nextOrder(current, field)), []);
  const wantRange = !!filter || !!order || touched === key;
  const haveActions = !!actions;
  useEffect(() => {
    if (!signedIn || !solve || waiting !== "no" || !wantRange || !haveActions) return;
    const cache = rangeCache.current;
    const kept = cache.get(key);
    if (kept !== undefined) {
      setRangeState({ key, range: kept });
      return;
    }
    const controller = new AbortController();
    ploApi
      .fetchRange(address, controller.signal)
      .then((doc) => {
        const range = doc ? decodeRange(doc) : null;
        cache.set(key, range);
        while (cache.size > RANGES_KEPT) cache.delete(cache.keys().next().value as string);
        setRangeState({ key, range });
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        setRangeState({ key, range: null, error: e instanceof Error ? e.message : "The range could not be loaded." });
      });
    return () => controller.abort();
  }, [signedIn, solve, key, waiting, wantRange, haveActions]); // eslint-disable-line react-hooks/exhaustive-deps
  const whole = rangeState?.key === key ? rangeState : null;

  /* The search itself: every hand of the range against the query, exactly,
     and listed in the order asked for. A search that cannot be read leaves the
     whole range, which is still put in order. */
  const searched = useMemo(() => {
    if ((!filter && !order) || !actions || !whole?.range) return null;
    const run = (matches: ReturnType<typeof compileSearch> | null) =>
      searchSolutions(whole.range!, matches, actions, { limit, weightFrom: WEIGHT_FROM, order });
    try {
      const matches = filter ? compileSearch(filter, { layout: whole.range.layout, noClasses: NO_CLASSES }) : null;
      return { result: run(matches) };
    } catch (e) {
      if (e instanceof HandSearchError) return { error: e.message, unfiltered: order ? run(null) : undefined };
      throw e;
    }
  }, [filter, order, actions, whole, limit]);

  /* The kinds of hand the acting seat's range holds here, from the range
     report: what the search box offers by name, and - where a decision has no
     whole range - the only searches there are, each with its own listing. */
  const actingReport = report?.data?.players_report.find(
    (p) => p.player.position === report.data?.game.active_position
  );
  const categories = useMemo(() => flatCategories(actingReport), [actingReport]);
  const filtered = filter ? categories.find((c) => c.row.filter_syntax === filter) : undefined;
  // The name of a filter the range holds none of here is the one it had where
  // it was last seen; a link opened straight onto such a spot shows its code.
  const [filterNames, setFilterNames] = useState<Record<string, string>>({});
  useEffect(() => {
    if (filtered && filterNames[filtered.row.filter_syntax] !== filtered.label) {
      setFilterNames((names) => ({ ...names, [filtered.row.filter_syntax]: filtered.label }));
    }
  }, [filtered, filterNames]);

  /* Still waiting while any of the three documents is: the three requests ask
     one street, and a 202 to one can come just before the street lands. */
  const pendingHere = useSpotPending(walk, !!(tree && strategy?.data && report?.data));

  const [picked, setPicked] = useState<{ key: string; code: string } | null>(null);
  const selected = (picked?.key === key ? picked.code : null) ?? (actions ? mostPlayed(actions) : null);

  const { colors, labels } = useMemo(() => {
    const colorMap = new Map<string, string>();
    const labelMap = new Map<string, string>();
    for (const a of tree?.next_actions.available_actions ?? []) {
      colorMap.set(a.action.code, colorOf(a.action));
      labelMap.set(a.action.code, actionLabel(a.action));
    }
    return { colors: colorMap, labels: labelMap };
  }, [tree]);

  const { windowWidth } = useWindowDimensions();
  const dashboard = windowWidth >= DASHBOARD_MIN_W;
  const side = useElementSize<HTMLElement>();

  /* ---- gates ---- */
  if (!signedIn) {
    return (
      <Shell>
        <div className={`${PANEL} max-w-md p-5`} data-testid="plo-signed-out">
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
  if (solves?.state === "off") {
    return (
      <Shell>
        <div className={`${PANEL} max-w-md p-5`} data-testid="plo-off">
          <p className="text-base font-semibold text-white">Not switched on yet</p>
          <p className="mt-2 text-sm text-slate-300">PLO solutions are not switched on for this site yet.</p>
        </div>
      </Shell>
    );
  }
  if (solves?.state === "error") {
    return (
      <Shell>
        <div className={`${PANEL} max-w-md p-5 text-sm text-rose-200`} data-testid="plo-error" role="alert">
          {solves.message}
        </div>
      </Shell>
    );
  }
  if (solves && solves.solves.length === 0) {
    return (
      <Shell>
        <div className={`${PANEL} max-w-md p-5`} data-testid="plo-empty">
          <p className="text-base font-semibold text-white">No solved spots yet</p>
          <p className="mt-2 text-sm text-slate-300">
            You have no solved PLO spots. Build a flop, a turn or a river in the Solver and it shows up here when it
            is done.
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Link
              to="/solver"
              data-testid="plo-to-solver"
              className="inline-flex rounded-lg bg-emerald-400 px-4 py-2 text-sm font-semibold text-slate-900 transition-colors hover:bg-emerald-300 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              Open the Solver
            </Link>
            <Link
              to="/solutions/nlh"
              className="text-sm font-semibold text-emerald-200 underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
            >
              Hold'em solutions
            </Link>
          </div>
        </div>
      </Shell>
    );
  }
  if (!solves || !solve) {
    /* Still finding the solve to open: the list has not answered, or it has
       and the address is on its way to the newest one. The page is already the
       page - the box, the line and every panel in its own shape - so nothing
       that was on screen a moment ago on the other half of Solutions goes
       away and comes back. Once the list is here the box is the real one, for
       the solve that is about to open. */
    const first = solves?.solves[0] ?? null;
    const openingBox = first ? (
      <PloSolveBox solves={solves!.solves} solve={first} onPick={(id) => go(rootAddress(id))} />
    ) : (
      <SolutionBoxOpening game="plo" testId="plo-solve-opening" />
    );
    const openingLine = first ? (
      <PloLine
        address={rootAddress(first.id)}
        ownBoard={boardCards(first.board)}
        rootPot={first.pot}
        trail={[undefined]}
        awaitingCard={false}
        loading
        onGo={go}
      />
    ) : (
      <PloLineOpening />
    );
    if (dashboard) {
      return (
        <DashboardFrame box={openingBox} line={openingLine} opening>
          <StrategyColumnsSkeleton />
          <aside
            ref={side.ref}
            className="flex min-h-0 w-[clamp(20rem,23vw,29rem)] flex-shrink-0 flex-col gap-2"
            aria-label="Table and ranges"
          >
            <section className={`${PANEL} flex flex-shrink-0 flex-col gap-1.5 px-2 pb-2 pt-1`} aria-label="Table">
              {first ? (
                <SpotTable
                  game={openingGame(first)}
                  board={boardCards(first.board)}
                  width={tableWidthFor(side.width, side.height) || undefined}
                />
              ) : (
                /* As tall as the felt it stands in for, so the report under it
                   does not move when the table is drawn. */
                <div
                  aria-hidden
                  className="mx-auto w-full"
                  style={{
                    width: tableWidthFor(side.width, side.height) || undefined,
                    aspectRatio: String(TABLE_ASPECT),
                  }}
                />
              )}
              <SeatTableSkeleton seats={first?.players.length ?? 2} />
              <FactsSkeleton className="h-4" />
            </section>
            <ReportPanel className="flex-1">
              <ReportSkeleton />
            </ReportPanel>
          </aside>
        </DashboardFrame>
      );
    }
    return (
      <StackedFrame box={openingBox} line={openingLine} opening>
        <div className={`${PANEL} p-3`}>
          <FactsSkeleton className="h-10" />
        </div>
        <StrategyTilesSkeleton />
        <section className={`${PANEL} grid gap-3 p-3`} aria-label="Ranges">
          <h2 className={HEADING}>Ranges</h2>
          <ReportSkeleton tabs={false} rows={5} />
        </section>
      </StackedFrame>
    );
  }

  const failed = walk.failed;
  const ownBoard = boardCards(solve.board);
  const dealt = dealtCards(address, ownCards);
  const cardsOut = [...ownBoard, ...dealt];
  const nextStreet = streetOfBoard(cardsOut.length + 1).toLowerCase();
  const waitingForSolver = !!pendingHere && !tree && !failed;
  // Is there a decision on screen (or on its way), rather than a card to pick,
  // a street being worked out, or a line the solve does not hold?
  const atDecision = !failed && waiting !== "yes" && !waitingForSolver;

  /* The table as it stands. At a decision, its own document says. While the
     line waits for a card, it is the decision before with the closing action
     applied; while a street is worked out or nothing has loaded, the last
     table the page knew, with nobody to act. */
  const lastKnown = [...trail].reverse().find((doc) => doc)?.next_actions.game;
  const tableGame: SpotGame = tree
    ? tree.next_actions.game
    : waiting === "yes" && before && closing
    ? gameAfter(before.next_actions.game, closing)
    : lastKnown
    ? { ...lastKnown, active_position: "", players: lastKnown.players.map((p) => ({ ...p, chips_on_table: "0" })) }
    : openingGame(solve);

  const play = (action: SpotAction) =>
    tree && go(appendAction(address, tree.next_actions.game.current_street.type, action.code));
  /* The whole range's strategy here, for the bar that heads the range report. */
  const overall = actions?.map((a) => ({ action: a.action.code, frequency: a.overall_frequency }));

  /* What the columns show under the search that is on. Four ways it can go:
     the whole range is here and the search ran over it; it is still on its way
     (the last columns stay, dimmed); the search cannot be read or names a word
     this solve does not have (the box says so, and the whole range is shown);
     or the decision has no whole range, and the search is one of the hand
     types the report lists - then that type's own numbers and listing - or it
     is not, and the box says what can be searched here. */
  const reportSettled = !!report?.data || !!report?.error;
  const totalCombos = strategy?.data?.combo_stats?.total_combos ?? null;
  const knownName = filter ? filtered?.label ?? filterNames[filter] ?? null : null;
  let shown: ActionSolution[] | null = actions;
  let activeFilter: ActiveFilter | null = null;
  let problem: SearchProblem | null = null;
  let searching = false;
  // Was the order made over every hand of the range, or only over the listed?
  let orderExact = true;
  const listed = (from: ActionSolution[]): ActionSolution[] => {
    if (!order) return from;
    orderExact = false;
    return sortListed(from, order);
  };
  if (!filter && order && actions) {
    if (searched?.result) shown = searched.result.actions;
    else if (!whole) searching = true;
    else shown = listed(actions);
  }
  if (filter && actions) {
    if (searched?.result) {
      const { stats } = searched.result;
      shown = searched.result.actions;
      activeFilter = {
        syntax: filter,
        label: knownName ?? filter,
        named: !!knownName,
        present: stats.filtered_combos > 0,
        exact: true,
        combos: stats.filtered_combos,
        total: stats.total_combos,
      };
    } else if (searched?.error) {
      problem = { tone: "error", text: searched.error };
      if (searched.unfiltered) shown = searched.unfiltered.actions;
    } else if (!whole || !reportSettled) {
      searching = true;
    } else if (knownName) {
      shown = listed(filterSolutions(actions, filtered?.row ?? null));
      activeFilter = {
        syntax: filter,
        label: knownName,
        named: true,
        present: !!filtered,
        exact: false,
        combos: filtered?.row.num_combos ?? 0,
        total: totalCombos,
      };
    } else {
      const wrong = searchSyntaxError(filter);
      problem = wrong
        ? { tone: "error", text: wrong }
        : { tone: "note", text: whole.error ?? (categories.length > 0 ? NO_RANGE : NO_SEARCH) };
      shown = listed(actions);
    }
  }
  /* The hand-type words the reference offers here: the range's own table, or
     without a range the listed types that are a single word. */
  const words = whole?.range
    ? Object.keys(whole.range.layout?.macros ?? {})
    : whole
    ? categories.map((c) => c.row.filter_syntax).filter((syntax) => /^[A-Z0-9]+$/.test(syntax))
    : null;
  const strategyProps =
    actions && shown
      ? {
          actions: shown,
          totalCombos,
          limit,
          grouped: !!solve.sampled,
          nextStreet,
          onPlay: play,
          onMore: () => setLimit(HAND_LIMIT_MORE),
          filter: activeFilter,
          search: {
            query: filter,
            onFilter: setFilter,
            categories,
            name: activeFilter?.named ? activeFilter.label : null,
            problem,
            busy: searching,
            words,
            wordsUnavailable: whole?.range ? "Not in this solve: it was solved before the word was added." : NO_RANGE,
            onTouch: () => setTouched(key),
          },
          sort: { order, onSort, exact: orderExact },
        }
      : null;

  /* What stands where the strategy would, when there is no decision to show. */
  const interlude =
    waiting === "yes" ? (
      <DealCard board={cardsOut} after={closing} onDeal={(card) => go(appendDeal(address, solve.board, card))} />
    ) : waitingForSolver && pendingHere ? (
      <Pending message={pendingHere.message} gaveUp={walk.gaveUp} onRetry={walk.askAgain} />
    ) : failed ? (
      <div className="text-sm text-rose-200" data-testid="plo-spot-error" role="alert">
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

  const strategyError = strategy?.error ? (
    <p className="text-sm text-rose-200" role="alert" data-testid="plo-strategy-error">
      {strategy.error}
    </p>
  ) : null;
  const reportError = report?.error ? (
    <p className="text-sm text-rose-200" role="alert" data-testid="plo-report-error">
      {report.error}
    </p>
  ) : null;

  const box = <PloSolveBox solves={solves.solves} solve={solve} onPick={(id) => go(rootAddress(id))} />;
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
  /* Past two seats a solve keeps an EV where the seat itself decides, so the
     seats' table has a dash for everyone but the seat to act. Said once,
     under the table, rather than left for the dashes to imply. */
  const seatEvNote =
    atDecision && tableGame.players.length > 2 ? (
      <p className="px-1 text-[11px] leading-snug text-slate-500" data-testid="plo-seat-ev-note">
        With three or more players the solve keeps an EV for the seat to act only, so the other seats show a
        dash. It is the solve&apos;s running estimate, not an exact value.
      </p>
    ) : null;

  /* What a panel draws while its document is on the way: its own shape, with
     the decision's actions already named wherever the tree has arrived. */
  const comingActions = tree?.next_actions.available_actions.map((a) => a.action);

  /* ---- the dashboard: one window, nothing scrolls but the lists ---- */
  if (dashboard) {
    return (
      <DashboardFrame box={box} line={line}>
        {interlude ? (
          <section className={`${PANEL} flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto p-4`}>{interlude}</section>
        ) : strategyError ? (
          <section className={`${PANEL} min-w-0 flex-1 p-4`}>{strategyError}</section>
        ) : strategyProps ? (
          <StrategyColumns key={key} {...strategyProps} />
        ) : (
          <StrategyColumnsSkeleton actions={comingActions} />
        )}

        <aside
          ref={side.ref}
          className="flex min-h-0 w-[clamp(20rem,23vw,29rem)] flex-shrink-0 flex-col gap-2"
          aria-label="Table and ranges"
        >
          {/* The table, and under the felt the seats' EVs: one panel, as a
              PLO player is used to finding them. */}
          <section className={`${PANEL} flex flex-shrink-0 flex-col gap-1.5 px-2 pb-2 pt-1`} aria-label="Table">
            <SpotTable game={tableGame} board={cardsOut} width={tableWidthFor(side.width, side.height) || undefined} />
            {atDecision &&
              (report?.data ? (
                <SeatTable players={report.data} />
              ) : (
                !reportError && <SeatTableSkeleton seats={tableGame.players.length} />
              ))}
            {seatEvNote}
            {atDecision && (tree ? <ToAct game={tree.next_actions.game} compact /> : <FactsSkeleton className="h-4" />)}
          </section>
          {atDecision && (
            <ReportPanel className="flex-1">
              {reportError ??
                (report?.data ? (
                  <RangeReport
                    players={report.data}
                    colors={colors}
                    labels={labels}
                    overall={overall}
                    filter={filter}
                    onFilter={setFilter}
                    tabbed
                  />
                ) : (
                  <ReportSkeleton />
                ))}
            </ReportPanel>
          )}
        </aside>
      </DashboardFrame>
    );
  }

  /* ---- a phone: the same pieces, stacked, and the page scrolls ---- */
  return (
    <StackedFrame box={box} line={line}>
      <div className={`${PANEL} p-3`}>
        {interlude ?? (tree ? <ToAct game={tree.next_actions.game} stacks /> : <FactsSkeleton className="h-10" />)}
      </div>

      {atDecision && (
        <>
          {strategyError ? (
            <div className={`${PANEL} p-3`}>{strategyError}</div>
          ) : strategyProps ? (
            <StrategyTiles {...strategyProps} selected={selected} onSelect={(code) => setPicked({ key, code })} />
          ) : (
            <StrategyTilesSkeleton actions={comingActions} />
          )}

          <section className={`${PANEL} grid gap-3 p-3`} aria-label="Ranges">
            <h2 className={HEADING}>Ranges</h2>
            {seatEvNote}
            {reportError ??
              (report?.data ? (
                <RangeReport
                  players={report.data}
                  colors={colors}
                  labels={labels}
                  overall={overall}
                  filter={filter}
                  onFilter={setFilter}
                />
              ) : (
                <ReportSkeleton tabs={false} rows={5} />
              ))}
          </section>
        </>
      )}
    </StackedFrame>
  );
};

export default PloSolutions;
