// src/lib/solver/standaloneSolve.ts
//
// A standalone solve: a tree built by hand on /solver, rather than inherited
// from a preflop sim line or a recorded hand. This module is everything about
// one that is not React - the default spot, the upload body, the job list -
// so the pure-logic specs (and the real-engine check that feeds this page's
// own output to engine.exe) import it directly. For the same reason it imports
// no API client: the two fetchers live in solverApi.ts.
//
// The upload goes down the same path as every other solve: POST
// /api/gametrees, with the PioSOLVER text and the engine tree serialized from
// ONE TreeParams object, so the two cannot describe different spots. What
// makes it standalone is `kind`, and the API takes it from there: it derives
// the board's place in the library from the validated tree, never dedupes it,
// lists it for its author only and applies the per-user limits. Which solver
// runs it is the API's switch (Solve:Solver:Standalone), never this page's.
import { getDefaultRange } from "./defaultRanges";
import { engineTreeFromParams, type EngineTree } from "./engineTree";
import type { SolveJobDto } from "./solveJobs";
import {
  DEFAULT_TREE_SIZES,
  POSTFLOP_ORDER,
  buildTreeConfigText,
  cloneTreeSizes,
  type TreeParams,
} from "./treeConfig";
import type { UploadGameTreeBody } from "./uploadGameTree";

/** Chips per big blind. A standalone tree is typed in big blinds, the same
 *  convention as a preflop sim, so the solved board reads in bb everywhere. */
export const STANDALONE_CHIP_SCALE = 100;

export const MAX_LABEL_CHARS = 60;

export type Position = (typeof POSTFLOP_ORDER)[number];

export interface StandaloneSeats {
  oop: Position;
  ip: Position;
}

/**
 * The two positions every heads-up tree from /solver is labelled with. The
 * page has no position to pick: it calls the seats Player 1 (out of position)
 * and Player 0 (the button), as MonkerSolver does (playerNames.ts). A label is
 * still sent, because the Solution Library and both watchers key a two-seat
 * board on its positions and read OOP and IP from them by acting order, so it
 * is the same pair every time and nobody chooses it.
 */
export const DEFAULT_SEATS: StandaloneSeats = { oop: "BB", ip: "BTN" };

export const seatsValid = (seats: StandaloneSeats): boolean =>
  POSTFLOP_ORDER.indexOf(seats.oop) >= 0 &&
  POSTFLOP_ORDER.indexOf(seats.oop) < POSTFLOP_ORDER.indexOf(seats.ip);

/** A starting range for a seat, so the two range cards are never empty: the
 *  big blind defends, the small blind flats, everyone else opened. These are
 *  the same canned charts the hand-history solve offer starts from. */
export const defaultRangeFor = (pos: Position, role: "oop" | "ip"): Record<string, number> => {
  if (pos === "BB") return getDefaultRange(pos, "bbDefend");
  if (role === "oop" && pos === "SB") return getDefaultRange(pos, "flatCall");
  return getDefaultRange(pos, "open");
};

/**
 * The spot the page opens on: a single-raised pot, button against the big
 * blind, 100bb deep. 2.5bb open, called, with the small blind's half a big
 * blind dead - 5.5bb in the middle and 97.5bb behind.
 *
 * Everything in it is editable; it exists so the first thing a new user sees
 * is a tree that would solve, not an empty form.
 */
export const defaultStandaloneParams = (seats: StandaloneSeats = DEFAULT_SEATS): TreeParams => ({
  rangeOOP: defaultRangeFor(seats.oop, "oop"),
  rangeIP: defaultRangeFor(seats.ip, "ip"),
  potChips: 550,
  effectiveStackChips: 9750,
  chipScale: STANDALONE_CHIP_SCALE,
  allinThreshold: 60,
  addAllinOnlyIfLessThanThisTimesThePot: 250,
  mergeSimilarBets: true,
  mergeSimilarBetsThreshold: 12,
  oop: cloneTreeSizes(DEFAULT_TREE_SIZES.oop),
  ip: cloneTreeSizes(DEFAULT_TREE_SIZES.ip),
  // No ICM on this page; the literals are the inert ones a non-ICM sim sends
  // (stacks: OOP then IP, which is how Pio matches them to Range0 / Range1).
  icm: { enabled: false, payoutsLiteral: "0\\n0\\n0", stacksLiteral: "9750\\n9750" },
});

/** The name as it will be stored: whitespace collapsed, capped. The API
 *  applies the same rule; doing it here keeps the field and the list agreeing. */
export const cleanLabel = (label: string): string =>
  label.replace(/\s+/g, " ").trim().slice(0, MAX_LABEL_CHARS);

export interface StandaloneUpload {
  /** The body for uploadGameTree. */
  body: UploadGameTreeBody;
  /** The same tree again, for callers that want to look at it. */
  engineTree: EngineTree;
}

/**
 * The upload for a tree. Throws a readable Error when the spot cannot be
 * built (a seat pair out of order, a non-integer pot); the page shows the
 * message and submits nothing.
 *
 * `folder`, `line`, `actingPos` and `alivePositions` are empty on purpose: for
 * a standalone upload the API ignores whatever is sent and derives them from
 * the engine tree.
 *
 * `boardCards` is the whole board, three to five cards, and the tree starts
 * where they stop: a flop, a turn or a river, in both the Pio text (`#Board#`)
 * and the engine tree (sizing for that street and those after it). Only a
 * flop has ever been accepted: the API and the worker each take a hold'em
 * flop and nothing else today, so the page asks the capabilities before it
 * builds a later street, and the turn and river uploads are unverified past
 * this function.
 */
