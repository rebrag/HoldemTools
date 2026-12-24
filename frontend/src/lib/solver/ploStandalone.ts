// src/lib/solver/ploStandalone.ts
//
// A Pot-Limit Omaha spot built by hand on /solver: the draft the form edits,
// what stands between it and a solve, and the upload it becomes. Pure and
// free of the API client, like standaloneSolve.ts, so the specs load it alone.
//
// It is the same kind of upload as a hold'em tree from this page (POST
// /api/gametrees, `kind: "standalone"`), with three differences the game makes:
//
//   - There is no PioSOLVER text. Pio has no Omaha, so the engine tree is the
//     whole description and `text` is empty.
//   - The tree starts on the river, the turn or the flop. A river is five
//     board cards and sizing for that street alone; a turn is four, with sizing
//     for the turn and for the river that follows every card it can be; a flop
//     is three, with sizing for all three streets. A flop is solved on another
//     core (sampled deals and hand buckets, to a time budget), so its sizing is
//     its own and carries the one thing the other two trees do not offer: a
//     lead, OOP's bet into the player who bet the street before.
//   - A range is text in the engine's PLO syntax (a subset of GTO Wizard's
//     filter syntax), not a 13x13 grid: there are 270,725 four-card hands.
//
// What the result is differs too. A hold'em job becomes a board in the
// Solution Library; a PLO job is read on /solutions/plo, one decision at a time.
import {
  DEFAULT_SEATS,
  STANDALONE_CHIP_SCALE,
  cleanLabel,
  seatsValid,
  type StandaloneSeats,
} from "./standaloneSolve";
import { PLO_MULTIWAY_MAX_SEATS, multiwaySeatsValid } from "./multiwaySeats";
import type { UploadGameTreeBody } from "./uploadGameTree";

/** The streets this form can start a tree on, in the order they are played. */
export type PloStreet = "flop" | "turn" | "river";
export const PLO_STREETS: readonly PloStreet[] = ["flop", "turn", "river"];

/** The street a capabilities id names, for the ones this form builds. */
export const asPloStreet = (id: string | null | undefined): PloStreet | null =>
  id === "flop" || id === "turn" || id === "river" ? id : null;

/** How many board cards are out when a tree starts on a street. */
export const ploBoardCount = (street: PloStreet): number =>
  street === "flop" ? 3 : street === "turn" ? 4 : 5;

export interface PloSeatSizes {
  /** Bet sizes, percent of the pot, space or comma separated. */
  bet: string;
  /** Raise sizes, the same way. Empty: this seat never raises. */
  raise: string;
  /** Lead sizes, OOP's alone and only on a flop tree's turn and river: a bet
   *  into the player who bet the street before. Empty: OOP checks to them. */
  donk?: string;
}

/** One street's sizing, as typed. */
export interface PloStreetSizes {
  oop: PloSeatSizes;
  ip: PloSeatSizes;
  /** How many times a bet may be raised on the street. 0: a bet can only be
   *  called or folded. Not the engine's `max_raises` - see engineMaxRaises. */
  maxRaises: number;
}

/** A flop tree's sizing, one block per street. */
export interface PloFlopSizes {
  flop: PloStreetSizes;
  turn: PloStreetSizes;
  river: PloStreetSizes;
}

/** A seat between OOP and IP on a tree of three or more players. */
export interface PloMidSeat {
  /** The seat's position (multiwaySeats.ts MULTIWAY_ORDER). */
  seat: string;
  range: string;
  /** A range preset for the seat, as `oopPreset` is for OOP. */
  preset?: string;
}

