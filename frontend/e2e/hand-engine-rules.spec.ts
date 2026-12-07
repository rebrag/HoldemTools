// Pure-function tests for the hand recorder's engine: what it offers as a legal
// raise, the rock (the 3rd blind the last pot's winner posts), and the snap /
// tank tag on an action. No browser; same harness as share-preview.spec.ts.
//
// The raise rules under test:
//   - a raise is measured over the bet being faced, not by the chips the
//     raiser put in (a blind or an earlier raiser already had some in front);
//   - an all-in for less than a full raise does not change the minimum raise
//     and does not let a player who has already acted raise again, unless
//     short all-ins since their action add up to a full raise;
//   - the minimum raise over a straddle is to double the straddle.
// None of it may change how a hand that is already saved replays.
//
// serialize.ts (the hand text) is not imported here: it reaches pokersolver, a
// CommonJS package Playwright's loader cannot take a named import from. The
// recorder's UI specs read the text off the page instead.
import { test, expect } from "@playwright/test";
import {
  createInitialState,
  seatStraddleChip,
  straddlesOf,
  toggleSeatStraddle,
  type AdvancedHandState,
} from "../src/pages/handhistory/create/types";
import {
  applyAction,
  buildEngine,
  legalActions,
  setWinners,
  type ActionKind,
  type Engine,
  type Tempo,
} from "../src/pages/handhistory/create/engine";
import {
  actionsFromEngine,
  buildReplayData,
  encodeReplay,
  parseReplay,
  rebuildFrames,
  reconstructFrames,
  stepDelayMs,
} from "../src/pages/handhistory/create/replay";
import { defaultsFromResult } from "../src/pages/handhistory/create/parseHandDefaults";
import { parseCardsText } from "../src/pages/multiway/cardText";

/** A table with the button on seat 0, so seat 1 is the SB and seat 2 the BB
 *  (heads-up: seat 0 is the SB). `stacks[i]` defaults to 200. */
const table = (
  n: number,
  sb: string,
  bb: string,
  stacks: Record<number, string> = {},
  setup?: (s: AdvancedHandState) => void
): AdvancedHandState => {
  const s = createInitialState(n, { smallBlind: sb, bigBlind: bb, ante: "0" });
  s.buttonSeat = 0;
  s.heroSeat = 0;
  s.seats.forEach((seat, i) => {
    seat.stack = stacks[i] ?? "200";
  });
  setup?.(s);
  return s;
};

type Step = [kind: ActionKind, to?: number, tempo?: Tempo];
const play = (s: AdvancedHandState, steps: Step[]): Engine =>
  steps.reduce((e, [kind, to, tempo]) => applyAction(e, kind, to, tempo), buildEngine(s));

const seatToAct = (e: Engine) => (e.toAct == null ? null : e.players[e.toAct].seat);

