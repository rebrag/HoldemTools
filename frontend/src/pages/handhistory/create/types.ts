// src/pages/handhistory/create/types.ts
// State model for the Advanced Hand History recorder (visual hand entry).
// Value imports here are relative with a ".js" suffix, never "@/" or
// extensionless: the link-preview functions (frontend/api/) run this module
// under plain Node ESM, which resolves neither (an `import type` is erased,
// so it may use anything). e2e/share-preview.spec.ts
// checks the whole import graph.
import type { EvalGame } from "@/lib/handEval";
import { positionLabelsForSeats } from "./positions.js";

// Hole cards for a seat. Length matches the game's hand size (2 for Hold'em,
// 4 for PLO, 5 for PLO5); empty slots are null.
export type HoleCards = (string | null)[];

// Cards dealt to each player, by game.
export function handSize(game: string): number {
  if (game === "PLO") return 4;
  if (game === "PLO5") return 5;
  return 2; // Holdem / Other
}

// Map the recorder's game label to the evaluator's game id (null = can't eval).
// Shared by the recorder and the replayer's equity computation.
export function evalGameId(game: string): EvalGame | null {
  if (game === "Holdem") return "texas-holdem";
  if (game === "PLO") return "omaha4";
  if (game === "PLO5") return "omaha5";
  return null;
}

export interface Seat {
  occupied: boolean;
  name: string; // optional custom label ("David sunglasses kid"); falls back to position
  /** Durable link to a Players row (server Guid, picked in the seat editor).
   *  `name` stays the display snapshot even when set; editing the name text
   *  clears the link, because the text no longer denotes that identity.
   *  Optional and additive: old replay payloads predate it, and free-text-only
   *  seats (signed out / legacy) omit it. Dangling ids after a player is
   *  deleted are normal — filters skip them, avatars fall back to initials. */
  playerId?: string;
  stack: string; // kept as string for input ergonomics; parsed when needed
  holeCards: HoleCards;
  /** Seated but not dealt in: shown at the table, excluded from the hand
   *  (no blinds, no cards, no action). Optional so old replay payloads,
   *  which predate the field, deserialize unchanged. */
  sittingOut?: boolean;
  /** Replay-only: render this seat's hole cards face-down until showdown.
   *  Lives solely in the embedded replay payload — the human-readable hand
   *  text never mentions it. Optional for the same backward-compat reason. */
  hideUntilShowdown?: boolean;
}

// One posted straddle. `amount` is the seat's TOTAL preflop commitment (a
// straddling blind tops up to it rather than re-posting on top of its blind);
// it stays a string for input ergonomics (like blinds/stacks) and is parsed
// when the engine builds.
export interface StraddlePost {
  seat: number; // seat index posting this straddle
  amount: string;
}

// "rock" is the one that is not a position: the 3rd blind is posted by
// whoever won the previous pot (see AdvancedHandState.rockSeat).
export type AutoThirdBlind = "" | "utg" | "btn" | "rock";

// Straddle, double straddle, triple straddle.
export const MAX_STRADDLES = 3;

export interface AdvancedHandState {
  tableSize: number; // 2..9
  game: string; // "Holdem" | "PLO" | ...
  smallBlind: string;
  bigBlind: string;
  ante: string; // per-player ante (0 = none)
  /** Posted straddles in posting order (first entry is the initial straddle,
   *  then the double straddle, then the triple). Any position may straddle.
   *  These are seat-pinned (placed via the seat editor); the setup form's
   *  UTG straddle lives in `utgStraddle` instead. */
  straddles: StraddlePost[];
  /** The setup form's "3rd blind" box: the default size offered when a seat
   *  opts into the 3rd blind (the first straddle) in the seat editor. It never
   *  posts anything by itself. Empty string / unparseable = auto, i.e.
   *  defaultThirdBlind(bigBlind); see thirdBlindSizeOf. Optional so states
   *  that predate the field deserialize unchanged. */
  thirdBlind?: string;
  /** Post the 3rd blind automatically every hand from a fixed position: "utg"
   *  (the first seat after the big blind) or "btn" (the dealer button).
   *  Resolved at read time (see autoThirdBlindSeat), so it follows the button
   *  as it moves; carried hand to hand like the ante. "" / unset = off.
   *  "rock" posts it from `rockSeat` instead: the winner of the last pot. */
  autoThirdBlind?: AutoThirdBlind;
  /** Rock games only: the seat holding the rock this hand. The next hand's
   *  setup gets it from this hand's result (defaultsFromResult); on a first
   *  hand it is unset until a seat is handed the rock. Follows its player
   *  when seats are moved or rotated. Optional so older states read as is. */
  rockSeat?: number | null;
  /** This hand only: the auto 3rd blind is skipped (its seat was unticked in
   *  the seat editor). Never carried to the next hand. */
  autoThirdBlindSkipped?: boolean;
  /** @deprecated The old setup-form straddle: when set (> 0), a straddle was
   *  posted by whoever sits directly after the big blind, resolved at read
   *  time (see straddlesOf) so it followed that position when the button
   *  moved. The form no longer writes it, but old replay payloads and drafts
   *  carry it and must still replay with that straddle posted. */
  utgStraddle?: string;
  /** @deprecated Legacy single-straddle fields. Old saved replay payloads
   *  embed them; straddlesOf() folds them into `straddles` on read. */
  straddleSeat?: number | null;
  straddleAmount?: string;
  numBoards: 1 | 2; // 2 = run it twice
  comment: string;
  buttonSeat: number; // seat index holding the dealer button
  heroSeat: number; // "Dealt to" — the recorder's own seat
  seats: Seat[];
  board: (string | null)[]; // length 5 (flop, flop, flop, turn, river); nulls allowed
  board2: (string | null)[]; // second board, used when numBoards === 2
}

