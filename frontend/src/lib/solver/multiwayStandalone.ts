// src/lib/solver/multiwayStandalone.ts
//
// A flop of three or more players built by hand on /solver, for both games:
// the seats (which positions, how many), the draft each game opens on, and for
// hold'em the upload. Pure and free of the API client, like the files it
// builds on, so the specs load it alone.
//
// It adds no second kind of tree. A hold'em draft here IS the draft a recorded
// hand's multiway offer edits (multiwayHandSolve.ts), and a Pot-Limit Omaha
// one IS a PloDraft with seats between OOP and IP (ploStandalone.ts): the same
// form draws them, the same blocker checks them and the same engine tree comes
// out. What /solver adds is what a hand supplied for itself - who is sitting
// where, with what behind and holding what - and a name.
//
//   - Nobody picks a position. The page names the seats as MonkerSolver does
//     (playerNames.ts: Player 1 acts first, Player 0 is the button) and asks
//     only how many there are. Each seat is still labelled with a position in
//     the upload, because the API holds a tree's seats to them: a count has
//     one set of labels (solverPositions), taken from the solver's own
//     positions (POSTFLOP_ORDER, the API's multiway order with the recorder's
//     two extra names left out).
//   - Each seat starts on a range for how a player in it usually gets to a
//     three-way flop: the first seat in after the blinds opened, the big blind
//     defended and everybody else called. They are starting points, and every
//     one is editable.
//   - The tree starts as small as a hand's does, for the same reason: seats
//     multiply a tree, and the solve is a number of deals under a time budget.
//     So the pot and the sizes a count opens on are that count's own, and a
//     draft nobody has edited follows the count when it changes.
import type { TreeSeatView, TreeStreet } from "@/components/treeBuildingView";
import { emptyStreetView } from "@/components/treeBuildingView";
import { getDefaultRange, type PreflopRole } from "./defaultRanges";
import {
  MULTIWAY_RAISE_CHOICES,
  defaultMultiwaySizes,
  multiwayDefaultRaisesAfterBet,
  multiwayEngineTree,
  type MultiwayDraft,
  type MultiwaySeatDraft,
  type MultiwayUpload,
} from "./multiwayHandSolve";
import { PLO_MULTIWAY_MAX_SEATS, multiwaySeatsValid, seatsForCount } from "./multiwaySeats";
import { ploMultiwayFlopSizes, ploProxyRange } from "./ploHandSolve";
import {
  defaultPloDraft,
  ploSeatsOf,
  readPloDraft,
  type PloDraft,
  type PloMidSeat,
  type PloSeatOfDraft,
} from "./ploStandalone";
import { cleanLabel, type StandaloneSeats } from "./standaloneSolve";
import { POSTFLOP_ORDER, serializeRange } from "./treeConfig";

/** The positions a seat's label is taken from on /solver, in the order they
 *  act after the flop. */
export const SOLVER_SEATS: readonly string[] = POSTFLOP_ORDER;

/** The fewest seats a tree of this kind has. */
export const MULTIWAY_MIN_SEATS = 3;

/** The street a tree of three or more players starts on, in both games. The
 *  API says so per seat count (`startsOn`); this is what the page falls back
 *  to if it ever does not. */
export const MULTIWAY_START = "flop";

/** The seats the page opens on: the button's open, called in both blinds. */
const DEFAULT_POSITIONS: readonly string[] = ["SB", "BB", "BTN"];
/** The labels the seats of a tree of `count` players carry in the upload,
 *  first to act first: the blinds and the button, then the seats before the
 *  button, latest first. Three are SB, BB, BTN; four add the cutoff. */
export const solverPositions = (count: number): string[] => seatsForCount(DEFAULT_POSITIONS, count, SOLVER_SEATS);

/** A 3bb open and a call from every other seat: 9bb in the middle for three
 *  players, 12bb for four, and 97bb behind each. They are the spots the solve
 *  was measured on: three-handed, a smaller pot makes the same sizes a tree
 *  half again as big, and the time budget buys a rougher answer. */
export const defaultMultiwayPot = (count: number): string => String(3 * Math.max(count, MULTIWAY_MIN_SEATS));
const DEFAULT_STACK = "97";

/** Plain data compared by value, whatever order its keys were written in (a
 *  draft read back from storage is rebuilt key by key). */
