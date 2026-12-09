// src/lib/plo/ploApi.ts
// The requests /solutions/plo makes. Kept apart from spot.ts, which is pure, so that
// file loads in a spec without the API client (and Firebase) behind this one.
//
// The three spot requests are GTO Wizard's, field for field
// (docs/reference/gtowizard-api/); the one difference is `solve`, which names
// one solved spot where theirs names a catalogue entry with `gametype` + `depth`.
import { authedFetch } from "@/lib/api";
import type {
  NextActionsResponse,
  PlayersResponse,
  PloSolve,
  SolutionResponse,
  SpotAddress,
} from "./spot";
import type { RangeResponse } from "./range";

/** A refusal from api/plo, carrying the API's own sentence when it sent one. */
export class PloApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "PloApiError";
  }
}

/**
 * A 202 from api/plo: the decision is in a street of a flop solve that nobody
 * has dealt yet, and the solver has been asked for it. Not a failure - the
 * page waits `retryAfterMs` and asks again - so it is its own class, which a
 * caller tells from a refusal with `instanceof`.
 */
export class PloPendingError extends PloApiError {
  constructor(
    message: string,
    /** "turn" or "river": the street being worked out, when the API said. */
    readonly street: string | null,
    readonly retryAfterMs: number
  ) {
    super(message, 202);
    this.name = "PloPendingError";
  }
}

/** The longest and shortest wait between asks the page takes from a 202. */
const RETRY_MS = { min: 500, max: 30_000, fallback: 2_000 };

async function pending(res: Response): Promise<never> {
  let message = "The solver is working out this street.";
  let street: string | null = null;
  let retry = RETRY_MS.fallback;
  try {
    const body = (await res.json()) as { pending?: unknown; street?: unknown; retry_after_ms?: unknown };
    if (typeof body.pending === "string" && body.pending) message = body.pending;
    if (typeof body.street === "string" && body.street) street = body.street;
    if (typeof body.retry_after_ms === "number" && Number.isFinite(body.retry_after_ms)) {
      retry = Math.min(RETRY_MS.max, Math.max(RETRY_MS.min, body.retry_after_ms));
    }
  } catch {
    /* no body, or not JSON: keep the defaults */
  }
  throw new PloPendingError(message, street, retry);
}

async function fail(res: Response, what: string): Promise<never> {
  let message = `${what} could not be loaded (${res.status}).`;
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === "string" && body.error) message = body.error;
  } catch {
    /* no body, or not JSON: keep the default */
  }
  throw new PloApiError(message, res.status);
}

export type SolvesResult =
  | { state: "ok"; solves: PloSolve[] }
  /** The route is not there: an API from before the page. (A current one
   *  always answers, with an empty list when the caller has no solves.) The
   *  page says so instead of failing. */
  | { state: "off" }
  | { state: "error"; message: string };

/** GET api/plo/solves. Resolves - never rejects - with what to show. */
export async function fetchPloSolves(): Promise<SolvesResult> {
  let res: Response;
  try {
    res = await authedFetch("/api/plo/solves");
  } catch {
    return { state: "error", message: "The solved spots could not be loaded. Check your connection." };
  }
  if (res.status === 404) return { state: "off" };
  if (!res.ok) return { state: "error", message: `The solved spots could not be loaded (${res.status}).` };
  try {
    const body = (await res.json()) as { solves?: PloSolve[] };
    return { state: "ok", solves: Array.isArray(body.solves) ? body.solves : [] };
  } catch {
    return { state: "error", message: "The solved spots could not be read." };
  }
}

/** GET api/plo/next-actions: who is to act, the pot, and the actions there are. */
export async function fetchNextActions(address: SpotAddress, signal?: AbortSignal): Promise<NextActionsResponse> {
  const params = new URLSearchParams({
    solve: address.solve,
    flop_actions: address.flop_actions,
    turn_actions: address.turn_actions,
    river_actions: address.river_actions,
    board: address.board,
  });
  const res = await authedFetch(`/api/plo/next-actions?${params.toString()}`, { signal });
  // 202 is inside `ok`: it is asked about first.
  if (res.status === 202) return pending(res);
  if (!res.ok) return fail(res, "This spot");
  return (await res.json()) as NextActionsResponse;
}

export interface SolutionOptions {
  limit: number;
  weight_from: number;
  show_zero_action_combos: boolean;
}

/** POST api/plo/solutions: each action's frequency and its top `limit` hands. */
export async function fetchSolution(
  address: SpotAddress,
  options: SolutionOptions,
  signal?: AbortSignal
): Promise<SolutionResponse> {
  const res = await authedFetch("/api/plo/solutions", {
    method: "POST",
    body: JSON.stringify({ ...address, ...options }),
    signal,
  });
  if (res.status === 202) return pending(res);
  if (!res.ok) return fail(res, "This spot's strategy");
  return (await res.json()) as SolutionResponse;
}

/** POST api/plo/solutions/players: the range report for each seat. */
export async function fetchPlayers(address: SpotAddress, signal?: AbortSignal): Promise<PlayersResponse> {
  const res = await authedFetch("/api/plo/solutions/players", {
    method: "POST",
    body: JSON.stringify({ ...address, acting_player_only: true }),
    signal,
  });
  if (res.status === 202) return pending(res);
  if (!res.ok) return fail(res, "This spot's range report");
  return (await res.json()) as PlayersResponse;
}

/**
 * POST api/plo/solutions/range: the acting seat's whole range, which a typed
 * search is evaluated over (lib/plo/range.ts). Ours, not theirs.
 *
 * Resolves with null where the decision has no such document, which is not a
 * failure: a solve published before the hand search has none, nor has a river
 * of a solve that starts on the turn, and an API from before the route answers
 * 404 as well. The page then filters by the hand types the range report lists.
 */
export async function fetchRange(address: SpotAddress, signal?: AbortSignal): Promise<RangeResponse | null> {
  const res = await authedFetch("/api/plo/solutions/range", {
    method: "POST",
    body: JSON.stringify(address),
    signal,
  });
  if (res.status === 404 || res.status === 202) return null;
  if (!res.ok) return fail(res, "This spot's range");
  return (await res.json()) as RangeResponse;
}
