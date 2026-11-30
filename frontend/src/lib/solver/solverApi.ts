// src/lib/solver/solverApi.ts
// The two requests /solver makes beyond the upload itself. Kept apart from
// capabilities.ts and standaloneSolve.ts, which are pure, so those load in the
// pure-logic specs without the API client (and Firebase) behind this file.
import { authedFetch } from "@/lib/api";
import {
  readCapabilities,
  unavailableCapabilities,
  type SolverCapabilities,
} from "./capabilities";
import type { SolveJobDto } from "./solveJobs";
import type { StandaloneJobs, StandaloneLimits } from "./standaloneSolve";

/** GET /api/solver/capabilities. Resolves - never rejects - with what to show. */
export async function fetchSolverCapabilities(): Promise<SolverCapabilities> {
  let res: Response;
  try {
    res = await authedFetch("/api/solver/capabilities");
  } catch {
    return unavailableCapabilities("The solver's status could not be loaded. Check your connection.");
  }
  // This page shipped before the API behind it did: the route is not there yet.
  if (res.status === 404) {
    return unavailableCapabilities("The solver is not switched on for this site yet.");
  }
  if (!res.ok) {
    return unavailableCapabilities(`The solver's status could not be loaded (${res.status}).`);
  }
  try {
    return readCapabilities(await res.json());
  } catch {
    return unavailableCapabilities("The solver's status could not be read.");
  }
}

/** GET /api/solvejobs/standalone: the caller's own /solver jobs, newest first,
 *  and where they stand against the limits. Null when the API predates the
 *  route (this page deployed first), which the page reads as "no jobs". */
export async function fetchStandaloneJobs(): Promise<StandaloneJobs | null> {
  const res = await authedFetch("/api/solvejobs/standalone");
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${res.status} for /api/solvejobs/standalone`);
  const raw = (await res.json()) as { jobs?: SolveJobDto[]; limits?: StandaloneLimits | null };
  return { jobs: Array.isArray(raw.jobs) ? raw.jobs : [], limits: raw.limits ?? null };
}
