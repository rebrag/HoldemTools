// Types + authed fetchers for the v3 postflop solution layout:
//   piosolutions/{stacks}/{node_name}/{board}/streets/{seed}.json.gz  street bundles
//   piosolutions/{stacks}/{node_name}/{board}/manifest.json           per-board manifest
//   piosolutions-index.json                                           library index
// All reads go through authedFetch (endpoints require a signed-in user).
import { authedFetch } from "@/lib/api";
import type { PioSolutionDoc } from "@/lib/solver/postflopClient";
import type { EngineAccuracy } from "@/lib/solver/solveProgress";

export type ManifestNode = {
  type: string; // "OOP_DEC" | "IP_DEC" | "SPLIT_NODE" | "terminal"
  street?: "flop" | "turn" | "river";
  actions?: string[]; // pio labels, e.g. ["c","b175"]
  extracted?: boolean;
};

export type ManifestStreetEntry = {
  street: "flop" | "turn" | "river";
  file: string;
  extracted: boolean;
  node_count?: number;
  updated_utc?: string;
  /** Set while an evicted-cfr re-solve is running (minutes, not seconds). */
  status?: "resolving";
  requested_utc?: string;
};

/** Optional per-seat metadata (hand-history uploads only): real player
 *  names/stacks/cards for the viewer. stack_chips is measured at the flop, in
 *  Pio chips (bb * 100). */
export type SeatMetaEntry = {
  pos: string;
  name: string;
  stack_chips: number | null;
  folded: boolean;
  hero: boolean;
  /** Known hole cards from the recorded hand ("As" codes). */
  cards?: string[] | null;
};

export type BoardManifest = {
  schema: number;
  board: string; // "AhKd9c"
  stacks: string;
  node_name: string;
  created_utc: string;
  updated_utc: string;
  preflop: {
    folder: string | null;
    line: string[] | null;
    alive_positions: string[] | null;
    acting_pos: string | null;
    icm: boolean;
    gametree_path: string | null;
  };
  seats: { oop: string | null; ip: string | null };
  /** Absent on solver-page uploads and pre-existing boards. */
  seat_meta?: SeatMetaEntry[] | null;
  /** The hand's big blind in display money (hand-history uploads only). */
  hand_bb?: number | null;
  /** Pio chips per one unit of this solve's display money. Absent means the
   *  original convention - 100 chips per big blind - which is what every
   *  preflop-sim solve and every board solved before this field uses. */
  chip_scale?: number | null;
  stacks_map: Record<string, number>;
  pot_chips: number | null;
  /** Chips behind each player at flop start (from Pio's show_effective_stack);
   * drives the ALLIN labeling of stack-committing bets. Absent on old boards. */
  effective_stack_chips?: number | null;
  summary: { ev_oop: number | null; ev_ip: number | null; exploitable: number | null };
  cfr: { file: string; available: boolean; size_bytes: number | null };
  /** htsolver boards only: which solver produced the board and, when the
   *  solve had an accuracy target, whether it reached it. Absent on PioSOLVER
   *  boards. */
  engine?: (EngineAccuracy & { solver?: string; iterations?: number | null }) | null;
  /** v3: keyed by dotted seed suffix ("r.0", "r.0.c.c.Th", ...). */
  streets: Record<string, ManifestStreetEntry>;
};

export type StreetBundle = {
  schema: number;
  kind: "street_bundle";
  seed: string; // colon form
  seed_suffix: string; // dotted form
  street: "flop" | "turn" | "river";
  board: string; // board AT this street, e.g. "Ts8d2hTh"
  /** Pio's 1326 combo order (schema 4+), shared by every node's combo block. */
  hand_order?: string[];
  nodes: Record<string, PioSolutionDoc>; // keyed by dotted suffix
  meta: Record<string, ManifestNode>;
};

export type PostflopIndexEntry = {
  stacks: string;
  node_name: string;
  board: string;
  preflop_line: string[] | null;
  alive_positions: string[] | null;
  icm: boolean;
  created_utc: string;
  flop_nodes: number;
  turn_streets?: number;
  cfr_available: boolean;
  /** Where the solve came from. Added server-side per viewer, not by the
   *  watcher: "handHistory" means this board came from a hand the viewer
   *  recorded, "standalone" from a tree the viewer built on /solver (other
   *  people's are filtered out before they get here). */
  source?: "sim" | "handHistory" | "standalone";
  /** The name the viewer gave a "standalone" solve on /solver. Only ever sent
   *  to its author. */
  label?: string | null;
  /** The recorded hand behind a "handHistory" entry, when it was queued after
   *  provenance was tracked. Null for earlier ones. */
  hand_history_id?: number | null;
  solve_job_id?: string | null;
};

