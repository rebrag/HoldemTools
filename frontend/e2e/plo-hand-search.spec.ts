// Pure-function tests for the hand search of /solutions/plo. No browser, same
// harness as range-tokens.spec.ts.
//
// The language is GTO Wizard's (their "Operators & Macros"), and what a query
// means was read off their answers: each count below is the number of
// four-card hands, of all 270,725, that their Search box matched for the query
// (docs/reference/gtowizard-api/search.md has the probes; their figure is the
// same count less a few combos of rounding, which the comment beside a row
// gives where it differs). A parser that drifts from theirs fails here.
import { test, expect } from "@playwright/test";
import {
  compileSearch,
  HandSearchError,
  RANK_CHARS,
  SUIT_CHARS,
  type ClassLayout,
} from "../src/lib/plo/handSearch";
import { decodeRange, searchSolutions, type RangeResponse } from "../src/lib/plo/range";
import { handKey, nextOrder, sortListed, type HandOrder } from "../src/lib/plo/handOrder";
import type { ActionSolution } from "../src/lib/plo/spot";

/* These run once, not per browser project. */
test.skip(({ isMobile }) => !!isMobile, "pure logic - desktop project only");

/** Every four-card hand, four ranks and four suits a hand. */
const DECK = (() => {
  const ranks: number[] = [];
  const suits: number[] = [];
  for (let a = 0; a < 52; a++)
    for (let b = a + 1; b < 52; b++)
      for (let c = b + 1; c < 52; c++)
        for (let d = c + 1; d < 52; d++)
          for (const card of [a, b, c, d]) {
            ranks.push(card >> 2);
            suits.push(card & 3);
          }
  return { ranks: Uint8Array.from(ranks), suits: Uint8Array.from(suits), hands: ranks.length / 4 };
})();

function count(query: string, layout: ClassLayout | null = null): number {
  const matches = compileSearch(query, { layout });
  let n = 0;
  for (let i = 0; i < DECK.hands; i++) if (matches(DECK.ranks, DECK.suits, i * 4, 0)) n++;
  return n;
}

const refusal = (query: string, layout: ClassLayout | null = null): string => {
  try {
    compileSearch(query, { layout });
  } catch (e) {
    if (e instanceof HandSearchError) return e.message;
    throw e;
  }
  return "";
};

test("the deck is every four-card hand", () => {
  expect(DECK.hands).toBe(270_725);
  expect(count("N")).toBe(270_725);
  expect(count("*")).toBe(270_725);
});

test("ranks: a hand holds the cards named, and its other cards are free", () => {
  expect(count("AKT")).toBe(2_848); // theirs 2847.98
  expect(count("akt")).toBe(2_848);
  expect(count("AA")).toBe(6_961);
  expect(count("A")).toBe(76_145); // theirs 76142.56
  expect(count("A*")).toBe(76_145);
  expect(count("AK:")).toBe(17_316); // a colon with nothing after it is let through
  expect(count("AA KK")).toBe(36);
});

test("rank letters: the same letter is the same rank, different letters are different ranks", () => {
  expect(count("RR")).toBe(87_685); // any pair
  expect(count("PP")).toBe(87_685); // P is R
  expect(count("RRR")).toBe(2_509);
  expect(count("RROO")).toBe(2_808); // two pair
  expect(count("RRON")).toBe(82_368); // exactly one pair
  expect(count("RRN")).toBe(87_672); // a pair and another rank: every pair but quads
  expect(count("RON")).toBe(265_408); // three different ranks
});

test("suits: given ones, and letters that stand for one", () => {
  expect(count("xxyy")).toBe(36_504); // double suited
  expect(count("AxKx")).toBe(4_894); // theirs 4893.9
  expect(count("AxKy")).toBe(13_532);
  expect(count("AxKxQyJy")).toBe(12);
  expect(count("AAxy")).toBe(6_961); // an ace, a suited ace, a card of another suit... which every AA hand has
  // A given suit is that suit: a quarter of the letter's hands, less the overlap.
  expect(count("AsKs")).toBeLessThan(count("AxKx"));
  expect(count("AsKs,AhKh,AdKd,AcKc")).toBe(count("AxKx"));
});