/** The form's state, as typed. Money is in big blinds. */
export interface PloDraft {
  label: string;
  seats: StandaloneSeats;
  /** The street the tree starts on. */
  street: PloStreet;
  board: string;
  pot: string;
  /** One effective stack: the engine's heads-up PLO takes equal stacks. */
  stack: string;
  oopRange: string;
  ipRange: string;
  /** A range preset chosen for a seat, by its id in the catalogue
   *  (rangePresets.ts). Set: the seat's range is the preset's, and the typed
   *  text above is kept but not sent, so going back to typing loses nothing.
   *  A preset is a whole preflop range - tens of thousands of hands, far past
   *  what an upload carries - so the upload names it and the worker fetches it. */
  oopPreset?: string;
  ipPreset?: string;
  /** The seats between OOP and IP, in the order they act: a tree of three or
   *  more players, which is a flop from a recorded hand or from /solver's
   *  three-player draft (multiwayStandalone.ts). Absent or empty: heads-up. With them the tree is read
   *  differently in three ways: the seats are named by the recorder's
   *  positions, every seat has its own stack (`stacks`), and the sizes are
   *  for two groups - `oop` is the seat that acts first, `ip` every other
   *  seat - which is how the engine reads a tree's two sizing keys. */
  mid?: PloMidSeat[];
  /** A stack a seat on such a tree, first to act first (OOP, the seats
   *  between, IP). Past two seats the engine pays side pots, so the short
   *  stack is not everybody's. Heads-up the two share `stack`. */
  stacks?: string[];
  /** The river's sizing. These three keys are a draft's oldest, from when a
   *  river was the only tree; they keep their names so a saved draft reads. */
  oop: PloSeatSizes;
  ip: PloSeatSizes;
  maxRaises: number;
  /** The turn's sizing. Read only when the tree starts there, and kept when
   *  it does not, so switching street and back loses nothing. */
  turn: PloStreetSizes;
  /** A flop tree's sizing, every street of it, kept apart from the two above
   *  the same way. A flop is solved on another core, so what it can afford
   *  is another question (see defaultPloDraft). */
  flopTree: PloFlopSizes;
}

/** The most raises the form offers: bet, raise, re-raise, and one more. */
export const PLO_MAX_RAISES = 3;

/**
 * The engine's `max_raises` for a number of raises. The engine counts every
 * aggressive action on the street, the opening bet included
 * (engine/src/game/betting_tree.cpp), so "a bet and one raise" is 2 there and
 * its 1 means a bet that cannot be raised. The form says raises, because that
 * is what someone reads the word as; this is the one place the two meet.
 */
export const engineMaxRaises = (raises: number): number =>
  Math.max(0, Math.min(PLO_MAX_RAISES, Math.round(raises))) + 1;
/** The API's cap on a range's length (EngineTreeValidator.MaxRangeChars). */
export const PLO_MAX_RANGE_CHARS = 16 * 1024;
/** A bet at or past this share of the stack is an all-in instead, where the
 *  pot allows one. Fixed on this page, as the solve settings are. */
export const PLO_ALLIN_THRESHOLD = 0.6;

/**
 * The spot the form opens on: a river, every hand for both seats, a 20bb pot
 * with 80bb behind, half-pot and pot bets and one pot raise. Everything but
 * the board, so the first thing on screen is one card pick away from a tree
 * that solves.
 *
 * The turn's defaults are one bet size, three quarters of the pot, and one
 * raise. That is a choice about size, not taste: a turn tree holds a river for
 * each of the 48 cards that can come, so with every hand in both ranges this
 * one is 1,590 decisions and about 77 GB to solve (the engine's own dry-run),
 * and a second turn bet size or a third river one puts it past what the
 * solver's machine holds. The worker refuses a tree that does not fit, by
 * name; narrower ranges are what buy more sizes.
 *
 * The flop's defaults are the spot its solve time was measured on
 * (engine/docs/plo-plan.md, "A flop on the sampled core"): a third and three
 * quarters of the pot on the flop, half and pot on the turn and the river with
 * OOP able to lead the same sizes, a pot raise everywhere. A flop is solved to
 * a fixed number of sampled deals, not to an accuracy, so its size buys time
 * rather than memory: about half an hour for that tree, with real ranges and
 * 96.5bb behind a 7.5bb pot.
 */
export const defaultPloDraft = (): PloDraft => ({
  label: "",
  seats: DEFAULT_SEATS,
  street: "river",
  board: "",
  pot: "20",
  stack: "80",
  oopRange: "*",
  ipRange: "*",
  oop: { bet: "50 100", raise: "100" },
  ip: { bet: "50 100", raise: "100" },
  maxRaises: 1,
  turn: {
    oop: { bet: "75", raise: "100" },
    ip: { bet: "75", raise: "100" },
    maxRaises: 1,
  },
  flopTree: {
    flop: {
      oop: { bet: "33 75", raise: "100" },
      ip: { bet: "33 75", raise: "100" },
      maxRaises: 1,
    },
    turn: {
      oop: { bet: "50 100", raise: "100", donk: "50 100" },
      ip: { bet: "50 100", raise: "100" },
      maxRaises: 1,
    },
    river: {
      oop: { bet: "50 100", raise: "100", donk: "50 100" },
      ip: { bet: "50 100", raise: "100" },
      maxRaises: 1,
    },
  },
});

