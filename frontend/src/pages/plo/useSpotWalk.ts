// src/pages/plo/useSpotWalk.ts
//
// Walking a solved spot one decision at a time: which solve is open, the line
// in the URL, the tree document of every decision from the root to here, the
// range report of the one being looked at, a line that is waiting for its
// card, and a street the solver is still working out.
//
// It is the part of /solutions/plo that is the same for every game whose
// solve is read this way, so /solutions/multiway (a hold'em flop of three or
// more players) walks its solves with the same code and cannot drift from it.
// What a page shows AT a decision - PLO's column of hands per action, hold'em's
// grid - is the page's own.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { usePageVisible } from "@/hooks/usePageVisible";
import { PloPendingError, type SolvesResult, type SpotApi } from "@/lib/plo/ploApi";
import {
  RIVER_BOARD_CARDS,
  addressKey,
  addressTrail,
  boardCards,
  lineSteps,
  readAddress,
  streetOfBoard,
  writeAddress,
  rootAddress,
  type LineStep,
  type NextActionsResponse,
  type PlayersResponse,
  type PloSolve,
  type SpotAction,
  type SpotAddress,
  type SpotGame,
} from "@/lib/plo/spot";

export type Loaded<T> = { key: string; data?: T; error?: string };

/** A decision the API answered with a 202: the solver is publishing its
 *  street. `since` is when the page first heard so, for this decision. */
export type PendingState = { key: string; message: string; retryAfterMs: number; since: number; asked: number };

/** How long a page keeps asking before it says so and waits to be told to
 *  ask again. A street the worker holds the solve for is read in a second or
 *  two and then uploaded; a worker that has to fetch the solve first, or is
 *  busy, takes longer, but not this long. */
export const PENDING_GIVE_UP_MS = 3 * 60_000;

/** The table before any document has said how it stands: the solve's own
 *  seats and pot, nothing bet, nobody to act. */
export function openingGame(solve: PloSolve): SpotGame {
  const last = solve.players.length - 1;
  return {
    players: solve.players.map((p, i) => ({
      position: p.position,
      stack: p.stack ?? "0",
      current_stack: p.stack ?? "0",
      chips_on_table: "0",
      is_active: false,
      is_folded: false,
      relative_postflop_position: i === last ? "IP" : i === 0 ? "OOP" : "MP",
    })),
    current_street: {
      type: streetOfBoard(boardCards(solve.board).length).toUpperCase(),
      start_pot: solve.pot,
      end_pot: solve.pot,
    },
    pot: solve.pot,
    pot_odds: "0",
    active_position: "",
    board: solve.board,
    bet_display_name: "BET",
  };
}

export interface SpotWalk {
  address: SpotAddress;
  /** The address as one string: what every document is kept under. */
  key: string;
  go: (next: SpotAddress, replace?: boolean) => void;
  /** The solved spots there are; null until the list has answered. */
  solves: SolvesResult | null;
  /** The solve the address names, once the list holds it. */
  solve: PloSolve | null;
  /** Where the solve's own board ends and the line's dealt cards begin. */
  ownCards: number;
  steps: LineStep[];
  /** One tree document per decision from the root to here; undefined where
   *  one has not arrived (or the step is a line waiting for its card). */
  trail: (NextActionsResponse | undefined)[];
  /** Is this line waiting for a card? Unknown until the decision before it
   *  has loaded. */
  waiting: "no" | "yes" | "unknown";
  /** The decision before a line that may be waiting for a card, and the action
   *  that closed it. */
  before: NextActionsResponse | undefined;
  closing: SpotAction | undefined;
  /** The decision being looked at, when it is one and has loaded. */
  tree: NextActionsResponse | undefined;
  /** Why the decision being looked at could not be loaded, in the API's words. */
  failed: string | null;
  /** The range report of the decision being looked at. */
  report: Loaded<PlayersResponse> | null;
  /** A request for this decision was answered 202: note it. */
  markPending: (forKey: string, e: PloPendingError) => void;
  /** Changes when the page should ask again; a page's own requests depend on it. */
  retry: number;
  pending: PendingState | null;
  visible: boolean;
  gaveUp: boolean;
  giveUp: () => void;
  askAgain: () => void;
  bumpRetry: () => void;
}