export function buildStandaloneUpload(args: {
  params: TreeParams;
  boardCards: string[];
  seats: StandaloneSeats;
  label: string;
}): StandaloneUpload {
  const { params, boardCards, seats } = args;
  if (!seatsValid(seats)) {
    throw new Error(`${seats.oop} does not act before ${seats.ip} after the flop.`);
  }
  if (boardCards.length < 3 || boardCards.length > 5 || new Set(boardCards).size !== boardCards.length) {
    throw new Error("Pick three to five different board cards.");
  }
  // Pio matches the stacks literal positionally against Range0 / Range1.
  const withStacks: TreeParams = {
    ...params,
    icm: {
      enabled: false,
      payoutsLiteral: "0\\n0\\n0",
      stacksLiteral: `${params.effectiveStackChips}\\n${params.effectiveStackChips}`,
    },
  };
  const engineTree = engineTreeFromParams(withStacks, boardCards, seats);
  return {
    engineTree,
    body: {
      kind: "standalone",
      label: cleanLabel(args.label),
      folder: "",
      line: [],
      actingPos: "",
      isICM: false,
      text: buildTreeConfigText(withStacks, boardCards),
      alivePositions: [],
      engineTree,
    },
  };
}

/* ───────────────────────────── the job list ───────────────────────────── */

export interface StandaloneLimits {
  /** Admins: no limits apply. */
  unlimited: boolean;
  maxOpenJobs: number;
  dailyCap: number;
  openJobs: number;
  usedToday: number;
  /** When the daily cap frees a slot, if that is what is in the way. */
  nextSlotUtc: string | null;
  /** Why a new solve would be refused now, in the API's words, or null. */
  refusal: string | null;
  refusalCode: string | null;
}

export interface StandaloneJobs {
  jobs: SolveJobDto[];
  limits: StandaloneLimits | null;
}

const OPEN_STATUSES: ReadonlySet<string> = new Set([
  "Queued",
  "Claimed",
  "Solving",
  "Extracting",
  "Uploading",
]);

export const isOpenJob = (job: { status: string }): boolean =>
  OPEN_STATUSES.has(job.status);

/** A Pot-Limit Omaha job: read on /solutions/plo rather than in the Solution Library. */
export const isPloJob = (job: Pick<SolveJobDto, "game">): boolean => job.game === "plo";

/** A hold'em job of three or more players: read on /solutions/multiway, a
 *  decision at a time, as a PLO job is. */
export const isMultiwayJob = (job: Pick<SolveJobDto, "game"> & Partial<Pick<SolveJobDto, "seats">>): boolean =>
  !isPloJob(job) && (job.seats ?? 2) > 2;

/**
 * Whether a job has something to open yet.
 *
 * A hold'em board is published flop first: once the job is past extraction
 * its manifest and library entry exist, minutes before the turns finish. A PLO
 * solve is published as a set of per-decision documents and is served only
 * once all of them are there, which is Done.
 */
export const isViewable = (
  job: Pick<SolveJobDto, "status" | "resultStacks" | "resultNodeName" | "board" | "game"> &
    Partial<Pick<SolveJobDto, "seats">>
): boolean =>
  isPloJob(job) || isMultiwayJob(job)
    ? job.status === "Done"
    : (job.status === "Uploading" || job.status === "Done") &&
      !!job.resultStacks &&
      !!job.resultNodeName &&
      !!job.board;

/** Where a job's result opens: the /solutions deep link for a hold'em board
 *  (same key as solutionOpenUrl), or the solved spot on /solutions/plo, whose id is the
 *  job's. */
export const jobSolutionUrl = (
  job: Pick<SolveJobDto, "resultStacks" | "resultNodeName" | "board"> &
    Partial<Pick<SolveJobDto, "id" | "game" | "seats">>
): string =>
  job.game === "plo" && job.id
    ? `/solutions/plo?solve=${encodeURIComponent(job.id)}`
    : (job.seats ?? 2) > 2 && job.id
    ? `/solutions/multiway?solve=${encodeURIComponent(job.id)}`
    : `/solutions/nlh?open=${encodeURIComponent(`${job.resultStacks}|${job.resultNodeName}|${job.board}`)}`;

/** What a job row says about where the job is. */
export function jobStageText(
  job: Pick<SolveJobDto, "status" | "queuePosition" | "game"> & Partial<Pick<SolveJobDto, "seats" | "board">>
): string {
  switch (job.status) {
    case "Queued":
      return job.queuePosition && job.queuePosition > 1
        ? `Queued, #${job.queuePosition} in line`
        : "Queued";
    case "Claimed":
      return "Starting";
    case "Solving":
      return "Solving";
    case "Extracting":
      // A solve read a decision at a time has no turns to prepare: the
      // worker is reading its decisions out.
      if (isPloJob(job) || isMultiwayJob(job)) return "Reading the decisions";
      // A library board is published from the street its tree starts on with
      // the street after it: a flop with its turns, a turn with its rivers,
      // and a river by itself. The row's board says which (two characters a
      // card); a row with none is a flop, as every board once was.
      return (job.board?.length ?? 0) >= 10
        ? "Preparing the river"
        : (job.board?.length ?? 0) === 8
        ? "Preparing rivers"
        : "Preparing turns";
    case "Uploading":
      return "Publishing";
    case "Done":
      return "Solved";
    case "Failed":
      return "Failed";
    default:
      // A stage this build has not heard of: say what the API said.
      return String(job.status);
  }
}

/** "4:07" from a start time, or null when there is no start yet. */
export function elapsedText(fromUtc: string | null | undefined, now: number): string | null {
  if (!fromUtc) return null;
  const start = Date.parse(fromUtc);
  if (!Number.isFinite(start)) return null;
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