/** One seat of a draft's tree, whichever keys hold it. */
export interface PloSeatOfDraft {
  /** "oop" and "ip" are the first and the last to act; "mid" with `index`
   *  is one between them. */
  slot: "oop" | "ip" | "mid";
  index: number;
  seat: string;
  range: string;
  preset: string | undefined;
  /** The seat's own stack as typed: `stack` heads-up. */
  stack: string;
}

/** Whether a draft is a tree of three or more players. */
export const ploIsMultiway = (draft: PloDraft): boolean => (draft.mid?.length ?? 0) > 0;

/** A draft's seats in the order they act. */
export function ploSeatsOf(draft: PloDraft): PloSeatOfDraft[] {
  const mid = draft.mid ?? [];
  const own = (at: number) => (mid.length > 0 ? (draft.stacks?.[at] ?? "") : draft.stack);
  return [
    { slot: "oop", index: 0, seat: draft.seats.oop, range: draft.oopRange, preset: draft.oopPreset, stack: own(0) },
    ...mid.map(
      (m, i): PloSeatOfDraft => ({
        slot: "mid",
        index: i,
        seat: m.seat,
        range: m.range,
        preset: m.preset,
        stack: own(i + 1),
      })
    ),
    {
      slot: "ip",
      index: 0,
      seat: draft.seats.ip,
      range: draft.ipRange,
      preset: draft.ipPreset,
      stack: own(mid.length + 1),
    },
  ];
}

/** A draft with one seat's range, or its preset, replaced. `preset`
 *  undefined leaves the preset alone; null takes it off. */
export function withPloSeat(
  draft: PloDraft,
  at: Pick<PloSeatOfDraft, "slot" | "index">,
  next: { range?: string; preset?: string | null }
): PloDraft {
  const out: PloDraft = { ...draft };
  if (at.slot === "mid") {
    out.mid = (draft.mid ?? []).map((m, i) => {
      if (i !== at.index) return m;
      const seat: PloMidSeat = { ...m };
      if (next.range !== undefined) seat.range = next.range;
      if (next.preset === null) delete seat.preset;
      else if (next.preset !== undefined) seat.preset = next.preset;
      return seat;
    });
    return out;
  }
  const rangeKey = at.slot === "oop" ? "oopRange" : "ipRange";
  const presetKey = at.slot === "oop" ? "oopPreset" : "ipPreset";
  if (next.range !== undefined) out[rangeKey] = next.range;
  if (next.preset === null) delete out[presetKey];
  else if (next.preset !== undefined) out[presetKey] = next.preset;
  return out;
}

/** The cards a board string names, in order, repeats and all. */
export const ploBoardCards = (board: string): string[] =>
  (board.match(/[2-9TJQKA][hdcs]/gi) ?? []).map((c) => c[0].toUpperCase() + c[1].toLowerCase());

/** Whether a street's sizing is read from the flop tree's: always on a tree
 *  that starts on the flop, and for the flop itself whatever the tree. */
const inFlopTree = (draft: PloDraft, street: PloStreet): boolean =>
  draft.street === "flop" || street === "flop";

/** A street's sizing in the draft's tree, whichever keys hold it. */
export const ploStreetSizes = (draft: PloDraft, street: PloStreet): PloStreetSizes =>
  inFlopTree(draft, street)
    ? draft.flopTree[street]
    : street === "turn"
      ? draft.turn
      : { oop: draft.oop, ip: draft.ip, maxRaises: draft.maxRaises };

/** A draft with one street's sizing replaced, in the draft's tree. */
export const withPloStreetSizes = (draft: PloDraft, street: PloStreet, sizes: PloStreetSizes): PloDraft =>
  inFlopTree(draft, street)
    ? { ...draft, flopTree: { ...draft.flopTree, [street]: sizes } }
    : street === "turn"
      ? { ...draft, turn: sizes }
      : { ...draft, oop: sizes.oop, ip: sizes.ip, maxRaises: sizes.maxRaises };

/** Whether OOP may lead on a street of a tree that starts on `start`: only a
 *  flop tree offers it, and not on the flop, where no one has bet before. */
export const ploOffersLead = (start: PloStreet, street: PloStreet): boolean =>
  start === "flop" && street !== "flop";

/** The streets a tree that starts on `street` plays, in order. */
export const ploStreetsFrom = (street: PloStreet): PloStreet[] =>
  PLO_STREETS.slice(PLO_STREETS.indexOf(street));