/**
 * `decorate` adds whatever else a page keeps in the URL beside the spot (PLO's
 * search) to every address the walk navigates to; memoize it.
 */
export function useSpotWalk(opts: {
  signedIn: boolean;
  api: SpotApi;
  decorate?: (params: URLSearchParams) => void;
}): SpotWalk {
  const { signedIn, api, decorate } = opts;
  const [searchParams, setSearchParams] = useSearchParams();

  const address = useMemo(() => readAddress(searchParams), [searchParams]);
  const key = addressKey(address);
  const go = useCallback(
    (next: SpotAddress, replace = false) => {
      const params = writeAddress(next);
      decorate?.(params);
      setSearchParams(params, { replace });
    },
    [setSearchParams, decorate]
  );

  /* The solved spots there are. The page opens on the list this account was
     last answered, if it was in this page session, and asks again behind it:
     coming back from the other half of Solutions then draws the solve at once
     instead of an empty page and, a moment later, the same solve. */
  const [solves, setSolves] = useState<SolvesResult | null>(() => (signedIn ? api.knownSolves() : null));
  useEffect(() => {
    if (!signedIn) {
      setSolves(null);
      return;
    }
    let alive = true;
    void api.fetchSolves().then((result) => {
      if (alive) setSolves(result);
    });
    return () => {
      alive = false;
    };
  }, [signedIn, api]);

  const list = solves?.state === "ok" ? solves.solves : null;
  const solve = list?.find((s) => s.id === address.solve) ?? null;
  // No spot named, or one that is not there: open the newest.
  useEffect(() => {
    if (list && list.length > 0 && !solve) go(rootAddress(list[0].id), true);
  }, [list, solve, go]);

  /* A street still being worked out: every request for this decision says so
     (202), and the page asks again until it is there. `retry` is what the
     requests re-run on. Never while the tab is hidden, and not past
     PENDING_GIVE_UP_MS, so a page left open does no work. */
  const visible = usePageVisible();
  const [pending, setPending] = useState<PendingState | null>(null);
  const [retry, setRetry] = useState(0);
  const markPending = useCallback((forKey: string, e: PloPendingError) => {
    setPending((p) =>
      p?.key === forKey
        ? { ...p, message: e.message, retryAfterMs: e.retryAfterMs, asked: p.asked + 1 }
        : { key: forKey, message: e.message, retryAfterMs: e.retryAfterMs, since: Date.now(), asked: 1 }
    );
  }, []);
  const [gaveUpKey, setGaveUpKey] = useState<string | null>(null);
  // A wait belongs to the decision it was for: leaving it starts over.
  useEffect(() => {
    setPending(null);
    setGaveUpKey(null);
  }, [key]);
  const bumpRetry = useCallback(() => setRetry((r) => r + 1), []);
  const giveUp = useCallback(() => setGaveUpKey(key), [key]);
  const askAgain = useCallback(() => {
    setGaveUpKey(null);
    setPending(null);
    setRetry((r) => r + 1);
  }, []);

  /* The tree: one small document per decision from the root to here, kept, so
     the line strip can name every action taken and going back costs nothing. */
  const trailCache = useRef(new Map<string, NextActionsResponse>());
  const trailFailed = useRef(new Set<string>());
  const [, setTrailVersion] = useState(0);
  const [treeError, setTreeError] = useState<Loaded<never> | null>(null);
  const ownCards = solve ? boardCards(solve.board).length : RIVER_BOARD_CARDS;
  const steps = useMemo(() => lineSteps(address, ownCards), [key, ownCards]); // eslint-disable-line react-hooks/exhaustive-deps
  const trailAddresses = useMemo(() => addressTrail(address, ownCards), [key, ownCards]); // eslint-disable-line react-hooks/exhaustive-deps
  const trail = trailAddresses.map((a) => trailCache.current.get(addressKey(a)));

  /* Is this line waiting for a card? Only an action before the river can end
     a street, and whether this one did is the decision before it's to say
     (`next_street`). Until that decision has loaded the answer is not known,
     and nothing is asked of the line itself: there is no decision at a line
     that is waiting for its card, and the API would say so. */
  const lastStep = steps[steps.length - 1];
  const mayDeal = lastStep?.kind === "action" && lastStep.street !== "river_actions";
  const before = mayDeal ? trail[trail.length - 2] : undefined;
  const beforeFailed = mayDeal && trailFailed.current.has(addressKey(trailAddresses[trailAddresses.length - 2]));
  const closing =
    lastStep?.kind === "action"
      ? before?.next_actions.available_actions.find((a) => a.action.code === lastStep.code)?.action
      : undefined;
  const waiting: "no" | "yes" | "unknown" = !mayDeal
    ? "no"
    : before
    ? closing?.next_street
      ? "yes"
      : "no"
    : beforeFailed
    ? "no"
    : "unknown";

  useEffect(() => {
    if (!signedIn || !solve) return;
    const controller = new AbortController();
    trailAddresses.forEach((step, n) => {
      // A line with its card still to come is not a decision: the one inside
      // the trail (the step after it is the deal), or the line itself.
      if (steps[n]?.kind === "deal") return;
      if (n === trailAddresses.length - 1 && waiting !== "no") return;
      const stepKey = addressKey(step);
      if (trailCache.current.has(stepKey)) return;
      api
        .fetchNextActions(step, controller.signal)
        .then((doc) => {
          trailCache.current.set(stepKey, doc);
          setTrailVersion((v) => v + 1);
        })
        .catch((e: unknown) => {
          if (controller.signal.aborted) return;
          // Not a failure: asked again on the next retry, which re-runs this.
          if (e instanceof PloPendingError) return markPending(key, e);
          trailFailed.current.add(stepKey);
          setTrailVersion((v) => v + 1);
          // Only the decision being looked at fails the page; an earlier one
          // just leaves its step showing the action's code.
          if (stepKey === key) setTreeError({ key, error: e instanceof Error ? e.message : "This spot could not be loaded." });
        });
    });
    return () => controller.abort();
  }, [signedIn, solve, api, trailAddresses, steps, key, waiting, retry, markPending]);
  const tree = waiting === "no" ? trail[trail.length - 1] : undefined;

  /* The range report for the decision being looked at. */
  const [players, setPlayers] = useState<Loaded<PlayersResponse> | null>(null);
  useEffect(() => {
    if (!signedIn || !solve || waiting !== "no") return;
    const controller = new AbortController();
    api
      .fetchPlayers(address, controller.signal)
      .then((data) => setPlayers({ key, data }))
      .catch((e: unknown) => {
        if (controller.signal.aborted) return;
        if (e instanceof PloPendingError) return markPending(key, e);
        setPlayers({ key, error: e instanceof Error ? e.message : "The range report could not be loaded." });
      });
    return () => controller.abort();
  }, [signedIn, solve, api, key, waiting, retry]); // eslint-disable-line react-hooks/exhaustive-deps

  return {
    address,
    key,
    go,
    solves,
    solve,
    ownCards,
    steps,
    trail,
    waiting,
    before,
    closing,
    tree,
    failed: treeError?.key === key ? (treeError.error ?? null) : null,
    // A response belongs to the decision it was asked for.
    report: players?.key === key ? players : null,
    markPending,
    retry,
    pending,
    visible,
    gaveUp: gaveUpKey === key,
    giveUp,
    askAgain,
    bumpRetry,
  };
}

/**
 * The wait at this decision, if there is one: still waiting while any of its
 * documents is (`ready` false), since they are all asked of one street and a
 * 202 to one can come just before the street lands. While there is one, the
 * page asks again after the `retry_after_ms` its latest 202 named: the API
 * says half a second while a street has only just been asked for and longer
 * once it is taking its time, so the wait follows the answer, not a constant
 * here. Never while the tab is hidden, and not past PENDING_GIVE_UP_MS.
 */
export function useSpotPending(walk: SpotWalk, ready: boolean): PendingState | null {
  const { pending, key, visible, gaveUp, giveUp, bumpRetry } = walk;
  const pendingHere = pending?.key === key && !ready ? pending : null;
  useEffect(() => {
    if (!pendingHere || !visible || gaveUp) return;
    if (Date.now() - pendingHere.since > PENDING_GIVE_UP_MS) {
      giveUp();
      return;
    }
    const id = window.setTimeout(bumpRetry, pendingHere.retryAfterMs);
    return () => window.clearTimeout(id);
  }, [pendingHere, visible, gaveUp, giveUp, bumpRetry]);
  return pendingHere;
}