test("brackets are choices, separated by commas", () => {
  expect(count("A[K,Q]")).toBe(31_784); // theirs 31783.08
  expect(count("[A,K][A,K]")).toBe(29_022);
  expect(count("A[s,h]")).toBe(count("As,Ah"));
  expect(count("[As,Ks]")).toBe(count("As,Ks"));
  expect(count("[A,K]s")).toBe(count("As,Ks"));
  expect(refusal("A[KQ]")).toContain("commas");
  expect(refusal("A[K,Q")).toContain("]");
  expect(refusal("AK]")).toBe("Unexpected symbol: ]");
});

test("operators: union, intersection, difference, not, and their order", () => {
  expect(count("AA,KK")).toBe(13_886); // theirs 13885.88
  expect(count("AA:$ds")).toBe(864);
  expect(count("AA$ds")).toBe(864); // written together is an intersection too
  expect(count("AA!$ds")).toBe(6_097);
  expect(count("!AA")).toBe(270_725 - 6_961);
  expect(count("A!K")).toBe(58_829); // theirs 58826.78
  // `:` and `!` bind tighter than `,`, and read left to right.
  expect(count("A:K,Q:J")).toBe(34_376);
  expect(count("AA,KK:$ds")).toBe(6_961 + 864 - 6); // AA, or double-suited KK (6 hands are both)
  expect(count("$ds!AA:KK")).toBe(858); // (double suited, not AA) and KK
  expect(count("(AA,KK):$ds")).toBe(864 + 864 - 6);
  expect(count("(AA,KK):$ss")).toBe(count("AA:$ss") + count("KK:$ss") - count("AA:KK:$ss"));
});

test("preflop macros", () => {
  const expected: Record<string, number> = {
    $ds: 36_504,
    $dsdn: 864, // both suits headed by an ace
    $dsn: 10_368, // at least one
    $dsnn: 26_136,
    $ss: 158_184,
    $ssn: 24_336,
    $ssnn: 133_848,
    $ts: 44_616,
    $mt: 2_860,
    $rb: 28_561,
    $np: 183_040,
    $op: 82_368,
    $tp: 2_808,
    $dp: 2_808,
    $nt: 268_216,
    $hp: 34_445, // a pair of tens or better
    $mp: 27_628, // 99-66
    $lp: 27_628, // 55-22
    $b: 234_765,
    $w: 234_765,
    $0g: 2_560, // AKQJ down to 5432
    $1g: 6_912, // one single gap
    $2g: 6_144, // one double gap, never two single ones
    $1b: 99_200,
    $2b: 94_240,
    $3b: 36_480,
    $4b: 4_845,
    $a0b: 19_840, // an ace and no other broadway card
    $a1b: 34_720,
    $a2b: 18_560,
    $a3b: 3_025,
  };
  for (const [query, hands] of Object.entries(expected)) expect(count(query), query).toBe(hands);
  expect(refusal("$zz")).toBe("Unknown macro: $zz");
  expect(refusal("$constructor")).toBe("Unknown macro: $constructor");
});

test("a query that cannot be read says why, in their words where they have them", () => {
  expect(refusal("Z")).toBe("Invalid character: Z at position 1");
  expect(refusal("set")).toBe("Invalid character: e at position 2"); // s is a suit; words are upper case
  expect(refusal("AA:Zs")).toBe("Invalid character: Z at position 4");
  expect(refusal("AKQJT")).toBe("Can't have 5 cards in hand in PLO4");
  expect(refusal("SET")).toBe("Missing board to evaluate category comparison");
  expect(refusal("AA,")).toContain("stops");
  expect(refusal("(AA")).toContain(")");
  expect(refusal("AA)")).toBe("Unexpected symbol: )");
  expect(refusal("SDB")).toContain("can search for yet");
  expect(refusal("x".repeat(200))).toContain("at most");
});

/* ───────────────────── what a hand is on the board ─────────────────────── */