test.describe("minimum raise", () => {
  test("a re-raise is measured over the bet faced, not the chips the raiser added", () => {
    // 6-max 1/2. UTG (seat 3) opens to 6: a raise of 4.
    let e = play(table(6, "1", "2"), [["raise", 6], ["fold"], ["fold"], ["fold"], ["fold"]]);
    expect(seatToAct(e)).toBe(2); // the big blind
    expect(legalActions(e)!.minRaiseTo).toBe(10);
    // The BB makes it 18: 16 more chips, but a raise of 12 over the 6.
    e = applyAction(e, "raise", 18);
    expect(seatToAct(e)).toBe(3);
    expect(legalActions(e)!.minRaiseTo).toBe(30); // 18 + 12, not 18 + 16
  });

  test("postflop the minimum bet is a big blind and a raise doubles the bet", () => {
    // Heads-up 1/2: the button completes, the BB checks, flop.
    let e = play(table(2, "1", "2"), [["call"], ["check"]]);
    expect(e.street).toBe(1);
    expect(legalActions(e)!.canBet).toBe(true);
    expect(legalActions(e)!.minRaiseTo).toBe(2);
    e = applyAction(e, "bet", 10);
    expect(legalActions(e)!.minRaiseTo).toBe(20);
  });

  test("a short all-in leaves the minimum raise alone and does not reopen the betting", () => {
    // 3-handed 1/2; the SB (seat 1) has 15. BTN opens to 10: a raise of 8.
    let e = play(table(3, "1", "2", { 1: "15" }), [["raise", 10]]);
    expect(seatToAct(e)).toBe(1);
    e = applyAction(e, "allin"); // 15: only 5 more than the 10
    // The BB has not acted yet, so may raise - by the last FULL raise, the 8.
    expect(seatToAct(e)).toBe(2);
    expect(legalActions(e)!.canRaise).toBe(true);
    expect(legalActions(e)!.minRaiseTo).toBe(23);
    e = applyAction(e, "call");
    // Back on the opener, who has only been raised 5: call or fold.
    expect(seatToAct(e)).toBe(0);
    const la = legalActions(e)!;
    expect(la.canRaise).toBe(false);
    expect(la.canCall).toBe(true);
    expect(la.callAmount).toBe(5);
  });

  test("short all-ins that add up to a full raise reopen it", () => {
    // 4-handed 1/2. UTG (seat 3) opens to 10; BTN has 15 and SB has 19.
    let e = play(table(4, "1", "2", { 0: "15", 1: "19" }), [["raise", 10]]);
    e = applyAction(e, "allin"); // BTN: 15
    e = applyAction(e, "allin"); // SB: 19, 9 over the 10 in all
    e = applyAction(e, "fold"); // BB
    expect(seatToAct(e)).toBe(3);
    const la = legalActions(e)!;
    expect(la.canRaise).toBe(true);
    expect(la.minRaiseTo).toBe(27); // 19 + the last full raise of 8
  });

  test("over a straddle the minimum raise is to double the straddle", () => {
    // 1/2 with a 4 straddle from UTG (seat 3).
    const four = buildEngine(
      table(6, "1", "2", {}, (s) => {
        s.straddles = [{ seat: 3, amount: "4" }];
      })
    );
    expect(seatToAct(four)).toBe(4);
    expect(legalActions(four)!.minRaiseTo).toBe(8);
    // 1/2/5: the auto 3rd blind at its default size.
    const five = buildEngine(
      table(6, "1", "2", {}, (s) => {
        s.autoThirdBlind = "utg";
      })
    );
    expect(five.straddles).toEqual([{ index: 3, amount: 5 }]);
    expect(legalActions(five)!.minRaiseTo).toBe(10);
    // A double straddle is the size after it: 4, then 8, so to 16.
    const double = buildEngine(
      table(6, "1", "2", {}, (s) => {
        s.straddles = [
          { seat: 3, amount: "4" },
          { seat: 4, amount: "8" },
        ];
      })
    );
    expect(legalActions(double)!.minRaiseTo).toBe(16);
  });

  test("a recorded action replays as recorded, whatever the rules now offer", () => {
    // The opener re-raising over a short all-in is no longer offered, but a
    // hand saved when it was must still replay to the same chips.
    const s = table(3, "1", "2", { 1: "15" });
    // (The BB calls it: a fold would hand the uncalled part back.)
    const e = play(s, [["raise", 10], ["allin"], ["call"], ["raise", 40], ["call"]]);
    const replayed = rebuildFrames(s, actionsFromEngine(e)).at(-1)!;
    expect(replayed.players.map((p) => p.totalCommitted)).toEqual(
      e.players.map((p) => p.totalCommitted)
    );
    expect(e.players[0].totalCommitted).toBe(40);
    expect(actionsFromEngine(e)[3]).toEqual({ kind: "raise", to: 40 });
  });
});

