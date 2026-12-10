// src/lib/solver/handSolves.ts
//
// GET /api/solvejobs/hands, read: which of the caller's recorded hands have a
// solve that is not a board in the solved-flops library (a Pot-Limit Omaha
// hand, or a hold'em hand of three or more players), and where each opens. Pure and import-light, so the specs load it
// without the API client; the fetch is in hooks/useHandSolutions.ts.
import { isOpenJob, jobSolutionUrl } from "./standaloneSolve";

export interface HandSolveRow {
  handHistoryId: number;
  jobId: string;
  game: string;
  /** Players at the flop. Absent from an API older than multiway solves. */
  seats?: number;
  status: string;
}

/** The response, row by row: anything malformed is left out, never thrown on. */
export function readHandSolves(raw: unknown): HandSolveRow[] {
  if (!Array.isArray(raw)) return [];
  const rows: HandSolveRow[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    if (
      typeof o.handHistoryId === "number" &&
      Number.isInteger(o.handHistoryId) &&
      typeof o.jobId === "string" &&
      o.jobId.length > 0 &&
      typeof o.game === "string" &&
      typeof o.status === "string"
    ) {
      rows.push({
        handHistoryId: o.handHistoryId,
        jobId: o.jobId,
        game: o.game,
        ...(typeof o.seats === "number" && Number.isInteger(o.seats) ? { seats: o.seats } : {}),
        status: o.status,
      });
    }
  }
  return rows;
}

/**
 * Hand id -> where its solve opens, for the solves that are finished. A solve
 * still queued or running has nothing to open, and a failed one never will, so
 * neither gets a link: a "View solution" button that leads to an empty page is
 * worse than none.
 */
/** Where a hand's solve is followed while it runs: /solver lists it, with
 *  how long it has been going, beside the solves queued there. */
export const HAND_SOLVE_PROGRESS_URL = "/solver";

/**
 * The hands whose solve is queued or running. The API sends one row a hand and
 * prefers a finished solve, so a hand here has nothing to open yet; it gets a
 * "being solved" link to where the solve is followed instead of no sign at all
 * that anything was queued. A failed solve is not here: its row on /solver
 * says why, and a hand that wore the failure for good would be noise.
 */
export function handSolvesInFlight(rows: HandSolveRow[]): Record<number, true> {
  const open: Record<number, true> = {};
  for (const row of rows) {
    if (isOpenJob(row)) open[row.handHistoryId] = true;
  }
  return open;
}

export function handSolveHrefs(rows: HandSolveRow[]): Record<number, string> {
  const hrefs: Record<number, string> = {};
  for (const row of rows) {
    if (row.status !== "Done") continue;
    hrefs[row.handHistoryId] = jobSolutionUrl({
      id: row.jobId,
      game: row.game,
      seats: row.seats,
      resultStacks: null,
      resultNodeName: null,
      board: null,
    });
  }
  return hrefs;
}