/**
 * The street a board starts a tree on: three cards are a flop, four a turn,
 * five a river. /solver has no street to pick - the board says it. A board
 * still being put in (fewer than three cards) is a flop's, the first tree it
 * can become; one with more than five is a river's, and the blocker says it
 * is not a board.
 */
export function ploStreetOfBoard(board: string): PloStreet {
  const cards = ploBoardCards(board).length;
  return cards >= 5 ? "river" : cards === 4 ? "turn" : "flop";
}

/** A draft on the street its own board says. The same draft when it already
 *  is. Nothing else moves: each tree keeps its own sizes (see PloDraft). */
export function withBoardStreet(draft: PloDraft): PloDraft {
  const street = ploStreetOfBoard(draft.board);
  return draft.street === street ? draft : { ...draft, street };
}

/** The characters the engine's PLO range syntax is written in. The API holds
 *  an upload to the same set; whether a range PARSES is the engine's to say. */
const RANGE_ALPHABET = /^[A-Za-z0-9:,.!* ]+$/;

/** Why a range cannot be sent, or null. */
export function ploRangeProblem(range: string): string | null {
  const text = range.trim();
  if (!text) return "needs a range.";
  if (text.length > PLO_MAX_RANGE_CHARS) return "range is too long.";
  if (!RANGE_ALPHABET.test(text)) {
    return "range has a character the PLO range syntax does not use.";
  }
  return null;
}

/**
 * Sizes as numbers, or null when the box holds something that is not one.
 * Pot-limit: a bet or a raise is at most the pot, so a size is a percent in
 * (0, 100] - there is no "a" for all-in here, because the pot decides whether
 * one is allowed.
 */
export function ploSizes(text: string): number[] | null {
  const out: number[] = [];
  for (const raw of text.split(/[\s,]+/).filter(Boolean)) {
    if (!/^\d+(\.\d+)?$/.test(raw)) return null;
    const v = Number(raw);
    if (!(v > 0 && v <= 100)) return null;
    out.push(v);
  }
  return out.length <= 8 ? out : null;
}

const chips = (bb: string): number => Math.round(Number(bb) * STANDALONE_CHIP_SCALE);

/**
 * The first thing standing between a draft and a solve, in the order someone
 * would fix them, or null. One line: the page shows it beside the button.
 * `names` is what the form calls the seats, in acting order, where that is not
 * their positions (/solver's player numbers).
 */
export function ploDraftBlocker(draft: PloDraft, names?: readonly string[]): string | null {
  const board = ploBoardCards(draft.board);
  const count = ploBoardCount(draft.street);
  if (board.length !== count || new Set(board).size !== count) {
    return draft.street === "flop"
      ? "Pick the three flop cards."
      : draft.street === "turn"
        ? "Pick the four board cards: the flop and the turn."
        : "Pick the five board cards.";
  }
  const seats = ploSeatsOf(draft);
  const multiway = ploIsMultiway(draft);
  if (multiway) {
    if (draft.street !== "flop") return "Three or more players are solved from the flop.";
    if (!multiwaySeatsValid(seats.map((s) => s.seat), PLO_MULTIWAY_MAX_SEATS)) {
      return `The seats are not three to ${PLO_MULTIWAY_MAX_SEATS} positions in acting order.`;
    }
  }
  const called = (seat: PloSeatOfDraft) => names?.[seats.indexOf(seat)] ?? seat.seat;
  for (const seat of seats) {
    // A preset is the seat's range; the typed text is not sent.
    if (seat.preset) continue;
    const problem = ploRangeProblem(seat.range);
    if (problem) return `${called(seat)} ${problem}`;
  }
  const pot = chips(draft.pot);
  if (!(Number.isFinite(pot) && pot > 0)) return "The pot has to be more than zero.";
  for (const seat of multiway ? seats : seats.slice(0, 1)) {
    const stack = chips(seat.stack);
    if (!(Number.isFinite(stack) && stack > 0)) {
      return multiway ? `${called(seat)}'s stack has to be more than zero.` : "The stacks have to be more than zero.";
    }
  }
  const streets = ploStreetsFrom(draft.street).map((s) => ploStreetSizes(draft, s));
  const leads = ploStreetsFrom(draft.street)
    .filter((s) => ploOffersLead(draft.street, s))
    .map((s) => ploStreetSizes(draft, s).oop.donk ?? "");
  if (leads.some((lead) => ploSizes(lead) === null)) {
    return "A size is a percent of the pot, from 1 to 100: pot-limit allows no bigger bet.";
  }
  for (const sizes of streets.flatMap((s) => [s.oop, s.ip])) {
    if (ploSizes(sizes.bet) === null || ploSizes(sizes.raise) === null) {
      return "A size is a percent of the pot, from 1 to 100: pot-limit allows no bigger bet.";
    }
  }
  // An empty Bet box is not a problem: that seat checks the street, and a
  // street nobody has a size for is checked through. The engine builds it.
  return null;
}

