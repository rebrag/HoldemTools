import { useEffect, useMemo, useState } from "react";
import { authedFetch } from "@/lib/api";
import { POSTFLOP_ENABLED } from "@/lib/solver/constants";
import {
  fetchPostflopIndex,
  solutionOpenUrl,
  type PostflopIndexEntry,
} from "@/lib/solver/postflopLibrary";
import { handSolveHrefs, readHandSolves, type HandSolveRow } from "@/lib/solver/handSolves";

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
 */
const useHandSolutions = (enabled: boolean): Record<number, string> => {
  const [entries, setEntries] = useState<PostflopIndexEntry[]>([]);
  const [handSolves, setHandSolves] = useState<HandSolveRow[]>([]);

  useEffect(() => {
    if (!enabled || !POSTFLOP_ENABLED) {
      setEntries([]);
      setHandSolves([]);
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

    const loadHandSolves = async () => {
      try {
        const res = await authedFetch("/api/solvejobs/hands");
        // 404: an API from before the route. Nothing to link, nothing wrong.
        if (!res.ok) return;
        const rows = readHandSolves(await res.json());
        if (!cancelled) setHandSolves(rows);
      } catch {
        /* a silent enhancement, as above */
      }
    };

    void loadIndex();
    void loadHandSolves();
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return useMemo(() => {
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
};

export default useHandSolutions;
