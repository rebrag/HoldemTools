// src/lib/solver/capabilities.ts
//
// What a solve submitted from /solver right now could be, as the API reports
// it (GET /api/solver/capabilities): the intersection of what the engine build
// on the worker can solve, what the worker's pipeline can carry and what the
// upload endpoint accepts, with the restricting layers named for every value
// that is ruled out.
//
// The page builds its game and player controls from this and from nothing
// else. This site deploys on merge; the worker's engine changes only when
// someone updates it. A list of supported games in this file would be true on
// the day it was written and for no longer.
//
// Everything here is defensive on purpose. The response is read field by
// field with a fallback for each, so a value this build has never heard of - a
// new game, a new layer, a new street - becomes a disabled, labelled option
// instead of a crash, and a shape it cannot read at all becomes "unavailable".
//
// React-free and import-free, so the pure-logic specs load the reader without
// the API client (and Firebase) behind it. The fetcher is in solverApi.ts.

/** The response schema this build reads. A higher one is a breaking change by
 *  definition (the API bumps it for nothing else), so it is not guessed at. */
export const CAPABILITIES_SCHEMA = 1;

export interface CapabilityReason {
  /** "engine" | "worker" | "api" today; shown as given if it is something else. */
  layer: string;
  reason: string;
}

export interface CapabilityOption {
  id: string;
  label: string;
  enabled: boolean;
  /** The layers that rule this value out. Empty when enabled. */
  restrictedBy: string[];
  reasons: CapabilityReason[];
  /** One sentence for a tooltip or a line under the control. */
  reason: string | null;
}

export interface GameCapability extends CapabilityOption {
  /** Seat counts; `id` is the count as text ("2"). */
  players: SeatCapability[];
  startingStreets: CapabilityOption[];
}

/** A seat count of a game. */
export interface SeatCapability extends CapabilityOption {
  /** The streets a tree of this many players may start on, where that is not
   *  every street the game lists: three or more players start on the flop,
   *  while a heads-up Pot-Limit Omaha tree may start later. Null when the
   *  count takes every street, and from an API older than the key. */
  startsOn: string[] | null;
}

export interface SolverCapabilities {
  /** False when a job submitted now would have nobody to solve it. */
  available: boolean;
  unavailableReason: string | null;
  /** The solver a standalone job is routed to. */
  solver: string;
  engine: { version: string | null; build: string | null } | null;
  /** How the worker solves a job. It owns these; the page only prints them. */
  solve: SolveSettings | null;
  lastSeenUtc: string | null;
  games: GameCapability[];
  /** What a RECORDED HAND can be solved as, for the games whose hand solves
   *  this response describes (handSolveOffer below). Empty from an API older
   *  than the key, which the recorder reads as "offer nothing". */
  handHistory: HandGameCapability[];
  /** The games whose trees may name a range preset in place of a typed range
   *  (rangePresets.ts), each enabled only while every live worker resolves
   *  them. Empty from an API older than the key, which the form reads as
   *  "ranges are typed". */
  rangePresets: CapabilityOption[];
}

/** One game's answer for a recorded hand. Each seat count is already the whole
 *  verdict - the game's, the flop's and the count's - so there is nothing left
 *  to combine here. */
export interface HandGameCapability extends CapabilityOption {
  /** Players at the flop; `id` is the count as text ("2"). */
  players: CapabilityOption[];
}

export interface SolveSettings {
  targetExploitablePct: number | null;
  timeoutSeconds: number | null;
  /** The targets of the games that have their own, by game id: a Pot-Limit
   *  Omaha river is solved further than a hold'em flop, and its turn less far
   *  than its river. Empty from an API or a worker older than the key, and
   *  then the one target above stands for everything. */
  perGame: GameSolveTarget[];
  /** What of a flop that is read a decision at a time (Pot-Limit Omaha, or
   *  three players and more) is ready beyond the flop when it is solved: the
   *  worker works out turn streets by itself, the most played first. Null
   *  when it works out none ahead, which is every worker and API from before
   *  the key: every later street is then worked out when its card is dealt. */
  turnsAtSolve: TurnsAtSolve | null;
}

