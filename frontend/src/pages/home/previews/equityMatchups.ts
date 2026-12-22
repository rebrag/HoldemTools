/**
 * The spots the homepage's Equity card cycles through. `equityA` is hand A's
 * exact equity in whole percent (a tie counts half), from every possible
 * runout; e2e/home-page.spec.ts deals them all again and holds each number.
 */

export type Suit = "s" | "h" | "d" | "c";
export interface Card {
  rank: string;
  suit: Suit;
}
export interface Matchup {
  a: Card[];
  b: Card[];
  board: Card[];
  equityA: number; // 0..100
  label: string;
}

const C = (rank: string, suit: Suit): Card => ({ rank, suit });

export const MATCHUPS: Matchup[] = [
  {
    // 911 of 990 runouts, no ties: 92.02%
    a: [C("A", "s"), C("K", "s")],
    b: [C("Q", "h"), C("Q", "d")],
    board: [C("A", "d"), C("7", "s"), C("2", "c")],
    equityA: 92,
    label: "Top pair vs underpair",
  },
  {
    // 81.26% over 1,712,304 runouts
    a: [C("A", "h"), C("A", "c")],
    b: [C("K", "s"), C("K", "d")],
    board: [],
    equityA: 81,
    label: "Aces vs Kings, preflop",
  },
  {
    // 690 of 990 runouts, no ties: 69.70%
    a: [C("7", "h"), C("6", "h")],
    b: [C("A", "d"), C("K", "c")],
    board: [C("8", "h"), C("5", "c"), C("J", "h")],
    equityA: 70,
    label: "Combo draw vs overcards",
  },
  {
    // 57.33% over 1,712,304 runouts
    a: [C("J", "s"), C("J", "d")],
    b: [C("A", "c"), C("Q", "h")],
    board: [],
    equityA: 57,
    label: "Pair vs two overcards",
  },
];