test.describe("the rock", () => {
  const rockTable = (rockSeat: number | null, setup?: (s: AdvancedHandState) => void) =>
    table(4, "1", "2", {}, (s) => {
      s.autoThirdBlind = "rock";
      s.rockSeat = rockSeat;
      setup?.(s);
    });

  test("the holder posts it and the action starts on their left", () => {
    // Seat 0 is the button and holds the rock: 5 at 1/2, on top of nothing.
    const s = rockTable(0);
    const e = buildEngine(s);
    expect(e.straddles).toEqual([{ index: 0, amount: 5, rock: true }]);
    expect(e.currentBet).toBe(5);
    expect(seatToAct(e)).toBe(1); // the SB: left of the rock, which acts last
    expect(legalActions(e)!.minRaiseTo).toBe(10);
    // A blind holding the rock tops up to it instead of posting twice.
    const bb = buildEngine(rockTable(2));
    expect(bb.players[2].committed).toBe(5);
    expect(seatToAct(bb)).toBe(3);
  });

  test("the winner of the pot posts it the next hand", () => {
    const s = rockTable(0);
    // SB folds, BB folds, UTG (seat 3) raises, the rock folds.
    const e = play(s, [["fold"], ["fold"], ["raise", 15], ["fold"]]);
    expect(e.done).toBe(true);
    const next = defaultsFromResult(s, e);
    expect(next.rockSeat).toBe(3);
    expect(next.autoThirdBlind).toBe("rock");
    expect(next.buttonSeat).toBe(1);
  });

  test("a chopped pot leaves the rock with its holder, else the first winner after the button", () => {
    // Everyone checks it down three-handed; the winners are picked by hand.
    const checkDown: Step[] = [
      ["call"], ["call"], ["check"], // preflop: SB, BB complete to the rock
      ["check"], ["check"], ["check"],
      ["check"], ["check"], ["check"],
      ["check"], ["check"], ["check"],
    ];
    const three = (rockSeat: number) =>
      table(3, "1", "2", {}, (s) => {
        s.autoThirdBlind = "rock";
        s.rockSeat = rockSeat;
      });
    // Rock on the button (seat 0); seats 0 and 2 chop: it stays on seat 0.
    const held = three(0);
    const heldEnd = setWinners(play(held, checkDown), [0, 2]);
    expect(heldEnd.done).toBe(true);
    expect(defaultsFromResult(held, heldEnd).rockSeat).toBe(0);
    // Seats 1 and 2 chop instead: the first of them clockwise from the button.
    const moved = three(0);
    const movedEnd = setWinners(play(moved, checkDown), [1, 2]);
    expect(defaultsFromResult(moved, movedEnd).rockSeat).toBe(1);
  });

  test("nobody posts it while its holder is not dealt in, or on a first hand", () => {
    expect(buildEngine(rockTable(null)).straddles).toEqual([]);
    const out = rockTable(3, (s) => {
      s.seats[3].sittingOut = true;
    });
    expect(buildEngine(out).straddles).toEqual([]);
    // Any other game never carries a rock forward.
    const plain = table(4, "1", "2");
    const e = play(plain, [["fold"], ["fold"], ["fold"]]);
    expect(defaultsFromResult(plain, e).rockSeat).toBeUndefined();
  });

});