/** The turns a flop solve works out by itself: at most this many streets (a
 *  flop line and a card each), within this many seconds after the solve. */
export interface TurnsAtSolve {
  maxStreets: number;
  maxSeconds: number | null;
  /** Whether a Pot-Limit Omaha turn worked out this way can be searched by
   *  hand (it has its whole ranges). */
  wholeRanges: boolean;
}

export interface GameSolveTarget {
  game: string;
  targetExploitablePct: number | null;
  /** By the street a tree starts on, where that differs from the game's. */
  perStreet: StreetSolveSettings[];
  /** How a tree of more players than two is solved, where the game has such
   *  trees and solves them another way (a hold'em flop of three or more is
   *  sampled, not solved to an accuracy). Null when the worker named none. */
  multiway: MultiwaySolveSettings | null;
}

/** A tree of `minSeats` players or more: a number of sampled deals and a time
 *  budget, with no accuracy target. */
export interface MultiwaySolveSettings {
  minSeats: number;
  deals: number | null;
  maxSeconds: number | null;
  core: string | null;
  abstraction: string | null;
}

/** How a tree that starts on one street is solved. Either an accuracy target,
 *  or - on the sampled core, which cannot measure its accuracy as it goes - a
 *  number of sampled deals and a time budget, with no target at all. */