export function emptySeat(cards = 2): Seat {
  return {
    occupied: true,
    name: "",
    stack: "",
    holeCards: Array.from({ length: cards }, () => null),
  };
}

// A seat with no player in it (excluded from the hand). Distinct from emptySeat,
// which is an occupied-but-blank seat awaiting details.
export function blankSeat(cards = 2): Seat {
  return { ...emptySeat(cards), occupied: false };
}

// The next occupied seat clockwise from `from` (exclusive), or `from` itself
// when no other seat is occupied. Used to keep the button/hero on a live seat.
export function nextOccupiedSeat(seats: Seat[], from: number): number {
  const n = seats.length;
  for (let step = 1; step <= n; step++) {
    const i = (from + step) % n;
    if (seats[i]?.occupied) return i;
  }
  return from;
}

// A seat that is dealt into the hand: occupied and not sitting out. The engine,
// position labels, and button/hero assignment all key off this.
export function isActiveSeat(s: Seat | undefined): boolean {
  return !!s && s.occupied && !s.sittingOut;
}

// nextOccupiedSeat, but skipping sitting-out seats too. Used to keep the
// button/hero on a seat that is actually in the hand.
export function nextActiveSeat(seats: Seat[], from: number): number {
  const n = seats.length;
  for (let step = 1; step <= n; step++) {
    const i = (from + step) % n;
    if (isActiveSeat(seats[i])) return i;
  }
  return from;
}

// The seat-pinned straddles (placed via the seat editor) in posting order.
// Old replay payloads predate the `straddles` array and carry the legacy
// single-straddle fields instead, so every reader goes through this (or the
// resolved straddlesOf below) instead of touching `state.straddles` raw.
// State mutations (seat edits, moves, quick setup) operate on THIS list; the
// setup form's UTG straddle is derived and must never be materialized here,
// or it would stop following the button.
export function explicitStraddlesOf(state: AdvancedHandState): StraddlePost[] {
  if (state.straddles?.length) return state.straddles.slice(0, MAX_STRADDLES);
  if (state.straddleSeat != null) {
    return [{ seat: state.straddleSeat, amount: state.straddleAmount ?? "" }];
  }
  return [];
}

// The setup form's straddle amount as a number, or null when off/unparseable.
export function utgStraddleAmountOf(state: AdvancedHandState): number | null {
  const n = parseFloat(state.utgStraddle ?? "");
  return Number.isFinite(n) && n > 0 ? n : null;
}

// The seat the setup form's UTG straddle lands on: the first active seat
// after the big blind. Recomputed at read time, so the straddle stays on the
// player after the BB no matter how the button or seats move. Null when the
// table has no big blind (fewer than two active seats). Heads-up the seat
// after the BB is the button — the standard button straddle.
export function utgStraddleSeat(state: AdvancedHandState): number | null {
  const labels = positionLabelsForSeats(
    state.seats.map((s) => isActiveSeat(s)),
    state.buttonSeat
  );
  const bbSeat = labels.indexOf("BB");
  if (bbSeat < 0) return null;
  return nextActiveSeat(state.seats, bbSeat);
}

