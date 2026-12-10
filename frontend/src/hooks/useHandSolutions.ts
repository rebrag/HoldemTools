import { useEffect, useMemo, useRef, useState } from "react";
import { authedFetch } from "@/lib/api";
import { POSTFLOP_ENABLED } from "@/lib/solver/constants";
import {
  fetchPostflopIndex,
  solutionOpenUrl,
  type PostflopIndexEntry,
} from "@/lib/solver/postflopLibrary";
import {
  handSolveHrefs,
  handSolvesInFlight,
  readHandSolves,
  type HandSolveRow,
} from "@/lib/solver/handSolves";
import { usePageVisible } from "@/hooks/usePageVisible";

/** How often the hands' solves are asked about again while one is running. A
 *  documents solve takes tens of minutes, so half a minute is fine-grained
 *  enough for "it is done", and nothing is asked while the tab is hidden or
 *  once no solve is open. */
const IN_FLIGHT_POLL_MS = 30_000;

export interface HandSolves {
  /** Hand id -> where its finished solution opens. */
  hrefs: Record<number, string>;
  /** The hands whose solve is queued or running: nothing to open yet. */
  inFlight: Record<number, true>;
}

/**
 * The signed-in user's solved hands: hand id -> where its solution opens.
 *
 * A hand's solve is in one of two places, and a hand's "View solution" link
 * should not care which:
 *
 *   - A hold'em hand heads-up to the flop is a board in the solved-flops
 *     library. Those come from the same per-viewer overlaid index the library
 *     uses, so ownership filtering and hidden boards are already applied
 *     server-side, and the link is the board's deep link on /solutions.
 *   - A Pot-Limit Omaha hand has no library entry: it is read on
 *     /solutions/plo under its job's id, which GET /api/solvejobs/hands maps
 *     the caller's hands to. So is a hold'em hand of three or more players,
 *     on /solutions/multiway.
 *
 * A hand appears here exactly when its solution is openable. Errors are
 * swallowed, each source on its own: the map is a silent enhancement (a
 * "view solution" button), without it pages behave exactly as before, and an
 * API from before the second route simply has no such hands.
 *
 * `inFlight` is the other half of the second source: a hand whose solve is
 * still queued or running. While there is one the route is asked again every
 * half minute (visible tab only), so the hand's "being solved" sign turns into
 * its "View solution" link without a reload.
 */
export const useHandSolves = (enabled: boolean): HandSolves => {
  const [entries, setEntries] = useState<PostflopIndexEntry[]>([]);
  const [handSolves, setHandSolves] = useState<HandSolveRow[]>([]);
  const [tick, setTick] = useState(0);
  const visible = usePageVisible();

  useEffect(() => {
    if (!enabled || !POSTFLOP_ENABLED) {
      setEntries([]);
      return;
    }
    let cancelled = false;

    const loadIndex = async () => {
      try {
        const index = await fetchPostflopIndex();
        if (!cancelled) setEntries(index?.entries ?? []);
      } catch (err) {
        if (!cancelled) console.warn("Could not load solved boards for hand links", err);
      }
    };

    void loadIndex();
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  // Its own effect, so a poll asks this one route again and not the index.
  useEffect(() => {
    if (!enabled || !POSTFLOP_ENABLED) {
      setHandSolves([]);
      return;
    }
    let cancelled = false;

    const loadHandSolves = async () => {
      try {
        const res = await authedFetch("/api/solvejobs/hands");
        // 404: an API from before the route. Nothing to link, nothing wrong.
        if (!res.ok) return;
        const rows = readHandSolves(await res.json());
        if (cancelled) return;
        // The same answer keeps the same array, so a poll that changed
        // nothing re-renders nothing.
        setHandSolves((prev) => (JSON.stringify(prev) === JSON.stringify(rows) ? prev : rows));
      } catch {
        /* a silent enhancement, as above */
      }
    };

    void loadHandSolves();
    return () => {
      cancelled = true;
    };
  }, [enabled, tick]);

  const inFlight = useMemo(() => handSolvesInFlight(handSolves), [handSolves]);
  const anyInFlight = Object.keys(inFlight).length > 0;

  // One timer per wait, re-armed by the answer it causes; none while hidden,
  // and none once nothing is open.
  useEffect(() => {
    if (!enabled || !anyInFlight || !visible) return;
    const id = window.setTimeout(() => setTick((t) => t + 1), IN_FLIGHT_POLL_MS);
    return () => window.clearTimeout(id);
  }, [enabled, anyInFlight, visible, tick]);

  // Coming back to the tab asks at once: the solve may have finished meanwhile.
  const wasVisible = useRef(visible);
  useEffect(() => {
    if (visible && !wasVisible.current && anyInFlight) setTick((t) => t + 1);
    wasVisible.current = visible;
  }, [visible, anyInFlight]);

  const hrefs = useMemo(() => {
    const newest: Record<number, PostflopIndexEntry> = {};
    for (const e of entries) {
      if (e.source !== "handHistory" || typeof e.hand_history_id !== "number") continue;
      const existing = newest[e.hand_history_id];
      if (!existing || e.created_utc.localeCompare(existing.created_utc) > 0) {
        newest[e.hand_history_id] = e;
      }
    }
    const hrefs: Record<number, string> = {};
    for (const [id, entry] of Object.entries(newest)) hrefs[Number(id)] = solutionOpenUrl(entry);
    // A hand is one game, so the two sources never name the same hand; if
    // they ever did, the library board is the one already linked everywhere.
    for (const [id, href] of Object.entries(handSolveHrefs(handSolves))) {
      if (!(Number(id) in hrefs)) hrefs[Number(id)] = href;
    }
    return hrefs;
  }, [entries, handSolves]);

  return useMemo(() => ({ hrefs, inFlight }), [hrefs, inFlight]);
};

/** Hand id -> where its finished solution opens, for the callers that show
 *  nothing else about a solve. */
const useHandSolutions = (enabled: boolean): Record<number, string> => useHandSolves(enabled).hrefs;

export default useHandSolutions;