export interface StreetSolveSettings {
  street: string;
  targetExploitablePct: number | null;
  deals: number | null;
  maxSeconds: number | null;
  core: string | null;
  abstraction: string | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const LAYER_NAMES: Record<string, string> = {
  engine: "the solver engine",
  worker: "the solver worker",
  api: "the site",
};

/** "the solver engine and the site" - who still has to change for a value to
 *  become available. An unknown layer is named as the API named it. */
export const layerList = (layers: string[]): string => {
  const names = layers.map((l) => LAYER_NAMES[l] ?? l);
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
};

function readOption(raw: unknown): CapabilityOption | null {
  const o = obj(raw);
  const id = str(o?.id);
  if (!o || !id) return null;
  const reasons: CapabilityReason[] = [];
  for (const r of list(o.reasons)) {
    const layer = str(obj(r)?.layer);
    const reason = str(obj(r)?.reason);
    if (layer && reason) reasons.push({ layer, reason });
  }
  const restrictedBy = list(o.restrictedBy).filter((l): l is string => typeof l === "string");
  return {
    id,
    label: str(o.label) ?? id,
    // Enabled only on an explicit true: a value whose verdict is missing or
    // malformed is not something to offer.
    enabled: o.enabled === true,
    restrictedBy,
    reasons,
    reason: str(o.reason) ?? reasons[0]?.reason ?? null,
  };
}

const readOptions = (raw: unknown): CapabilityOption[] =>
  list(raw)
    .map(readOption)
    .filter((o): o is CapabilityOption => o !== null);

const readSeats = (raw: unknown): SeatCapability[] => {
  const seats: SeatCapability[] = [];
  for (const s of list(raw)) {
    const base = readOption(s);
    if (!base) continue;
    const starts = obj(s)?.startsOn;
    seats.push({
      ...base,
      startsOn: Array.isArray(starts) ? starts.filter((id): id is string => typeof id === "string") : null,
    });
  }
  return seats;
};

/** `solve.perGame`, read entry by entry. Lists, not records keyed by what the
 *  response said: a game named "constructor" is then just a game nobody asks for. */
function readPerGame(raw: unknown): GameSolveTarget[] {
  const out: GameSolveTarget[] = [];
  for (const [game, value] of Object.entries(obj(raw) ?? {})) {
    const perStreet: GameSolveTarget["perStreet"] = [];
    for (const [street, raw] of Object.entries(obj(obj(value)?.perStreet) ?? {})) {
      const s = obj(raw);
      const target = num(s?.targetExploitablePct);
      const deals = num(s?.deals);
      // An entry that says neither how far nor how long says nothing.
      if (target == null && deals == null) continue;
      perStreet.push({
        street,
        targetExploitablePct: target,
        deals,
        maxSeconds: num(s?.maxSeconds),
        core: str(s?.core),
        abstraction: str(s?.abstraction),
      });
    }
    const m = obj(obj(value)?.multiway);
    const minSeats = num(m?.minSeats);
    const multiway: MultiwaySolveSettings | null =
      m && minSeats != null && (num(m.deals) != null || num(m.maxSeconds) != null)
        ? {
            minSeats,
            deals: num(m.deals),
            maxSeconds: num(m.maxSeconds),
            core: str(m.core),
            abstraction: str(m.abstraction),
          }
        : null;
    out.push({ game, targetExploitablePct: num(obj(value)?.targetExploitablePct), perStreet, multiway });
  }
  return out;
}

function readTurnsAtSolve(raw: unknown): TurnsAtSolve | null {
  const t = obj(raw);
  const maxStreets = num(t?.maxStreets);
  if (!t || maxStreets == null || maxStreets < 1) return null;
  return { maxStreets: Math.floor(maxStreets), maxSeconds: num(t.maxSeconds), wholeRanges: t.wholeRanges === true };
}

/** The state shown when nothing usable came back. */
export const unavailableCapabilities = (reason: string): SolverCapabilities => ({
  available: false,
  unavailableReason: reason,
  solver: "htsolver",
  engine: null,
  solve: null,
  lastSeenUtc: null,
  games: [],
  handHistory: [],
  rangePresets: [],
});

/**
 * Read a capabilities response. Never throws: anything that cannot be read is
 * reported as an unavailable solver, which is the one state that is always
 * safe to show.
 */
export function readCapabilities(raw: unknown): SolverCapabilities {
  const o = obj(raw);
  if (!o) return unavailableCapabilities("The solver's status could not be read.");

  const schema = num(o.schema);
  if (schema !== null && schema > CAPABILITIES_SCHEMA) {
    return unavailableCapabilities(
      "This page is older than the solver it is talking to. Reload to get the current version."
    );
  }

  const games: GameCapability[] = [];
  for (const g of list(o.games)) {
    const base = readOption(g);
    if (!base) continue;
    games.push({
      ...base,
      players: readSeats(obj(g)?.players),
      startingStreets: readOptions(obj(g)?.startingStreets),
    });
  }

  const handHistory: HandGameCapability[] = [];
  for (const g of list(obj(o.handHistory)?.games)) {
    const base = readOption(g);
    if (base) handHistory.push({ ...base, players: readOptions(obj(g)?.players) });
  }

  const available = o.available === true;
  const engine = obj(o.engine);
  const solve = obj(o.solve);
  return {
    available,
    unavailableReason: available
      ? null
      : (str(o.unavailableReason) ?? "The solver is not available right now."),
    solver: str(o.solver) ?? "htsolver",
    engine: engine ? { version: str(engine.version), build: str(engine.build) } : null,
    solve: solve
      ? {
          targetExploitablePct: num(solve.targetExploitablePct),
          timeoutSeconds: num(solve.timeoutSeconds),
          perGame: readPerGame(solve.perGame),
          turnsAtSolve: readTurnsAtSolve(solve.turnsAtSolve),
        }
      : null,
    lastSeenUtc: str(o.lastSeenUtc),
    games,
    handHistory,
    rangePresets: readOptions(obj(o.rangePresets)?.games),
  };
}

/** Whether a tree of this game may name a range preset right now. */
export const presetsOffered = (caps: SolverCapabilities | null, gameId: string): boolean =>
  !!caps && caps.available && caps.rangePresets.some((g) => g.id === gameId && g.enabled);

/**
 * Whether a recorded hand of this game that reached the flop with this many
 * players can be offered a solve, as the API said it: the option, enabled or
 * not, or null when the API named no such game or count (an older API names
 * none). The recorder offers only on an enabled option, so everything it does
 * not know is "no offer".
 *
 * This is the question for a hand whose solve is documents on the htsolver
 * worker (a Pot-Limit Omaha hand). A hold'em hand heads-up to the flop is not
 * asked here: it is a board in the library and predates capabilities.
 */
export function handSolveOffer(
  caps: SolverCapabilities,
  gameId: string,
  players: number
): CapabilityOption | null {
  // No solver, no offer, whatever else the response says.
  if (!caps.available) return null;
  const game = caps.handHistory.find((g) => g.id === gameId);
  return game?.players.find((p) => p.id === String(players)) ?? null;
}

/**
 * What THIS BUILD of the page can put into a tree, per game. The API's answer
 * is what the system can solve; the builder below it is one more layer, with a
 * limit of its own: for hold'em it draws a range card a seat for two to nine
 * seats, for Pot-Limit Omaha a range box a seat for two to six, and for both
 * a board of three, four or five cards - a flop, a turn or a river, read off
 * the board (engineTree.ts startStreetFor). A street or a seat count the API
 * enables that is not listed here stays off on the page rather than queue a
 * tree the page cannot describe.
 *
 * Listing a street says the page can BUILD the tree, not that anything solves
 * it: a hold'em turn or river is listed since 2026-12-25 and is still off on
 * the page, because the worker and the API each take a hold'em flop only, and
 * the option carries their reasons (whyDisabled).
 *
 * The seat counts are the most the forms can draw, not what is offered: how
 * many players the solver takes today is the API's answer, a count at a time.
 */
export const PAGE_BUILDS: Readonly<
  Record<string, { players: readonly string[]; startingStreets: readonly string[] }>
> = {
  nlhe: { players: ["2", "3", "4", "5", "6", "7", "8", "9"], startingStreets: ["flop", "turn", "river"] },
  plo: { players: ["2", "3", "4", "5", "6"], startingStreets: ["flop", "turn", "river"] },
};

/** The games this build has a form for. */
export const PAGE_GAMES: readonly string[] = Object.keys(PAGE_BUILDS);

/** What the page can build of one game; nothing, for a game it has no form for. */
export const pageBuilds = (gameId: string) =>
  Object.prototype.hasOwnProperty.call(PAGE_BUILDS, gameId)
    ? PAGE_BUILDS[gameId]
    : { players: [] as readonly string[], startingStreets: [] as readonly string[] };

const PAGE_REASON = "This version of the page cannot build it yet.";

/** An option as the page offers it: the API's verdict, narrowed by PAGE_BUILDS. */
export function forPage<T extends CapabilityOption>(option: T, buildable: readonly string[]): T {
  if (!option.enabled || buildable.includes(option.id)) return option;
  return {
    ...option,
    enabled: false,
    restrictedBy: [...option.restrictedBy, "page"],
    reasons: [...option.reasons, { layer: "page", reason: PAGE_REASON }],
    reason: PAGE_REASON,
  };
}

/**
 * A starting street as it stands for the seat count in play: off when a tree
 * of that many players cannot start there, with a reason that names the
 * count. `starts` is the count's `startsOn` (null: every street).
 */
export function forSeatCount(
  street: CapabilityOption,
  seats: Pick<CapabilityOption, "label">,
  starts: readonly string[] | null
): CapabilityOption {
  if (!street.enabled || starts === null || starts.includes(street.id)) return street;
  const reason = `A tree of ${seats.label.toLowerCase()} starts on the ${starts.join(" or ")}.`;
  return { ...street, enabled: false, reasons: [...street.reasons, { layer: "api", reason }], reason };
}

/** Why an option is off, in one line: its reason, and who has to move. */
export function whyDisabled(option: CapabilityOption): string {
  const layers = option.restrictedBy.filter((l) => l !== "page");
  const who = layers.length > 1 ? ` Still to change: ${layerList(layers)}.` : "";
  return `${option.reason ?? "Not available yet."}${who}`;
}

/** How the worker solves a tree of this game that starts on this street,
 *  where it said so for that street alone. */
export function streetSolveSettings(
  caps: SolverCapabilities,
  gameId?: string | null,
  streetId?: string | null
): StreetSolveSettings | null {
  const own = caps.solve?.perGame.find((g) => g.game === gameId);
  return own?.perStreet.find((s) => s.street === streetId) ?? null;
}

/** The accuracy a solve of this game, started on this street, stops at: the
 *  most specific figure the worker reported. None for a street solved to a
 *  number of deals: the game's target is not that street's. */
export function solveTargetPct(
  caps: SolverCapabilities,
  gameId?: string | null,
  streetId?: string | null
): number | null {
  const own = caps.solve?.perGame.find((g) => g.game === gameId);
  const street = streetSolveSettings(caps, gameId, streetId);
  if (street) return street.targetExploitablePct;
  return own?.targetExploitablePct ?? caps.solve?.targetExploitablePct ?? null;
}

/** "1 billion", "250 million", "800,000". */
const countText = (n: number): string => {
  for (const [size, word] of [
    [1e9, "billion"],
    [1e6, "million"],
  ] as const) {
    if (n >= size) return `${Number((n / size).toFixed(1))} ${word}`;
  }
  return Math.round(n).toLocaleString("en-US");
};

/** How a sampled solve is run, in a sentence. `deals` is the most a solve is
 *  given: the worker asks for fewer on a smaller tree, and a worker from
 *  before that rule runs exactly this many. */
function sampledSettingsText(deals: number | null, maxSeconds: number | null): string | null {
  const parts: string[] = [];
  if (deals != null) parts.push(`as many sampled deals as its tree calls for, at most ${countText(deals)}`);
  if (maxSeconds != null) parts.push(`${Math.max(1, Math.round(maxSeconds / 60))} min`);
  if (parts.length === 0) return null;
  return (
    `A solve runs ${parts.join(", or ")}${parts.length > 1 ? ", whichever comes first," : ""} ` +
    "with similar hands grouped. Its accuracy is not measured on each solve."
  );
}

/**
 * What of a flop solve is ready when, in the worker's own figures: the flop
 * with the solve, then the turns the worker works out by itself where it said
 * it does, then everything else the first time its card is dealt. For a solve
 * that is read a decision at a time - Pot-Limit Omaha, or three players and
 * more.
 *
 * It names no wait for a street that is worked out on request: how long that
 * takes on the real queue has not been measured.
 */
export function flopStreetsText(caps: SolverCapabilities | null | undefined): string {
  const turns = caps?.solve?.turnsAtSolve ?? null;
  if (!turns) {
    return "The flop is ready when the solve is; each turn and river is worked out the first time you deal its card.";
  }
  const minutes = turns.maxSeconds != null ? Math.max(1, Math.round(turns.maxSeconds / 60)) : null;
  return (
    "The flop is ready when the solve is. Its turns are worked out next, the ones behind the most played flop lines first: " +
    `up to ${countText(turns.maxStreets)} of them` +
    (minutes != null ? `, for at most ${minutes} min` : "") +
    ". Any other turn, and every river, is worked out the first time you deal its card."
  );
}

/** How the worker solves a tree of this game with this many players, where
 *  that is not the way it solves the game heads-up. */
export function multiwaySolveSettings(
  caps: SolverCapabilities,
  gameId: string,
  players: number
): MultiwaySolveSettings | null {
  const own = caps.solve?.perGame.find((g) => g.game === gameId)?.multiway ?? null;
  return own && players >= own.minSeats ? own : null;
}

/** The same for a tree of this many players, or null when the worker said
 *  nothing about one. */
export function multiwaySettingsText(caps: SolverCapabilities, gameId: string, players: number): string | null {
  const own = multiwaySolveSettings(caps, gameId, players);
  return own ? sampledSettingsText(own.deals, own.maxSeconds) : null;
}

/** "A solve stops at 0.2% of the pot or after 30 min." - the worker's own
 *  settings for the game and street in play, or null when it reported none.
 *  Never a promise about one solve. */
export function solveSettingsText(
  caps: SolverCapabilities,
  gameId?: string | null,
  streetId?: string | null
): string | null {
  const sampled = streetSolveSettings(caps, gameId, streetId);
  if (sampled && sampled.targetExploitablePct == null && sampled.deals != null) {
    return sampledSettingsText(sampled.deals, sampled.maxSeconds);
  }
  const target = solveTargetPct(caps, gameId, streetId);
  const timeout = caps.solve?.timeoutSeconds;
  if (target == null && timeout == null) return null;
  const parts: string[] = [];
  if (target != null) parts.push(`at ${Number(target.toFixed(3))}% of the pot`);
  if (timeout != null) parts.push(`after ${Math.max(1, Math.round(timeout / 60))} min`);
  return `A solve stops ${parts.join(" or ")}, whichever comes first.`;
}