// The seat the auto 3rd blind posts from this hand (whether or not it was
// skipped), or null when auto is off or the position doesn't exist. UTG is
// the first active seat after the BB (heads-up that is the button).
export function autoThirdBlindSeat(state: AdvancedHandState): number | null {
  if (state.autoThirdBlind === "utg") return utgStraddleSeat(state);
  if (state.autoThirdBlind === "btn") {
    if (state.seats.filter((s) => isActiveSeat(s)).length < 2) return null;
    return isActiveSeat(state.seats[state.buttonSeat]) ? state.buttonSeat : null;
  }
  if (state.autoThirdBlind === "rock") {
    const seat = state.rockSeat;
    // Nobody holds it yet (a first hand), or its holder is not dealt in.
    return seat != null && isActiveSeat(state.seats[seat]) ? seat : null;
  }
  return null;
}

// The seat posting the rock THIS hand: the auto 3rd blind's seat in a rock
// game, unless it was skipped for the hand. Null in every other game.
export function rockSeatOf(state: AdvancedHandState): number | null {
  if (state.autoThirdBlind !== "rock" || state.autoThirdBlindSkipped) return null;
  if (utgStraddleAmountOf(state) != null) return null;
  return autoThirdBlindSeat(state);
}

// The straddle derived from the setup form rather than pinned to a seat: a
// legacy UTG straddle (old payloads) or, failing that, this hand's auto 3rd
// blind. Null when neither posts.
export function derivedStraddleOf(state: AdvancedHandState): StraddlePost | null {
  if (utgStraddleAmountOf(state) != null) {
    const seat = utgStraddleSeat(state);
    return seat == null ? null : { seat, amount: state.utgStraddle! };
  }
  if (state.autoThirdBlindSkipped) return null;
  const seat = autoThirdBlindSeat(state);
  return seat == null ? null : { seat, amount: thirdBlindSizeOf(state) };
}