test.describe("the straddle chip on a seat", () => {
  test("adds a seat to the chain, sized like the seat editor would, and takes it out", () => {
    let s = table(6, "1", "2");
    expect(seatStraddleChip(s, 3, "UTG")).toMatchObject({ label: "S", active: false });
    s = { ...s, ...toggleSeatStraddle(s, 3)! };
    expect(straddlesOf(s)).toEqual([{ seat: 3, amount: "5" }]);
    expect(seatStraddleChip(s, 3, "UTG")).toMatchObject({ label: "S", active: true });
    // The next seat is offered the double straddle, at double.
    expect(seatStraddleChip(s, 4, "HJ")).toMatchObject({ label: "2S", active: false });
    s = { ...s, ...toggleSeatStraddle(s, 4)! };
    expect(straddlesOf(s)).toEqual([
      { seat: 3, amount: "5" },
      { seat: 4, amount: "10" },
    ]);
    // Taking the first out moves the second up.
    s = { ...s, ...toggleSeatStraddle(s, 3)! };
    expect(straddlesOf(s)).toEqual([{ seat: 4, amount: "10" }]);
    expect(seatStraddleChip(s, 4, "HJ")).toMatchObject({ label: "S", active: true });
  });

  test("a fourth straddle is refused and a seat that is not dealt in has no chip", () => {
    let s = table(6, "1", "2");
    for (const seat of [3, 4, 5]) s = { ...s, ...toggleSeatStraddle(s, seat)! };
    expect(straddlesOf(s)).toHaveLength(3);
    expect(seatStraddleChip(s, 0, "BTN")).toMatchObject({ active: false, disabled: true });
    expect(toggleSeatStraddle(s, 0)).toBeNull();
    s.seats[1].sittingOut = true;
    expect(seatStraddleChip(s, 1, "SB")).toBeNull();
  });

  test("the auto 3rd blind's seat skips it for the hand instead of pinning one", () => {
    let s = table(6, "1", "2", {}, (st) => {
      st.autoThirdBlind = "btn";
    });
    expect(seatStraddleChip(s, 0, "BTN")).toMatchObject({ label: "S", active: true });
    s = { ...s, ...toggleSeatStraddle(s, 0)! };
    expect(s.autoThirdBlindSkipped).toBe(true);
    expect(s.straddles).toEqual([]);
    expect(straddlesOf(s)).toEqual([]);
    s = { ...s, ...toggleSeatStraddle(s, 0)! };
    expect(straddlesOf(s)).toEqual([{ seat: 0, amount: "5" }]);
  });

  test("in a rock game it hands the rock over, and the other seats straddle past it", () => {
    let s = table(6, "1", "2", {}, (st) => {
      st.autoThirdBlind = "rock";
    });
    expect(seatStraddleChip(s, 4, "HJ")).toMatchObject({
      label: "R",
      active: false,
      title: "Give HJ the rock",
    });
    s = { ...s, ...toggleSeatStraddle(s, 4)! };
    expect(s.rockSeat).toBe(4);
    expect(straddlesOf(s)).toEqual([{ seat: 4, amount: "5" }]);
    expect(seatStraddleChip(s, 4, "HJ")).toMatchObject({
      label: "R",
      active: true,
      title: "Take the rock off HJ",
    });
    // Held: another seat is offered a straddle over it, not the rock itself.
    expect(seatStraddleChip(s, 5, "CO")).toMatchObject({
      label: "2S",
      active: false,
      title: "Straddle from CO",
    });
    s = { ...s, ...toggleSeatStraddle(s, 5)! };
    expect(s.rockSeat).toBe(4);
    expect(straddlesOf(s)).toEqual([
      { seat: 4, amount: "5" },
      { seat: 5, amount: "10" },
    ]);
    // ...and a third seat the next one up, which fills the chain.
    s = { ...s, ...toggleSeatStraddle(s, 0)! };
    expect(straddlesOf(s)).toEqual([
      { seat: 4, amount: "5" },
      { seat: 5, amount: "10" },
      { seat: 0, amount: "20" },
    ]);
    expect(toggleSeatStraddle(s, 3)).toBeNull();
    s = { ...s, ...toggleSeatStraddle(s, 0)! };
    // Taken off its holder the rock is nobody's: the straddle behind it moves
    // up, and any other seat can be handed it.
    s = { ...s, ...toggleSeatStraddle(s, 4)! };
    expect(s.rockSeat).toBeNull();
    expect(s.autoThirdBlindSkipped).toBeFalsy();
    expect(straddlesOf(s)).toEqual([{ seat: 5, amount: "10" }]);
    expect(seatStraddleChip(s, 5, "CO")).toMatchObject({ label: "S", active: true });
    expect(seatStraddleChip(s, 2, "BB")).toMatchObject({
      label: "R",
      active: false,
      title: "Give BB the rock",
    });
    s = { ...s, ...toggleSeatStraddle(s, 2)! };
    expect(s.rockSeat).toBe(2);
    expect(straddlesOf(s)).toEqual([
      { seat: 2, amount: "5" },
      { seat: 5, amount: "10" },
    ]);
  });

  test("the rock and a straddle over it are both posted, and the straddle acts last", () => {
    // Six-handed 1/2, button on 0: the rock on the cutoff (5), the button
    // straddling over it. The straddle is the last to act before the flop.
    let s = table(6, "1", "2", {}, (st) => {
      st.autoThirdBlind = "rock";
    });
    s = { ...s, ...toggleSeatStraddle(s, 5)! };
    s = { ...s, ...toggleSeatStraddle(s, 0)! };
    const e = buildEngine(s);
    const bySeat = (seat: number) => e.players.find((p) => p.seat === seat)!;
    expect(bySeat(5).committed).toBe(5);
    expect(bySeat(0).committed).toBe(10);
    expect(e.currentBet).toBe(10);
    // Left of the last straddle: the small blind opens the action.
    expect(e.players[e.toAct!].seat).toBe(1);
  });
});