/** One seat's block on a street, in the engine's keys. `donks` is OOP's
 *  leads, and only where the form offers one; without it OOP never leads. */
interface PloSeatSizing {
  bets: number[];
  donks?: number[];
  raises: number[];
}

/** One street's block, in the engine's keys. */
export interface PloStreetSizing {
  oop: PloSeatSizing;
  ip: PloSeatSizing;
  allin_threshold: number;
  max_raises: number;
}

/** A seat of the tree: its range typed out, or the id of a range preset
 *  (never both; the API refuses a seat with the two). */
export type PloEnginePlayer =
  | { seat: string; stack: number; range: string }
  | { seat: string; stack: number; preset: string };

/** htsolver's tree block for a PLO flop, turn or river: the contract the API
 *  whitelists. `bet_sizing` holds the starting street and those after it. */
export interface PloEngineTree {
  schema: 1;
  game: "plo";
  board: string;
  pot: number;
  chip_scale: number;
  players: PloEnginePlayer[];
  bet_sizing: { flop?: PloStreetSizing; turn?: PloStreetSizing; river: PloStreetSizing };
  preflop_aggressor: "none";
}

export interface PloUpload {
  body: UploadGameTreeBody;
  engineTree: PloEngineTree;
}

/**
 * The upload for a draft. Throws a readable Error when the draft is not a spot
 * (ploDraftBlocker says the same thing first; this is the check that cannot be
 * skipped). `folder`, `line`, `actingPos` and `alivePositions` are empty for
 * the reason they are in buildStandaloneUpload: the API derives them.
 */
export function buildPloUpload(draft: PloDraft): PloUpload {
  // Three or more seats are named by the recorder's positions, and the
  // blocker holds them to their own order.
  if (!ploIsMultiway(draft) && !seatsValid(draft.seats)) {
    throw new Error(`${draft.seats.oop} does not act before ${draft.seats.ip} after the flop.`);
  }
  const blocker = ploDraftBlocker(draft);
  if (blocker) throw new Error(blocker);

  // In the engine's key order. A lead is sent only where the form offers one
  // and something is typed: no `donks` is the engine's "OOP never leads".
  const seat = (s: PloSeatSizes, lead: boolean): PloSeatSizing => {
    const donks = lead ? ploSizes(s.donk ?? "")! : [];
    return {
      bets: ploSizes(s.bet)!,
      ...(donks.length > 0 ? { donks } : {}),
      raises: ploSizes(s.raise)!,
    };
  };
  const sizing = (street: PloStreet): PloStreetSizing => {
    const sizes = ploStreetSizes(draft, street);
    return {
      oop: seat(sizes.oop, ploOffersLead(draft.street, street)),
      ip: seat(sizes.ip, false),
      allin_threshold: PLO_ALLIN_THRESHOLD,
      max_raises: engineMaxRaises(sizes.maxRaises),
    };
  };
  const player = ({ seat, range, preset, stack: typed }: PloSeatOfDraft): PloEnginePlayer => {
    const stack = chips(typed);
    return preset ? { seat, stack, preset } : { seat, stack, range: range.trim() };
  };
  const engineTree: PloEngineTree = {
    schema: 1,
    game: "plo",
    board: ploBoardCards(draft.board).join(" "),
    pot: chips(draft.pot),
    chip_scale: STANDALONE_CHIP_SCALE,
    // First to act first. Past two seats the first reads `oop` below and
    // every other seat `ip`.
    players: ploSeatsOf(draft).map(player),
    // In the order the streets are played. A river tree has no turn key at
    // all: the API holds an upload to exactly the streets its board plays.
    bet_sizing:
      draft.street === "flop"
        ? { flop: sizing("flop"), turn: sizing("turn"), river: sizing("river") }
        : draft.street === "turn"
          ? { turn: sizing("turn"), river: sizing("river") }
          : { river: sizing("river") },
    preflop_aggressor: "none",
  };
  return {
    engineTree,
    body: {
      kind: "standalone",
      label: cleanLabel(draft.label),
      folder: "",
      line: [],
      actingPos: "",
      isICM: false,
      // PioSOLVER has no Omaha: the engine tree is the whole description.
      text: "",
      alivePositions: [],
      engineTree,
    },
  };
}