function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b as object).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  return (
    ka.length === kb.length &&
    ka.every((k) => sameData((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
}

/**
 * How the player in seat `index` usually came to be in a multiway pot: the
 * big blind defended, the small blind called, the first of the other seats
 * opened and the rest called it.
 */
export function multiwaySeatRole(positions: readonly string[], index: number): PreflopRole {
  const position = positions[index];
  if (position === "BB") return "bbDefend";
  if (position === "SB") return "flatCall";
  return positions.find((p) => p !== "SB" && p !== "BB") === position ? "open" : "flatCall";
}

/* ───────────────────────────── hold'em ───────────────────────────── */

/** A hold'em draft on /solver: the tree, and the name its author gives it. */
export interface MultiwayStandaloneDraft {
  label: string;
  tree: MultiwayDraft;
}

const holdemRange = (positions: readonly string[], index: number): Record<string, number> =>
  getDefaultRange(positions[index], multiwaySeatRole(positions, index));

const sameRange = (a: Record<string, number>, b: Record<string, number>): boolean =>
  serializeRange(a) === serializeRange(b);

export function defaultMultiwayTree(count: number = MULTIWAY_MIN_SEATS): MultiwayDraft {
  const positions = seatsForCount(DEFAULT_POSITIONS, count, SOLVER_SEATS);
  return {
    seats: positions.map((position, i) => ({ position, stack: DEFAULT_STACK, range: holdemRange(positions, i) })),
    board: "",
    pot: defaultMultiwayPot(positions.length),
    ...defaultMultiwaySizes(positions.length),
    allinThresholdPct: "67",
    addAllinCapPct: "250",
    raisesAfterBet: multiwayDefaultRaisesAfterBet(positions.length),
  };
}

export const defaultMultiwayStandaloneDraft = (count?: number): MultiwayStandaloneDraft => ({
  label: "",
  tree: defaultMultiwayTree(count),
});

/**
 * A tree's seats moved to `after`, which names where each seat that stays now
 * sits (`from[i]` is the old index of the seat at new index i, or -1 for a
 * seat that was not there). A seat keeps its stack. Its range follows it too,
 * unless it is still the untouched starting range for where the seat was:
 * then it becomes the starting range for where it is, because a range nobody
 * edited is a default, and a range somebody did is theirs.
 */
function reseated(tree: MultiwayDraft, after: readonly string[], from: readonly number[]): MultiwayDraft {
  const before = tree.seats.map((s) => s.position);
  const seats = after.map((position, i): MultiwaySeatDraft => {
    const old = from[i] >= 0 ? tree.seats[from[i]] : null;
    if (!old) {
      // A seat added: as deep as the last one, on its own starting range.
      return {
        position,
        stack: tree.seats[tree.seats.length - 1]?.stack ?? DEFAULT_STACK,
        range: holdemRange(after, i),
      };
    }
    const untouched = sameRange(old.range, holdemRange(before, from[i]));
    return { position, stack: old.stack, range: untouched ? holdemRange(after, i) : old.range };
  });
  return { ...tree, seats };
}

/**
 * A tree grown or cut to `count` seats. The same tree when it has that many.
 * The pot and the sizes are treated as the seats' ranges are: while they are
 * still what the old count opens on they become what the new count opens on
 * (four players start on a smaller tree than three, defaultMultiwaySizes),
 * and once somebody has edited them they are theirs and stay.
 */
export function withMultiwaySeatCount(tree: MultiwayDraft, count: number): MultiwayDraft {
  const was = tree.seats.length;
  if (was === count) return tree;
  const before = tree.seats.map((s) => s.position);
  const after = seatsForCount(before, count, SOLVER_SEATS);
  const next = reseated(
    tree,
    after,
    after.map((p) => before.indexOf(p)),
  );
  const now = next.seats.length;
  const opened = defaultMultiwaySizes(was);
  const sizesUntouched =
    tree.raisesAfterBet === multiwayDefaultRaisesAfterBet(was) &&
    sameData(tree.first, opened.first) &&
    sameData(tree.others, opened.others);
  return {
    ...next,
    ...(sizesUntouched ? { ...defaultMultiwaySizes(now), raisesAfterBet: multiwayDefaultRaisesAfterBet(now) } : {}),
    pot: tree.pot === defaultMultiwayPot(was) ? defaultMultiwayPot(now) : tree.pot,
  };
}

/**
 * The upload for a tree typed in on /solver: the engine tree a recorded
 * hand's draft becomes, said to be a standalone solve and carrying its name.
 * Throws a readable Error when the draft is not a spot (multiwayDraftBlocker
 * says the same thing first). `folder`, `line`, `actingPos` and
 * `alivePositions` are empty because the API derives them from the tree, and
 * there is no Pio text because PioSOLVER builds heads-up trees only.
 *
 * The board is /solver's: three to five cards, and the tree starts where they
 * stop. Only a flop has been queued for real - no layer past the page takes a
 * tree of three on a turn or a river yet (MULTIWAY_START), and the page asks
 * the running system before it gets here.
 */
export function buildMultiwayStandaloneUpload(tree: MultiwayDraft, label: string): MultiwayUpload {
  const engineTree = multiwayEngineTree(tree, 5);
  return {
    engineTree,
    body: {
      kind: "standalone",
      label: cleanLabel(label),
      folder: "",
      line: [],
      actingPos: "",
      isICM: false,
      text: "",
      alivePositions: [],
      engineTree,
    },
  };
}

const record = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const text = (v: unknown, fallback: string): string => (typeof v === "string" ? v : fallback);

/** A saved hold'em draft read back. Anything missing takes its default, and a
 *  draft whose seats cannot be read at all is a fresh one. */
export function readMultiwayStandaloneDraft(raw: unknown): MultiwayStandaloneDraft {
  const base = defaultMultiwayStandaloneDraft();
  const o = record(raw);
  const t = record(o?.tree);
  if (!o || !t || !Array.isArray(t.seats)) return base;

  const seats: MultiwaySeatDraft[] = [];
  for (const s of t.seats) {
    const seat = record(s);
    const range = record(seat?.range);
    if (!seat || typeof seat.position !== "string" || !SOLVER_SEATS.includes(seat.position) || !range) return base;
    const weights: Record<string, number> = {};
    for (const [hand, w] of Object.entries(range)) {
      if (typeof w === "number" && Number.isFinite(w)) weights[hand] = w;
    }
    seats.push({ position: seat.position, stack: text(seat.stack, DEFAULT_STACK), range: weights });
  }
  if (!multiwaySeatsValid(seats.map((s) => s.position))) return base;
  // A draft saved while a seat's position could be picked: its seats keep
  // their order, ranges and stacks, under the labels their count has now.
  const labels = solverPositions(seats.length);
  seats.forEach((s, i) => {
    s.position = labels[i] ?? s.position;
  });

  const sizes = (v: unknown, fallback: TreeSeatView): TreeSeatView => {
    const saved = record(v);
    const street = (s: TreeStreet) => {
      const own = record(saved?.[s]);
      return {
        ...emptyStreetView(),
        bet: text(own?.bet, fallback[s].bet),
        raise: text(own?.raise, fallback[s].raise),
        donk: text(own?.donk, fallback[s].donk),
        addAllin: typeof own?.addAllin === "boolean" ? own.addAllin : fallback[s].addAllin,
      };
    };
    return { flop: street("flop"), turn: street("turn"), river: street("river") };
  };
  // What is missing takes the default of a tree of as many seats.
  const opened = defaultMultiwayTree(seats.length);
  const raises = text(t.raisesAfterBet, opened.raisesAfterBet);
  return {
    label: text(o.label, ""),
    tree: {
      seats,
      board: text(t.board, ""),
      pot: text(t.pot, opened.pot),
      first: sizes(t.first, opened.first),
      others: sizes(t.others, opened.others),
      allinThresholdPct: text(t.allinThresholdPct, opened.allinThresholdPct),
      addAllinCapPct: text(t.addAllinCapPct, opened.addAllinCapPct),
      raisesAfterBet: MULTIWAY_RAISE_CHOICES.includes(raises) ? raises : opened.raisesAfterBet,
    },
  };
}

/* ─────────────────────────── Pot-Limit Omaha ─────────────────────────── */

interface PloSeat {
  seat: string;
  range: string;
  preset?: string;
  stack: string;
}

/** A PLO draft holding these seats, first to act first (three or more). */
function withPloSeats(draft: PloDraft, seats: readonly PloSeat[]): PloDraft {
  const first = seats[0];
  const last = seats[seats.length - 1];
  const out: PloDraft = {
    ...draft,
    // The solver's own position names, as on the heads-up form.
    seats: { oop: first.seat, ip: last.seat } as StandaloneSeats,
    oopRange: first.range,
    ipRange: last.range,
    mid: seats.slice(1, -1).map((s): PloMidSeat => ({
      seat: s.seat,
      range: s.range,
      ...(s.preset ? { preset: s.preset } : {}),
    })),
    stacks: seats.map((s) => s.stack),
  };
  delete out.oopPreset;
  delete out.ipPreset;
  if (first.preset) out.oopPreset = first.preset;
  if (last.preset) out.ipPreset = last.preset;
  return out;
}

const ploSeat = (s: PloSeatOfDraft): PloSeat => ({
  seat: s.seat,
  range: s.range,
  stack: s.stack,
  ...(s.preset ? { preset: s.preset } : {}),
});

/**
 * The Pot-Limit Omaha flop of three or more players the page opens on: the
 * same seats, pot and stacks as hold'em's, the small tree a recorded hand's
 * solve was measured on (ploMultiwayFlopSizes), and for each seat the
 * stand-in range for how it got there. Those are rough - a wide raising range
 * and a wide calling one, not a preflop solver's - and are there so the first
 * thing on screen is a tree that solves; a preset or a typed range replaces
 * them.
 */
export function defaultPloMultiwayDraft(count: number = MULTIWAY_MIN_SEATS): PloDraft {
  const positions = seatsForCount(DEFAULT_POSITIONS, count, SOLVER_SEATS);
  return withPloSeats(
    {
      ...defaultPloDraft(),
      street: "flop",
      pot: defaultMultiwayPot(positions.length),
      flopTree: ploMultiwayFlopSizes(positions.length),
    },
    positions.map((seat, i) => ({
      seat,
      range: ploProxyRange(multiwaySeatRole(positions, i)),
      stack: DEFAULT_STACK,
    })),
  );
}

/** A PLO draft grown or cut to `count` seats. The same draft when it has that
 *  many. A seat added is as deep as the last and starts on its stand-in. What
 *  nobody has edited follows the count, as in hold'em's tree
 *  (withMultiwaySeatCount): the pot, the sizes, and a seat's stand-in range,
 *  which becomes the stand-in for how the seat gets to the flop at the new
 *  count (the button opens three-handed and calls behind a cutoff). A typed
 *  range or a preset is somebody's, and stays. */
export function withPloMultiwaySeatCount(draft: PloDraft, count: number): PloDraft {
  const seats = ploSeatsOf(draft).map(ploSeat);
  const was = seats.length;
  if (was === count) return draft;
  const before = seats.map((s) => s.seat);
  const after = seatsForCount(before, count, SOLVER_SEATS);
  const now = after.length;
  return withPloSeats(
    {
      ...draft,
      pot: draft.pot === defaultMultiwayPot(was) ? defaultMultiwayPot(now) : draft.pot,
      flopTree: sameData(draft.flopTree, ploMultiwayFlopSizes(was)) ? ploMultiwayFlopSizes(now) : draft.flopTree,
    },
    after.map((seat, i) => {
      const from = before.indexOf(seat);
      const standIn = ploProxyRange(multiwaySeatRole(after, i));
      if (from < 0) return { seat, range: standIn, stack: seats[seats.length - 1]?.stack ?? DEFAULT_STACK };
      const old = seats[from];
      const untouched = !old.preset && old.range === ploProxyRange(multiwaySeatRole(before, from));
      return untouched ? { ...old, range: standIn } : old;
    }),
  );
}

/**
 * `next` with the presets `kept` names put back, seat for seat. The form is
 * shown no preset while presets are off, so what comes back from it has none;
 * the draft keeps the ones it named for the day they are back.
 */
export function withPloPresetsOf(next: PloDraft, kept: PloDraft): PloDraft {
  const named = ploSeatsOf(kept).map((s) => s.preset);
  return withPloSeats(
    next,
    ploSeatsOf(next).map((s, i) => {
      const seat = ploSeat({ ...s, preset: undefined });
      return named[i] ? { ...seat, preset: named[i] } : seat;
    }),
  );
}

/** A preset id as the API mints one (ploStandalone's own rule). */
const presetId = (v: unknown): string | undefined =>
  typeof v === "string" && /^[a-z0-9]{8,32}$/.test(v) ? v : undefined;

/** A saved PLO draft of three or more players read back. Its sizes and its
 *  first and last seat are read as any PLO draft's are; the seats between
 *  them and the stacks are this kind's own. Unreadable seats: a fresh draft. */
export function readPloMultiwayDraft(raw: unknown): PloDraft {
  const base = defaultPloMultiwayDraft();
  const o = record(raw);
  if (!o || !Array.isArray(o.mid) || !Array.isArray(o.stacks) || !record(o.flopTree)) return base;
  const read = readPloDraft(raw);

  const mid: PloMidSeat[] = [];
  for (const m of o.mid) {
    const seat = record(m);
    if (!seat || typeof seat.seat !== "string") return base;
    const preset = presetId(seat.preset);
    mid.push({ seat: seat.seat, range: text(seat.range, ""), ...(preset ? { preset } : {}) });
  }
  const positions = [read.seats.oop, ...mid.map((m) => m.seat), read.seats.ip];
  if (
    mid.length === 0 ||
    positions.some((p) => !SOLVER_SEATS.includes(p)) ||
    !multiwaySeatsValid(positions, PLO_MULTIWAY_MAX_SEATS)
  ) {
    return base;
  }
  const draft: PloDraft = {
    ...read,
    street: "flop",
    mid,
    stacks: positions.map((_, i) => text(o.stacks instanceof Array ? o.stacks[i] : null, DEFAULT_STACK)),
  };
  // A draft saved while a seat's position could be picked: the seats keep
  // their order and everything typed for them, under their count's labels.
  const labels = solverPositions(positions.length);
  return withPloSeats(
    draft,
    ploSeatsOf(draft).map((s, i) => ({ ...ploSeat(s), seat: labels[i] ?? s.seat })),
  );
}