// The layout the engine writes (engine/src/io/spot.cpp, kMacros), cut to the
// words these tests read: class = made | draw << 5 | flags << 9.
const LAYOUT: ClassLayout = {
  made_bits: 5,
  draw_shift: 5,
  draw_bits: 4,
  flag_shift: 9,
  no_draw: 15,
  macros: {
    STR: { on: "made", leaves: [7, 8, 9], own: [9] },
    SET: { on: "made", leaves: [10, 11, 12], own: [] },
    SETT: { on: "made", leaves: [10], own: [10] },
    TP: { on: "made", leaves: [18], own: [18] },
    AIR: { on: "made", leaves: [22], own: [22] },
    FD: { on: "draw", leaves: [1, 2, 3], own: [], flag: 1 },
    NFD1: { on: "draw", leaves: [1], own: [1], flag: 2 },
    SD: { on: "draw", leaves: [4, 5, 6, 7, 8, 9], own: [], flag: 6 },
    OESD: { on: "draw", leaves: [6, 7], own: [7], flag: 9 },
    DFD: { on: "draw", leaves: [], own: [], flag: 5 },
  },
};
const cls = (made: number, draw: number, flags: number[]) =>
  made | (draw << 5) | (flags.reduce((all, f) => all | (1 << f), 0) << 9);
const NONE = new Uint8Array(4);
const is = (query: string, value: number): boolean =>
  compileSearch(query, { layout: LAYOUT })(NONE, NONE, 0, value);

test("a made word is the hand's best made hand; > and < compare it; = is the word's own leaves", () => {
  const topSet = cls(10, 15, []);
  const bottomSet = cls(12, 15, []);
  const otherStraight = cls(9, 15, []);
  const nutStraight = cls(7, 15, []);
  const topPair = cls(18, 15, []);
  expect(is("SET", topSet)).toBe(true);
  expect(is("SET", bottomSet)).toBe(true);
  expect(is("SET", topPair)).toBe(false);
  expect(is("SETT", bottomSet)).toBe(false);
  // A set or better is a straight too; worse than a set is top pair.
  expect(is(">SET", nutStraight)).toBe(true);
  expect(is(">SET", bottomSet)).toBe(true);
  expect(is(">SET", topPair)).toBe(false);
  expect(is("<SET", topPair)).toBe(true);
  expect(is("<SET", bottomSet)).toBe(false);
  // Every set is top, middle or bottom, so `=SET` is nothing; `=STR` is the
  // straights that are neither the nuts nor the second nuts.
  expect(is("=SET", topSet)).toBe(false);
  expect(is("=STR", otherStraight)).toBe(true);
  expect(is("=STR", nutStraight)).toBe(false);
  expect(is("STR", nutStraight)).toBe(true);
});

test("a draw word is a draw the hand holds; = > < compare its best draw", () => {
  // The nut flush draw with an open-ender: it holds four words, and its best
  // draw is the flush draw.
  const combo = cls(18, 1, [1, 2, 6, 9]);
  const openEnder = cls(22, 7, [6, 9]);
  const nothing = cls(22, 15, []);
  expect(is("FD", combo)).toBe(true);
  expect(is("SD", combo)).toBe(true);
  expect(is("OESD", combo)).toBe(true);
  expect(is("=OESD", combo)).toBe(false);
  expect(is("=OESD", openEnder)).toBe(true);
  expect(is("=NFD1", combo)).toBe(true);
  expect(is(">SD", combo)).toBe(true);
  expect(is(">SD", openEnder)).toBe(true);
  expect(is(">FD", openEnder)).toBe(false);
  expect(is(">SD", nothing)).toBe(false);
  expect(is("<SD", nothing)).toBe(true);
  expect(is("!(FD,SD)", nothing)).toBe(true);
  expect(is("!(FD,SD)", openEnder)).toBe(false);
  expect(is("TP:FD", combo)).toBe(true);
  expect(is("TP:=OESD", combo)).toBe(false);
  // A word with no place in the order is held or not.
  expect(is("DFD", cls(22, 1, [1, 5]))).toBe(true);
  expect(refusal(">DFD", LAYOUT)).toContain("held or not");
  // A word this solve's table does not have is named, not read as cards.
  expect(refusal("WRAP", LAYOUT)).toContain("not in this solve");
});

