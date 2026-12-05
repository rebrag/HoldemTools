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
//   - The tree starts on the river or on the turn. A river is five board cards
//     and sizing for that street alone; a turn is four, with sizing for the
//     turn and for the river that follows every card it can be.
//   - A range is text in the engine's PLO syntax (a subset of GTO Wizard's
//     filter syntax), not a 13x13 grid: there are 270,725 four-card hands.
//
// What the result is differs too. A hold'em job becomes a board in the
// Solution Library; a PLO job is read on /plo, one decision at a time.
import {
  DEFAULT_SEATS,
  STANDALONE_CHIP_SCALE,
  cleanLabel,
  seatsValid,
  type StandaloneSeats,
} from "./standaloneSolve";
import type { UploadGameTreeBody } from "./uploadGameTree";

/** The streets this form can start a tree on, in the order they are played. */
export type PloStreet = "turn" | "river";
export const PLO_STREETS: readonly PloStreet[] = ["turn", "river"];

/** The street a capabilities id names, for the ones this form builds. */
export const asPloStreet = (id: string | null | undefined): PloStreet | null =>
  id === "turn" || id === "river" ? id : null;

/** How many board cards are out when a tree starts on a street. */
export const ploBoardCount = (street: PloStreet): number => (street === "turn" ? 4 : 5);

export interface PloSeatSizes {
  /** Bet sizes, percent of the pot, space or comma separated. */
  bet: string;
  /** Raise sizes, the same way. Empty: this seat never raises. */
  raise: string;
}

/** One street's sizing, as typed. */
export interface PloStreetSizes {
  oop: PloSeatSizes;
  ip: PloSeatSizes;
  /** How many times a bet may be raised on the street. 0: a bet can only be
   *  called or folded. Not the engine's `max_raises` - see engineMaxRaises. */
  maxRaises: number;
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
  /** The river's sizing. These three keys are a draft's oldest, from when a
   *  river was the only tree; they keep their names so a saved draft reads. */
  oop: PloSeatSizes;
  ip: PloSeatSizes;
  maxRaises: number;
  /** The turn's sizing. Read only when the tree starts there, and kept when
   *  it does not, so switching street and back loses nothing. */
  turn: PloStreetSizes;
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
});

/** The cards a board string names, in order, repeats and all. */
export const ploBoardCards = (board: string): string[] =>
  (board.match(/[2-9TJQKA][hdcs]/gi) ?? []).map((c) => c[0].toUpperCase() + c[1].toLowerCase());

/** A street's sizing in a draft, whichever keys hold it. */
export const ploStreetSizes = (draft: PloDraft, street: PloStreet): PloStreetSizes =>
  street === "turn" ? draft.turn : { oop: draft.oop, ip: draft.ip, maxRaises: draft.maxRaises };

/** A draft with one street's sizing replaced. */
export const withPloStreetSizes = (draft: PloDraft, street: PloStreet, sizes: PloStreetSizes): PloDraft =>
  street === "turn"
    ? { ...draft, turn: sizes }
    : { ...draft, oop: sizes.oop, ip: sizes.ip, maxRaises: sizes.maxRaises };

/** The streets a tree that starts on `street` plays, in order. */
export const ploStreetsFrom = (street: PloStreet): PloStreet[] =>
  PLO_STREETS.slice(PLO_STREETS.indexOf(street));

/**
 * A draft moved to another starting street. Going back to the turn takes the
 * river card off the board, since the first four cards of a river board are a
 * turn board; going on to the river leaves the board one card short, which the
 * form says. Nothing else moves.
 */