/** The three coordinates that identify a solved board everywhere. */
export type SolutionRef = { stacks: string; nodeName: string; board: string };

export const solutionRef = (e: PostflopIndexEntry): SolutionRef => ({
  stacks: e.stacks,
  nodeName: e.node_name,
  board: e.board,
});

export const solutionKey = (e: PostflopIndexEntry): string =>
  `${e.stacks}|${e.node_name}|${e.board}`;

/** Deep link that opens this solved board on the Solutions page. */
export const solutionOpenUrl = (e: PostflopIndexEntry): string =>
  `/solutions/nlh?open=${encodeURIComponent(solutionKey(e))}`;

export type PostflopIndex = {
  schema: number;
  updated_utc?: string;
  entries: PostflopIndexEntry[];
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Authenticated GET returning parsed JSON, null on 404, ApiError otherwise. */
async function authedJson<T>(path: string): Promise<T | null> {
  const res = await authedFetch(path);
  if (res.status === 404) return null;
  if (!res.ok) throw new ApiError(res.status, `${res.status} for ${path}`);
  return (await res.json()) as T;
}

export async function fetchPostflopIndex(): Promise<PostflopIndex | null> {
  return authedJson<PostflopIndex>(`/api/Files/piosolutionsIndex`);
}

/**
 * Remove a board from (or put it back into) the caller's library. Hiding is
 * per-viewer: the solution blobs and the shared index are owned by the solve
 * pipeline, so nothing is destroyed and Undo is exact.
 */
export async function setSolutionHidden(ref: SolutionRef, hidden: boolean): Promise<void> {
  const res = await authedFetch(`/api/solutions/hidden`, {
    method: hidden ? "POST" : "DELETE",
    body: JSON.stringify(ref),
  });
  if (!res.ok) throw new ApiError(res.status, `${res.status} hiding ${ref.board}`);
}

export async function fetchBoardManifest(
  stacks: string,
  nodeName: string,
  board: string
): Promise<BoardManifest | null> {
  return authedJson<BoardManifest>(
    `/api/Files/piosolutions/${stacks}/${nodeName}/${board}/manifest`
  );
}

/** Fetch one street bundle; the server sends gzip bytes with
 * Content-Encoding, which the browser inflates transparently. */
export async function fetchStreetBundle(
  stacks: string,
  nodeName: string,
  board: string,
  seedSuffix: string
): Promise<StreetBundle | null> {
  return authedJson<StreetBundle>(
    `/api/Files/piosolutions/${stacks}/${nodeName}/${board}/streets/${encodeURIComponent(seedSuffix)}.json`
  );
}

/** Queue an on-demand street extraction (turn/river card). */
export async function postNodeRequest(req: {
  stacks: string;
  node: string;
  board: string;
  nodeId: string;
}): Promise<boolean> {
  const res = await authedFetch(`/api/noderequests`, {
    method: "POST",
    body: JSON.stringify(req),
  });
  return res.ok;
}

/**
 * Poll the manifest until a street is extracted. Fast cadence for the normal
 * warm path (seconds); slower once the watcher reports a re-solve (minutes).
 */
export async function pollForStreet(
  stacks: string,
  nodeName: string,
  board: string,
  seedSuffix: string,
  options?: {
    maxAttempts?: number;
    shouldStop?: () => boolean;
    onResolving?: () => void;
  }
): Promise<BoardManifest | null> {
  const maxAttempts = options?.maxAttempts ?? 120;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options?.shouldStop?.()) return null;
    try {
      const manifest = await fetchBoardManifest(stacks, nodeName, board);
      const entry = manifest?.streets?.[seedSuffix];
      if (entry?.extracted) return manifest;
      if (entry?.status === "resolving") options?.onResolving?.();
      await sleep(entry?.status === "resolving" ? 15000 : 3000);
    } catch (err) {
      console.warn(`⚠️ Error polling for street ${seedSuffix}`, err);
      await sleep(3000);
    }
  }
  console.warn(`⌛ Gave up waiting for street ${seedSuffix} on ${board}`);
  return null;
}