test.describe("snap and tank", () => {
  const s = table(3, "1", "2");
  const steps: Step[] = [
    ["raise", 6, "tank"], // BTN
    ["call", undefined, "snap"], // SB
    ["fold"], // BB
    ["check"], // flop: SB
    ["bet", 8, "snap"], // BTN
    ["fold", undefined, "tank"], // SB
  ];

  test("the tag is recorded on the action and nowhere else", () => {
    const e = play(s, steps);
    expect(actionsFromEngine(e)).toEqual([
      { kind: "raise", to: 6, tempo: "tank" },
      { kind: "call", tempo: "snap" },
      { kind: "fold" },
      { kind: "check" },
      { kind: "bet", to: 8, tempo: "snap" },
      { kind: "fold", tempo: "tank" },
    ]);
    // It moves no chips: the same line without tempos ends in the same place.
    const plain = play(s, steps.map(([k, to]) => [k, to] as Step));
    expect(e.players.map((p) => p.stack)).toEqual(plain.players.map((p) => p.stack));
    expect(e.pot).toBe(plain.pot);
  });

  test("it survives the save and paces and captions the replay", () => {
    const e = play(s, steps);
    const data = parseReplay(`text${encodeReplay(buildReplayData(s, e))}`)!;
    const { captions, tempos, frames } = reconstructFrames(data);
    expect(tempos).toHaveLength(frames.length);
    const at = (text: string) => captions.indexOf(text);
    expect(tempos[at("BTN tank raises to $6")]).toBe("tank");
    expect(tempos[at("SB snap calls $5")]).toBe("snap");
    expect(tempos[at("BB folds")]).toBeNull();
    expect(tempos[at("BTN snap bets $8")]).toBe("snap");
    expect(tempos[at("SB tank folds")]).toBe("tank");
    // Only an action's own step carries one: the deal and the award do not.
    expect(tempos[0]).toBeNull();
    expect(tempos[at("Flop")]).toBeNull();
    expect(tempos[at("Pot awarded")]).toBeNull();
    // A mid-hand seat edit rebuilds the hand from the action list.
    expect(actionsFromEngine(rebuildFrames(s, actionsFromEngine(e)).at(-1)!)).toEqual(
      actionsFromEngine(e)
    );
  });

  test("a snap is shown sooner and a tank later than an ordinary action", () => {
    expect(stepDelayMs(null)).toBe(1000);
    expect(stepDelayMs(undefined)).toBe(1000);
    expect(stepDelayMs("snap")).toBeLessThan(500);
    expect(stepDelayMs("tank")).toBeGreaterThanOrEqual(2500);
  });

  test("a payload saved before the tag replays with none", () => {
    const e = play(s, steps.map(([k, to]) => [k, to] as Step));
    const data = parseReplay(`text${encodeReplay(buildReplayData(s, e))}`)!;
    expect(data.actions.some((a) => "tempo" in a)).toBe(false);
    const { tempos, captions } = reconstructFrames(data);
    expect(tempos.every((t) => t === null)).toBe(true);
    expect(captions).toContain("BTN raises to $6");
  });
});

test.describe("typed cards", () => {
  test("two cards unless told otherwise, as /multiway reads a hand", () => {
    expect(parseCardsText("AsQd")).toMatchObject({ cards: ["As", "Qd"], error: false });
    expect(parseCardsText("AsQd7h").error).toBe(true);
  });

  test("an Omaha hand or a board with its own limit", () => {
    expect(parseCardsText("as kd 10h 9h", undefined, 4)).toMatchObject({
      cards: ["As", "Kd", "Th", "9h"],
      error: false,
      incomplete: false,
    });
    expect(parseCardsText("AsKd7h2c9s", undefined, 5).cards).toHaveLength(5);
    expect(parseCardsText("AsKd7h2c9s3d", undefined, 5).error).toBe(true);
    // A half-typed card is not an error, and a card held elsewhere names itself.
    expect(parseCardsText("AsKd7", undefined, 5)).toMatchObject({
      cards: ["As", "Kd"],
      error: false,
      incomplete: true,
    });
    expect(parseCardsText("AsKd", new Set(["Kd"]), 5)).toMatchObject({
      error: true,
      conflict: "Kd",
    });
  });
});