export function withPloStreet(draft: PloDraft, street: PloStreet): PloDraft {
  if (draft.street === street) return draft;
  const cards = ploBoardCards(draft.board);
  const keep = ploBoardCount(street);
  return { ...draft, street, board: cards.length > keep ? cards.slice(0, keep).join(" ") : draft.board };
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
 */
export function ploDraftBlocker(draft: PloDraft): string | null {
  const board = ploBoardCards(draft.board);
  const count = ploBoardCount(draft.street);
  if (board.length !== count || new Set(board).size !== count) {
    return draft.street === "turn"
      ? "Pick the four board cards: the flop and the turn."
      : "Pick the five board cards.";
  }
  for (const [seat, range] of [
    [draft.seats.oop, draft.oopRange],
    [draft.seats.ip, draft.ipRange],
  ] as const) {
    const problem = ploRangeProblem(range);
    if (problem) return `${seat} ${problem}`;
  }
  const pot = chips(draft.pot);
  if (!(Number.isFinite(pot) && pot > 0)) return "The pot has to be more than zero.";
  const stack = chips(draft.stack);
  if (!(Number.isFinite(stack) && stack > 0)) return "The stacks have to be more than zero.";
  const streets = ploStreetsFrom(draft.street).map((s) => ploStreetSizes(draft, s));
  for (const sizes of streets.flatMap((s) => [s.oop, s.ip])) {
    if (ploSizes(sizes.bet) === null || ploSizes(sizes.raise) === null) {
      return "A size is a percent of the pot, from 1 to 100: pot-limit allows no bigger bet.";
    }
  }
  for (const sizes of streets) {
    if (ploSizes(sizes.oop.bet)!.length === 0 || ploSizes(sizes.ip.bet)!.length === 0) {
      return streets.length > 1
        ? "Each player needs at least one bet size on each street."
        : "Each player needs at least one bet size.";
    }
  }
  return null;
}

/** One seat's block on a street, in the engine's keys. */
interface PloSeatSizing {
  bets: number[];
  raises: number[];
}

/** One street's block, in the engine's keys. */
export interface PloStreetSizing {
  oop: PloSeatSizing;
  ip: PloSeatSizing;
  allin_threshold: number;
  max_raises: number;
}

/** htsolver's tree block for a PLO river or turn: the contract the API
 *  whitelists. `bet_sizing` holds the starting street and those after it. */
export interface PloEngineTree {
  schema: 1;
  game: "plo";
  board: string;
  pot: number;
  chip_scale: number;
  players: { seat: string; stack: number; range: string }[];
  bet_sizing: { turn?: PloStreetSizing; river: PloStreetSizing };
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
  if (!seatsValid(draft.seats)) {
    throw new Error(`${draft.seats.oop} does not act before ${draft.seats.ip} after the flop.`);
  }
  const blocker = ploDraftBlocker(draft);
  if (blocker) throw new Error(blocker);

  const stack = chips(draft.stack);
  const seat = (s: PloSeatSizes): PloSeatSizing => ({
    bets: ploSizes(s.bet)!,
    raises: ploSizes(s.raise)!,
  });
  const sizing = (street: PloStreet): PloStreetSizing => {
    const sizes = ploStreetSizes(draft, street);
    return {
      oop: seat(sizes.oop),
      ip: seat(sizes.ip),
      allin_threshold: PLO_ALLIN_THRESHOLD,
      max_raises: engineMaxRaises(sizes.maxRaises),
    };
  };
  const engineTree: PloEngineTree = {
    schema: 1,
    game: "plo",
    board: ploBoardCards(draft.board).join(" "),
    pot: chips(draft.pot),
    chip_scale: STANDALONE_CHIP_SCALE,
    players: [
      { seat: draft.seats.oop, stack, range: draft.oopRange.trim() },
      { seat: draft.seats.ip, stack, range: draft.ipRange.trim() },
    ],
    // In the order the streets are played. A river tree has no turn key at
    // all: the API holds an upload to exactly the streets its board plays.
    bet_sizing:
      draft.street === "turn"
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

/** A saved draft read back: anything missing or malformed takes its default,
 *  so a draft from an older build of the form is still a draft. */
export function readPloDraft(raw: unknown): PloDraft {
  const base = defaultPloDraft();
  if (raw === null || typeof raw !== "object") return base;
  const o = raw as Record<string, unknown>;
  const text = (v: unknown, fallback: string) => (typeof v === "string" ? v : fallback);
  const sizes = (v: unknown, fallback: PloSeatSizes): PloSeatSizes => {
    const s = (v ?? {}) as Record<string, unknown>;
    return { bet: text(s.bet, fallback.bet), raise: text(s.raise, fallback.raise) };
  };
  const raises = (v: unknown, fallback: number): number =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= PLO_MAX_RAISES ? v : fallback;
  const seats = o.seats as StandaloneSeats | undefined;
  const turn = (o.turn !== null && typeof o.turn === "object" ? o.turn : {}) as Record<string, unknown>;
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
    oop: sizes(o.oop, base.oop),
    ip: sizes(o.ip, base.ip),
    maxRaises: raises(o.maxRaises, base.maxRaises),
    turn: {
      oop: sizes(turn.oop, base.turn.oop),
      ip: sizes(turn.ip, base.turn.ip),
      maxRaises: raises(turn.maxRaises, base.turn.maxRaises),
    },
  };
}