/* ──────────────────────── the strategy of a search ─────────────────────── */

const card = (c: number) => RANK_CHARS[c >> 2] + SUIT_CHARS[c & 3];

test("a search's strategy is the engine's strategy response over the hands it matched", () => {
  // Four hands, two actions. AhAd is a pure bet, KhKd mixes, 7h2d folds... and
  // the fourth is too light to list.
  const hands = [
    [50, 49, 3, 0], // Ah Ad 2s 2c
    [46, 45, 7, 4],
    [22, 1, 10, 13],
    [51, 47, 43, 39],
  ];
  const doc: RangeResponse = {
    range: {
      player: {} as RangeResponse["range"]["player"],
      actions: ["X", "R50"],
      num_hands: 4,
      hand_chars: 8,
      hands: hands.map((h) => h.map(card).join("")).join(""),
      weight_unit: 1e-6,
      weight: [1_000_000, 500_000, 1_000_000, 5_000],
      frequency_unit: 1e-4,
      frequency: [
        [0, 4_000, 10_000, 5_000],
        [10_000, 6_000, 0, 5_000],
      ],
      ev: [
        [1.5, 2.25, 0.5, null],
        [3.0, 2.0, -1.0, null],
      ],
      classes: null,
    },
    game: {} as RangeResponse["game"],
  };
  const range = decodeRange(doc);
  const action = (code: string): ActionSolution => ({
    action: { code } as ActionSolution["action"],
    overall_frequency: 0.5,
    filtered_frequency: 0.5,
    total_combos: 1.25,
    filtered_combos: 1.25,
    hands: [],
    total_hands_rows_count: 0,
  });
  const base = [action("X"), action("R50")];

  const all = searchSolutions(range, null, base, { limit: 200, weightFrom: 0.01 });
  expect(all.matched).toBe(4);
  expect(all.stats.total_combos).toBeCloseTo(2.505, 9);
  expect(all.stats.filtered_combos_ratio).toBeCloseTo(1, 9);
  // Check: KK 0.5 x 0.4, the third hand 1 x 1, the light one 0.005 x 0.5.
  expect(all.actions[0].filtered_combos).toBeCloseTo(0.2 + 1 + 0.0025, 6);
  // Listed by EV, best first, and the light hand not at all.
  expect(all.actions[0].hands.map((h) => h.hand.slice(0, 2))).toEqual(["Kh", "7h"]);
  expect(all.actions[0].total_hands_rows_count).toBe(2);
  expect(all.actions[1].hands.map((h) => h.hand.slice(0, 2))).toEqual(["Ah", "Kh"]);
  // EV diff is against the best other action.
  expect(all.actions[1].hands[0].ev).toBeCloseTo(3.0, 6);
  expect(all.actions[1].hands[0].ev_diff).toBeCloseTo(1.5, 6);
  expect(all.actions[0].hands[0].ev_diff).toBeCloseTo(0.25, 6);

  const aces = searchSolutions(range, compileSearch("AA", { layout: null }), base, { limit: 200, weightFrom: 0.01 });
  expect(aces.matched).toBe(1);
  expect(aces.stats.filtered_combos).toBeCloseTo(1, 9);
  expect(aces.actions[1].filtered_frequency).toBeCloseTo(1, 6);
  expect(aces.actions[0].filtered_frequency).toBe(0);
  expect(aces.actions[0].hands).toEqual([]);
  // The whole range's numbers are passed through untouched.
  expect(aces.actions[1].overall_frequency).toBe(0.5);

  const none = searchSolutions(range, compileSearch("QQ", { layout: null }), base, { limit: 200, weightFrom: 0.01 });
  expect(none.matched).toBe(0);
  expect(none.actions.every((a) => a.filtered_frequency === 0 && a.hands.length === 0)).toBe(true);

  const one = searchSolutions(range, null, base, { limit: 1, weightFrom: 0.01 });
  expect(one.actions[1].hands).toHaveLength(1);
  expect(one.actions[1].total_hands_rows_count).toBe(2);
  // An order, from a heading of the hands table: every action's list is in
  // it, made over the range and only then cut to the limit - so the first
  // row of a short list is the range's lowest, not the lowest of the top few.
  const first = (order: HandOrder, at: number, limit = 200) =>
    searchSolutions(range, null, base, { limit, weightFrom: 0.01, order }).actions[at].hands.map((h) =>
      h.hand.slice(0, 2)
    );
  expect(first({ field: "ev", direction: "asc" }, 0)).toEqual(["7h", "Kh"]);
  expect(first({ field: "ev", direction: "asc" }, 1)).toEqual(["Kh", "Ah"]);
  expect(first({ field: "ev", direction: "desc" }, 1)).toEqual(["Ah", "Kh"]);
  expect(first({ field: "frequency", direction: "desc" }, 0)).toEqual(["7h", "Kh"]);
  expect(first({ field: "weight", direction: "asc" }, 1)).toEqual(["Kh", "Ah"]);
  expect(first({ field: "hand", direction: "asc" }, 1)).toEqual(["Kh", "Ah"]);
  expect(first({ field: "hand", direction: "desc" }, 1)).toEqual(["Ah", "Kh"]);
  expect(first({ field: "ev", direction: "asc" }, 1, 1)).toEqual(["Kh"]);
  // The order changes which hands are listed first and nothing else.
  const ordered = searchSolutions(range, null, base, { limit: 200, weightFrom: 0.01, order: { field: "ev", direction: "asc" } });
  expect(ordered.actions[1].total_hands_rows_count).toBe(2);
  expect(ordered.actions[0].filtered_combos).toBeCloseTo(all.actions[0].filtered_combos, 9);
});

