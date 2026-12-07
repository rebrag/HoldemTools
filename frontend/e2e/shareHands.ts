// Fixture hands for the share-preview specs (share-preview.spec.ts and
// share-preview-image.spec.ts), built the way the recorder builds a saved hand.
// Not a spec itself.
import {
  createInitialState,
  type AdvancedHandState,
} from "../src/pages/handhistory/create/types";
import {
  applyAction,
  buildEngine,
  type ActionKind,
  type Tempo,
} from "../src/pages/handhistory/create/engine";
import { buildReplayData, encodeReplay } from "../src/pages/handhistory/create/replay";

export type SeatSpec = [name: string, stack: string, hole: (string | null)[]];

export interface HandSpec {
  game?: string;
  sb: string;
  bb: string;
  button: number;
  hero: number;
  seats: SeatSpec[];
  board: (string | null)[];
  /** `tempo`: the action was recorded as a snap or a tank. */
  actions: [kind: ActionKind, to?: number, tempo?: Tempo][];
  setup?: (s: AdvancedHandState) => void;
}

/** A saved hand's rawText, built the way the recorder builds one: the real
 *  engine folds the actions and the payload is the real encoder's output. */
export function handText(spec: HandSpec): string {
  const s = createInitialState(spec.seats.length, {
    game: spec.game ?? "Holdem",
    smallBlind: spec.sb,
    bigBlind: spec.bb,
    ante: "0",
  });
  s.buttonSeat = spec.button;
  s.heroSeat = spec.hero;
  s.board = [...spec.board, null, null, null, null, null].slice(0, 5);
  spec.seats.forEach(([name, stack, holeCards], i) => {
    s.seats[i] = { occupied: true, name, stack, holeCards };
  });
  spec.setup?.(s);
  let e = buildEngine(s);
  for (const [kind, to, tempo] of spec.actions) e = applyAction(e, kind, to, tempo);
  return `Some hand text\n${encodeReplay(buildReplayData(s, e))}`;
}


// 6-max $1/$3, hero on the BTN (seat 0). Positions from the button:
// 0 BTN, 1 SB, 2 BB, 3 UTG, 4 HJ, 5 CO. The BB has a custom name and cards.
export const NLH_SEATS: SeatSpec[] = [
  ["", "300", ["As", "Kh"]],
  ["", "300", [null, null]],
  ["Josh", "450", ["Qc", "Qd"]],
  ["", "300", ["9h", "9s"]],
  ["", "300", [null, null]],
  ["", "300", [null, null]],
];
export const NLH_PREFLOP: [ActionKind, number?][] = [
  ["raise", 9], // UTG opens
  ["fold"], // HJ
  ["fold"], // CO
  ["call"], // BTN (hero)
  ["fold"], // SB
  ["call"], // BB -> flop, 3-way, pot 28
];
export const NLH_BOARD = ["Ks", "7c", "2d", "Th", "3s"];

export const nlhToRiver = handText({
  sb: "1",
  bb: "3",
  button: 0,
  hero: 0,
  seats: NLH_SEATS,
  board: NLH_BOARD,
  actions: [
    ...NLH_PREFLOP,
    ["check"], ["bet", 15], ["call"], ["fold"], // flop: BB x, UTG b15, BTN c, BB f
    ["check"], ["bet", 40], ["call"], // turn
    ["bet", 100], ["call"], // river
  ],
});
export const nlhEndsOnFlop = handText({
  sb: "1",
  bb: "3",
  button: 0,
  hero: 0,
  seats: NLH_SEATS,
  board: NLH_BOARD.slice(0, 3),
  actions: [...NLH_PREFLOP, ["check"], ["bet", 15], ["fold"], ["fold"]],
});

export const plo = handText({
  game: "PLO",
  sb: "1",
  bb: "2",
  button: 0,
  hero: 0,
  seats: [
    ["", "200", ["As", "Ad", "4h", "3h"]],
    ["", "200", [null, null, null, null]],
    ["", "250", ["Kc", "Kd", "9s", "8s"]],
    ["", "200", [null, null, null, null]],
    ["", "200", [null, null, null, null]],
    ["", "200", [null, null, null, null]],
  ],
  board: ["Kh", "7c", "2d", "5s", "9h"],
  actions: [
    ["call"], ["fold"], ["raise", 7], // UTG limps, HJ folds, CO raises
    ["raise", 24], ["fold"], ["call"], ["fold"], ["call"], // BTN 3-bets, SB f, BB c, UTG f, CO c
    ["check"], ["check"], ["bet", 30], ["fold"], ["call"],
    ["check"], ["check"], ["check"], ["check"],
  ],
});

// Heads-up: BTN (hero) is the small blind. 4-bet jam, called.
export const preflopAllIn = handText({
  sb: "0.5",
  bb: "1",
  button: 0,
  hero: 0,
  seats: [
    ["", "100", ["Jh", "Jd"]],
    ["", "120", ["Ac", "Ks"]],
  ],
  board: ["2c", "8h", "9d", "Qs", "4c"],
  actions: [["raise", 3], ["raise", 10], ["raise", 100], ["call"]],
});

export const endedPreflop = handText({
  sb: "1",
  bb: "2",
  button: 0,
  hero: 0,
  seats: [
    ["", "200", ["9c", "9h"]],
    ["", "200", [null, null]],
    ["", "200", [null, null]],
    ["", "200", [null, null]],
    ["", "200", [null, null]],
    ["", "200", ["Ah", "Kd"]],
  ],
  board: [],
  // UTG f, HJ f, CO opens, BTN 3-bets, SB f, BB f, CO folds.
  actions: [["fold"], ["fold"], ["raise", 6], ["raise", 18], ["fold"], ["fold"], ["fold"]],
});

// No hero: the hero seat is sitting out, so heroIndex is null.
export const noHero = handText({
  sb: "2",
  bb: "5",
  button: 1,
  hero: 0,
  seats: [
    ["", "500", [null, null]],
    ["", "500", [null, null]],
    ["", "500", [null, null]],
    ["", "500", ["Th", "Tc"]],
    ["", "800", [null, null]],
    ["", "650", [null, null]],
  ],
  board: ["9s", "8s", "2h", "Ac", "Ad"],
  setup: (s) => {
    s.seats[0].sittingOut = true;
  },
  // Active: 1 BTN, 2 SB, 3 BB, 4 UTG, 5 CO. UTG opens, CO f, BTN f, SB c, BB c.
  actions: [
    ["raise", 15], ["fold"], ["fold"], ["call"], ["call"],
    ["check"], ["check"], ["check"],
    ["check"], ["check"], ["check"],
    ["check"], ["check"], ["check"],
  ],
});

export const ALL_HANDS = { nlhToRiver, nlhEndsOnFlop, plo, preflopAllIn, endedPreflop, noHero };


// Six hole cards (a PLO6-style game), so the image is checked at its widest.
export const sixCard = handText({
  game: "PLO6",
  sb: "5",
  bb: "10",
  button: 0,
  hero: 0,
  seats: [
    ["", "1000", ["As", "Ad", "Th", "Tc", "3h", "2s"]],
    ["", "1000", [null, null, null, null, null, null]],
    ["", "1000", [null, null, null, null, null, null]],
  ],
  board: ["Kh", "7c", "2d"],
  actions: [["raise", 35], ["fold"], ["call"], ["check"], ["bet", 50], ["fold"]],
});