// The state's straddles in posting order, fully resolved: the derived one
// (legacy UTG straddle or auto 3rd blind) posts first, then the seat-pinned
// chain. A pinned straddle on the same seat is superseded rather than doubled
// up. This is the list the engine, the table preview, and the seat editor read.
export function straddlesOf(state: AdvancedHandState): StraddlePost[] {
  const explicit = explicitStraddlesOf(state);
  const derived = derivedStraddleOf(state);
  if (derived == null) return explicit;
  return [derived, ...explicit.filter((s) => s.seat !== derived.seat)].slice(
    0,
    MAX_STRADDLES
  );
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// The automatic 3rd-blind size for a big blind: the customary 5 at a BB of 2
// (1/2/5) and 10 at a BB of 3 (1/3/10), otherwise double the big blind.
export function defaultThirdBlind(bigBlind: string): string {
  const bb = parseFloat(bigBlind);
  if (!Number.isFinite(bb) || bb <= 0) return "2";
  if (bb === 2) return "5";
  if (bb === 3) return "10";
  return String(round2(bb * 2));
}

// The 3rd-blind size a seat is offered: the setup form's override when it
// holds a positive number, otherwise the automatic size for the big blind.
export function thirdBlindSizeOf(state: AdvancedHandState): string {
  const n = parseFloat(state.thirdBlind ?? "");
  return Number.isFinite(n) && n > 0 ? String(n) : defaultThirdBlind(state.bigBlind);
}

// Default size for the straddle at `order` (0-based) given the straddles posted
// before it: `firstSize` (the 3rd blind) for the first, then double the
// previous straddle. Unparseable prior amounts fall back to doubling the
// default for that slot.
export function defaultStraddleAmount(
  prior: StraddlePost[],
  order: number,
  firstSize: string
): string {
  const f = parseFloat(firstSize);
  let level = Number.isFinite(f) && f > 0 ? f : 2;
  for (let k = 0; k < order; k++) {
    const a = parseFloat(prior[k]?.amount ?? "");
    level = (Number.isFinite(a) && a > 0 ? a : level) * 2;
  }
  return String(round2(level));
}

/** The fields a straddle edit writes. */
export type StraddleEdit = Pick<
  AdvancedHandState,
  "straddles" | "utgStraddle" | "thirdBlind" | "autoThirdBlindSkipped" | "rockSeat"
>;

// Make `index` straddle for `amount`, or stop it straddling. The one place
// that knows how, shared by the seat editor's tick box and the quick chip on
// the seat, so the two cannot disagree.
//
// Straddles keep their posting order: an existing straddle updates its amount
// in place; a new one joins the end of the chain (as the double or triple
// straddle); removing one lets the later ones move up. A derived straddle (a
// legacy UTG straddle, or the auto 3rd blind) follows its position as the
// button moves, so an edit to that seat goes to the setup fields instead of
// pinning a straddle to the seat - pinning it would stop it moving with the
// button.
//
// A rock game: while nobody holds the rock (a first hand, or it was just taken
// off its holder) the first seat told to straddle is handed it. Once it is
// held, every other seat straddles past it like any other 3rd blind - the rock
// posts first and their straddles join the chain behind it. Taking the rock
// off its holder puts it back in nobody's hands, which is also how it moves:
// take it off one seat, hand it to another.
export function setSeatStraddle(
  state: AdvancedHandState,
  index: number,
  on: boolean,
  amount: string
): StraddleEdit {
  const utgSeat = utgStraddleAmountOf(state) != null ? utgStraddleSeat(state) : null;
  const autoSeat = utgSeat == null ? autoThirdBlindSeat(state) : null;
  const derivedSeat = utgSeat ?? autoSeat;
  const prior = explicitStraddlesOf(state).filter((s) => s.seat !== derivedSeat);
  const out: StraddleEdit = {
    straddles: prior,
    utgStraddle: state.utgStraddle,
    thirdBlind: state.thirdBlind,
    autoThirdBlindSkipped: state.autoThirdBlindSkipped,
    rockSeat: state.rockSeat,
  };
  if (utgSeat === index) {
    out.utgStraddle = on ? amount : "";
  } else if (autoSeat === index) {
    if (!on && state.autoThirdBlind === "rock") {
      // The rock is not a position, so there is nothing to skip: it leaves
      // its holder and waits for the next seat it is handed to.
      out.rockSeat = null;
      out.autoThirdBlindSkipped = false;
    } else {
      // Off skips the auto 3rd blind for this hand only; a new amount becomes
      // the game's 3rd-blind size (the setup box).
      out.autoThirdBlindSkipped = !on;
      if (on && amount !== thirdBlindSizeOf(state)) out.thirdBlind = amount;
    }
  } else if (
    on &&
    utgSeat == null &&
    autoSeat == null &&
    state.autoThirdBlind === "rock" &&
    // A seat already straddling is having its amount edited, not being
    // handed the rock.
    !prior.some((s) => s.seat === index)
  ) {
    return { ...out, ...giveRock(state, index), thirdBlind: rockSizeEdit(state, amount) };
  } else {
    out.straddles = on
      ? prior.some((s) => s.seat === index)
        ? prior.map((s) => (s.seat === index ? { ...s, amount } : s))
        : [...prior, { seat: index, amount }]
      : prior.filter((s) => s.seat !== index);
  }
  return out;
}

const rockSizeEdit = (state: AdvancedHandState, amount: string) =>
  amount !== thirdBlindSizeOf(state) ? amount : state.thirdBlind;

// Hand the rock to a seat: it posts the auto 3rd blind this hand, whoever
// held it before. A straddle pinned to that seat is dropped, not doubled up.
export function giveRock(
  state: AdvancedHandState,
  index: number
): Pick<AdvancedHandState, "rockSeat" | "autoThirdBlindSkipped" | "straddles"> {
  return {
    rockSeat: index,
    autoThirdBlindSkipped: false,
    straddles: explicitStraddlesOf(state).filter((s) => s.seat !== index),
  };
}

/** What the quick chip on a seat shows and does (see seatStraddleChip). */
export interface SeatStraddleChip {
  /** "S" / "2S" / "3S" for a straddle in the chain, "R" for the rock. */
  label: string;
  /** The seat is posting right now. */
  active: boolean;
  /** Accessible name and tooltip: what a tap will do. */
  title: string;
  /** Three straddles are posted and this seat is not one of them. */
  disabled: boolean;
}

const CHIP_LABELS = ["S", "2S", "3S"];

// The straddle chip for one seat during setup, or null for a seat that is not
// dealt in. The chip adds the seat to the straddle chain or takes it out. In
// a rock game with the rock in nobody's hands a seat offers to take it; once
// it is held, the other seats straddle past it.
export function seatStraddleChip(
  state: AdvancedHandState,
  index: number,
  seatLabel: string
): SeatStraddleChip | null {
  if (!isActiveSeat(state.seats[index])) return null;
  const straddles = straddlesOf(state);
  const k = straddles.findIndex((s) => s.seat === index);
  const rock = state.autoThirdBlind === "rock" && utgStraddleAmountOf(state) == null;
  if (rock && autoThirdBlindSeat(state) == null && k < 0) {
    return { label: "R", active: false, title: `Give ${seatLabel} the rock`, disabled: false };
  }
  if (k >= 0) {
    const isRock = k === 0 && rockSeatOf(state) === index;
    return {
      label: isRock ? "R" : CHIP_LABELS[k] ?? "S",
      active: true,
      title: isRock ? `Take the rock off ${seatLabel}` : `Remove ${seatLabel}'s straddle`,
      disabled: false,
    };
  }
  const full = straddles.length >= MAX_STRADDLES;
  const isRockHolder = rock && autoThirdBlindSeat(state) === index;
  return {
    label: isRockHolder ? "R" : CHIP_LABELS[straddles.length] ?? "S",
    active: false,
    title: full
      ? "Three straddles are already posted"
      : isRockHolder
        ? `${seatLabel} posts the rock`
        : `Straddle from ${seatLabel}`,
    disabled: full,
  };
}

// A tap on a seat's straddle chip: the state edit it makes, or null when it
// can do nothing (the chain is full).
export function toggleSeatStraddle(
  state: AdvancedHandState,
  index: number
): Partial<AdvancedHandState> | null {
  if (!isActiveSeat(state.seats[index])) return null;
  const straddles = straddlesOf(state);
  const k = straddles.findIndex((s) => s.seat === index);
  const rock = state.autoThirdBlind === "rock" && utgStraddleAmountOf(state) == null;
  if (rock && autoThirdBlindSeat(state) == null && k < 0) return giveRock(state, index);
  if (k < 0 && straddles.length >= MAX_STRADDLES) return null;
  const amount =
    k >= 0
      ? straddles[k].amount
      : defaultStraddleAmount(straddles, straddles.length, thirdBlindSizeOf(state));
  return setSeatStraddle(state, index, k < 0, amount);
}

// Grow/shrink a seat's hole cards to a new hand size, keeping assigned cards.
export function resizeHoleCards(hole: HoleCards, cards: number): HoleCards {
  const assigned = hole.filter((c): c is string => !!c);
  return Array.from({ length: cards }, (_, i) => assigned[i] ?? null);
}

// Optional overrides let callers seed the setup (e.g. from a bankroll session's
// game/blinds). The game determines each seat's hole-card count.
export type InitialStateOverrides = Partial<
  Pick<AdvancedHandState, "game" | "smallBlind" | "bigBlind" | "ante" | "thirdBlind" | "autoThirdBlind">
>;

// Table size a fresh form starts with, and what "clear all" resets to. The
// size dropdown still offers up to 9.
export const DEFAULT_TABLE_SIZE = 8;

export function createInitialState(
  tableSize = DEFAULT_TABLE_SIZE,
  overrides?: InitialStateOverrides
): AdvancedHandState {
  const game = overrides?.game ?? "Holdem";
  const cards = handSize(game);
  return {
    tableSize,
    game,
    smallBlind: overrides?.smallBlind ?? "0.5",
    bigBlind: overrides?.bigBlind ?? "1",
    ante: overrides?.ante ?? "0",
    straddles: [],
    thirdBlind: overrides?.thirdBlind ?? "",
    autoThirdBlind: overrides?.autoThirdBlind ?? "",
    numBoards: 1,
    comment: "",
    buttonSeat: 0,
    heroSeat: 0,
    seats: Array.from({ length: tableSize }, () => emptySeat(cards)),
    board: [null, null, null, null, null],
    board2: [null, null, null, null, null],
  };
}

// Resize the seat array, preserving existing seats where possible.
export function resizeSeats(seats: Seat[], size: number): Seat[] {
  return Array.from({ length: size }, (_, i) => seats[i] ?? emptySeat());
}

// All card codes currently assigned (hole cards + board(s)), optionally excluding some.
export function usedCards(
  state: AdvancedHandState,
  exclude?: (string | null)[]
): Set<string> {
  const used = new Set<string>();
  for (const s of state.seats) {
    for (const c of s.holeCards) if (c) used.add(c);
  }
  for (const c of state.board) if (c) used.add(c);
  if (state.numBoards === 2) {
    for (const c of state.board2) if (c) used.add(c);
  }
  if (exclude) for (const c of exclude) if (c) used.delete(c);
  return used;
}