test("a heading's clicks cycle the order, and listed hands sort with what is missing last", () => {
  const up: HandOrder = { field: "ev", direction: "asc" };
  const down: HandOrder = { field: "ev", direction: "desc" };
  expect(nextOrder(null, "ev")).toEqual(up);
  expect(nextOrder(up, "ev")).toEqual(down);
  expect(nextOrder(down, "ev")).toBeNull();
  // Another heading starts its own cycle, from lowest first.
  expect(nextOrder(down, "weight")).toEqual({ field: "weight", direction: "asc" });

  // A hand is its ranks, highest first, however its cards were written.
  expect(handKey("2cAhKd7s")).toBe(handKey("AsKh7d2c"));
  expect(handKey("AsAhKdKc")).toBeGreaterThan(handKey("AsKhKdQc"));
  expect(handKey("3s3h2d2c")).toBeLessThan(handKey("4s3h2d2c"));

  const hand = (name: string, ev: number | null, frequency: number) =>
    ({ hand: name, ev, ev_diff: ev, frequency, weight: 1 }) as ActionSolution["hands"][number];
  const listed = [
    {
      action: { code: "X" },
      hands: [hand("AsAhKdKc", 1, 0.2), hand("QsQhJdJc", null, 0.9), hand("7s7h6d6c", 3, 0.2), hand("5s5h3d3c", 2, 0.5)],
    } as ActionSolution,
  ];
  const names = (order: HandOrder) => sortListed(listed, order)[0].hands.map((h) => h.hand.slice(0, 2));
  // The hand with no EV is last whichever way the column runs.
  expect(names(up)).toEqual(["As", "5s", "7s", "Qs"]);
  expect(names(down)).toEqual(["7s", "5s", "As", "Qs"]);
  // Equal values keep the order they were listed in.
  expect(names({ field: "frequency", direction: "asc" })).toEqual(["As", "7s", "5s", "Qs"]);
  expect(names({ field: "hand", direction: "desc" })).toEqual(["As", "Qs", "7s", "5s"]);
  // The lists handed in are left as they were.
  expect(listed[0].hands[0].hand).toBe("AsAhKdKc");
});
