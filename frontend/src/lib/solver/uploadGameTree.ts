// src/lib/uploadGameTree.ts
// Authenticated: the API takes the uploader's uid from the verified token.
import { authedFetch } from "@/lib/api";

/** Optional per-seat metadata carried with hand-history uploads so the
 *  solutions viewer can show real player names/stacks/cards. stackChips is
 *  measured AT THE FLOP (net of preflop money) in Pio chips at the hand's
 *  `chipScale`: the hand's own money times chipScale, the same unit as the
 *  config's #Pot# and #EffectiveStacks#. */
export type SeatMeta = {
  pos: string;
  name: string;
  stackChips: number;
  folded: boolean;
  hero: boolean;
  /** Known hole cards from the recorded hand ("As" style codes). */
  cards?: string[];
};

export type UploadGameTreeBody = {
  folder: string;
  line: string[];
  actingPos: string;
  isICM: boolean;
  text: string;
  alivePositions: string[];
  seats?: SeatMeta[];
  /** The hand's big blind in real chips - lets the viewer convert bb values
   *  back into the hand's own currency. */
  bigBlind?: number;
  /** Pio chips per unit of the hand's money, so the viewer can convert the
   *  solved numbers back. Omitted by sims, which use 100 chips per big blind. */
  chipScale?: number;
  /** The saved hand this solve came from. The API verifies the caller owns it
   *  before storing it, and the solved-flops library uses it to preview and
   *  link back to the hand. */
  handHistoryId?: number | null;
  /** The same spot as `text`, as htsolver's tree block (lib/solver/engineTree.ts,
   *  built from the same TreeParams). Omitted for ICM spots, which the engine
   *  cannot solve. Its presence is what lets the API route a job to htsolver. */
  engineTree?: object;
  /** Admin-only override of the API's solver choice, for A/B checks; the API
   *  ignores it for everyone else. Normal callers never set it - see
   *  solverOverride() below. */
  solver?: SolverKind;
  /** "standalone": a tree built by hand on /solver. The API then ignores
   *  `folder`, `line`, `actingPos`, `alivePositions`, `seats` and
   *  `handHistoryId` and derives the board's place in the library from
   *  `engineTree`, which becomes required. Absent for sim uploads and for a
   *  recorded hold'em hand, which the API tells apart by `seats`.
   *
   *  "handHistory": a recorded hand whose solve has no Pio text and no
   *  library board - a Pot-Limit Omaha hand (lib/solver/ploHandSolve.ts). It
   *  has to say so: left out, the API would have no kind to give it but the
   *  shared one. Placed from `engineTree` as a standalone upload is; only
   *  `handHistoryId` is still read from the body. */
  kind?: "standalone" | "handHistory";
  /** The name a standalone solve is listed under. */
  label?: string;
};

export type SolverKind = "pio" | "htsolver";

/** A refused upload. `message` is the generic line every caller has always
 *  shown; `detail` is what the API itself said (a limit, a tree error), for a
 *  caller with somewhere to show it. */
export class UploadGameTreeError extends Error {
  status: number;
  detail: string | null;
  code: string | null;
  constructor(status: number, detail: string | null, code: string | null) {
    super(`Upload failed with status ${status}`);
    this.status = status;
    this.detail = detail;
    this.code = code;
  }
}

export type UploadGameTreeResult = {
  ok?: boolean;
  /** Full ADLS path of the uploaded gametree JSON. */
  path?: string;
  /** SolveJob id for status polling (see solveJobs.ts). */
  jobId?: string;
  /** True when an identical sim-path solve was already queued or running and
   *  jobId points at that job instead of a new one. */
  deduped?: boolean;
  /** The solver the API queued the job for. */
  solver?: SolverKind;
  /** What recent solves of this solver and kind took, measured by the API
   *  (see solveTimeHint). Null when there is no history yet. */
  typicalSeconds?: number | null;
  /** The board's library coordinates, set when the job is queued. Absent from
   *  an API older than standalone solves. */
  resultStacks?: string | null;
  resultNodeName?: string | null;
  board?: string | null;
  /** The game the job was queued as. Absent from an API older than PLO. */
  game?: string;
};

/** localStorage key for the dev / admin A/B escape hatch. */
const SOLVER_OVERRIDE_KEY = "ht.solverOverride";

/**
 * The solver to force on uploads, read from `localStorage["ht.solverOverride"]`
 * ("pio" | "htsolver"), or undefined to let the API decide. There is no UI for
 * it on purpose: it exists so the same hand can be solved by both solvers
 * before the server-side switch is flipped, and the API honours it for admins
 * only. Storage can throw (private mode, blocked site data), which reads as
 * "not set".
 */
export function solverOverride(): SolverKind | undefined {
  try {
    const v = window.localStorage.getItem(SOLVER_OVERRIDE_KEY);
    return v === "pio" || v === "htsolver" ? v : undefined;
  } catch {
    return undefined;
  }
}

export async function uploadGameTree(body: UploadGameTreeBody): Promise<UploadGameTreeResult> {
  const start = performance.now();

  // Helpful client-side diagnostics
  console.debug("[uploadGameTree] POST /api/gametrees", {
    folder: body.folder,
    actions: body.line.join(" > "),
    actingPos: body.actingPos,
    isICM: body.isICM,
    textLen: body.text?.length ?? 0,
    engineTree: !!body.engineTree,
    solver: body.solver,
  });

  let res: Response;
  try {
    res = await authedFetch("/api/gametrees", {
      method: "POST",
      // Trim whitespace on big text to avoid accidental trailing spaces
      body: JSON.stringify({ ...body, text: body.text?.trim?.() ?? body.text }),
    });
  } catch (networkErr) {
    const dur = (performance.now() - start).toFixed(0);
    console.error(`[uploadGameTree] Network/auth error after ${dur}ms`, networkErr);
    throw networkErr;
  }

  const dur = (performance.now() - start).toFixed(0);
  const isJson = (res.headers.get("content-type") || "").includes("application/json");

  if (!res.ok) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let detail: any = undefined;
    try { detail = isJson ? await res.json() : await res.text(); } catch { /* ignore */ }
    console.error(`[uploadGameTree] HTTP ${res.status} after ${dur}ms`, detail);
    // A 400 is a plain-text reason; a 429 is { error, code } (a per-user limit)
    // and so is a 403 (a game that is not open to this account yet).
    const said =
      typeof detail === "string" ? detail : typeof detail?.error === "string" ? detail.error : null;
    const code = typeof detail?.code === "string" ? detail.code : null;
    throw new UploadGameTreeError(res.status, said && said.length <= 400 ? said : null, code);
  }

  const payload: UploadGameTreeResult = isJson ? await res.json() : {};
  console.info(`[uploadGameTree] Uploaded in ${dur}ms`, payload);
  return payload; // { ok, path, jobId, deduped, solver }
}