/** A preset id as the API mints and accepts one (RangePresets.IdRe). */
const presetId = (v: unknown): string | undefined =>
  typeof v === "string" && /^[a-z0-9]{8,32}$/.test(v) ? v : undefined;

/**
 * A draft holding only presets that can be sent: `known` is the ids in the
 * catalogue, or null when presets are not offered at all (no worker that
 * resolves them, an API from before them, a catalogue that did not load). A
 * seat whose preset is gone goes back to its typed range, which the draft
 * kept. The same draft comes back when there is nothing to drop.
 */
export function withKnownPresets(draft: PloDraft, known: ReadonlySet<string> | null): PloDraft {
  const keep = (id: string | undefined) => (id && known?.has(id) ? id : undefined);
  const oop = keep(draft.oopPreset);
  const ip = keep(draft.ipPreset);
  const mid = draft.mid ?? [];
  const midKept = mid.every((m) => keep(m.preset) === m.preset);
  if (oop === draft.oopPreset && ip === draft.ipPreset && midKept) return draft;
  const rest: PloDraft = { ...draft };
  if (!midKept) {
    rest.mid = mid.map((m) => {
      if (keep(m.preset) === m.preset) return m;
      const seat = { ...m };
      delete seat.preset;
      return seat;
    });
  }
  delete rest.oopPreset;
  delete rest.ipPreset;
  return { ...rest, ...(oop ? { oopPreset: oop } : {}), ...(ip ? { ipPreset: ip } : {}) };
}

/** A saved draft read back: anything missing or malformed takes its default,
 *  so a draft from an older build of the form is still a draft. */
export function readPloDraft(raw: unknown): PloDraft {
  const base = defaultPloDraft();
  if (raw === null || typeof raw !== "object") return base;
  const o = raw as Record<string, unknown>;
  const text = (v: unknown, fallback: string) => (typeof v === "string" ? v : fallback);
  const sizes = (v: unknown, fallback: PloSeatSizes): PloSeatSizes => {
    const s = (v ?? {}) as Record<string, unknown>;
    return {
      bet: text(s.bet, fallback.bet),
      raise: text(s.raise, fallback.raise),
      ...(fallback.donk !== undefined ? { donk: text(s.donk, fallback.donk) } : {}),
    };
  };
  const raises = (v: unknown, fallback: number): number =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= PLO_MAX_RAISES ? v : fallback;
  const record = (v: unknown): Record<string, unknown> =>
    (v !== null && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const street = (v: unknown, fallback: PloStreetSizes): PloStreetSizes => {
    const s = record(v);
    return {
      oop: sizes(s.oop, fallback.oop),
      ip: sizes(s.ip, fallback.ip),
      maxRaises: raises(s.maxRaises, fallback.maxRaises),
    };
  };
  const seats = o.seats as StandaloneSeats | undefined;
  const turn = record(o.turn);
  // A draft from before the flop has none, and takes the defaults.
  const flopTree = record(o.flopTree);
  return {
    label: text(o.label, base.label),
    seats: seats && typeof seats === "object" && seatsValid(seats) ? { oop: seats.oop, ip: seats.ip } : base.seats,
    // A draft from before the turn has no street, and was a river.
    street: asPloStreet(typeof o.street === "string" ? o.street : null) ?? base.street,
    board: text(o.board, base.board),
    pot: text(o.pot, base.pot),
    stack: text(o.stack, base.stack),
    oopRange: text(o.oopRange, base.oopRange),
    ipRange: text(o.ipRange, base.ipRange),
    ...(presetId(o.oopPreset) ? { oopPreset: presetId(o.oopPreset) } : {}),
    ...(presetId(o.ipPreset) ? { ipPreset: presetId(o.ipPreset) } : {}),
    oop: sizes(o.oop, base.oop),
    ip: sizes(o.ip, base.ip),
    maxRaises: raises(o.maxRaises, base.maxRaises),
    turn: {
      oop: sizes(turn.oop, base.turn.oop),
      ip: sizes(turn.ip, base.turn.ip),
      maxRaises: raises(turn.maxRaises, base.turn.maxRaises),
    },
    flopTree: {
      flop: street(flopTree.flop, base.flopTree.flop),
      turn: street(flopTree.turn, base.flopTree.turn),
      river: street(flopTree.river, base.flopTree.river),
    },
  };
}
