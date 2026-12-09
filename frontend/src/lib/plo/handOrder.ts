// src/lib/plo/handOrder.ts
//
// The order an action's hands are listed in, when the reader picks one.
//
// A column heading of the hands table is a sort: one click lists the hands by
// that column from the lowest, a second from the highest, a third goes back to
// the order the solve lists them in (best EV first). The order is one for the
// whole strategy - every action's list follows it - because the question is
// asked of the range, not of one action.
//
// Where the decision's whole range is in the page (lib/plo/range.ts) the sort
// runs over every hand of it, so "lowest weight" is the lightest hand the
// range holds. Where it is not, only the hands already listed can be put in
// order (`sortListed`), and the page says so.
//
// Pure, like spot.ts: a spec loads it without the API client.
import type { ActionSolution, SolutionHand } from "./spot";

export type SortField = "hand" | "frequency" | "ev" | "ev_diff" | "weight";

export interface HandOrder {
  field: SortField;
  direction: "asc" | "desc";
}

/** What a click on a heading makes of the order: lowest first, then highest
 *  first, then off. A click on another heading starts that one's cycle. */
export const nextOrder = (current: HandOrder | null, field: SortField): HandOrder | null =>
  current?.field !== field
    ? { field, direction: "asc" }
    : current.direction === "asc"
    ? { field, direction: "desc" }
    : null;

const RANKS = "23456789TJQKA";

/** A hand as one number that orders it the way a player would: by its highest
 *  card, then the next, whatever order the cards were written in. */
export const rankKey = (r0: number, r1: number, r2: number, r3: number): number => {
  // Four values: a five-comparison sorting network, highest first.
  let a = r0, b = r1, c = r2, d = r3, t: number;
  if (a < b) { t = a; a = b; b = t; }
  if (c < d) { t = c; c = d; d = t; }
  if (a < c) { t = a; a = c; c = t; }
  if (b < d) { t = b; b = d; d = t; }
  if (b < c) { t = b; b = c; c = t; }
  return ((a * 13 + b) * 13 + c) * 13 + d;
};

/** The same, from a hand as it is written: "AhKh7d2c". */
export const handKey = (hand: string): number =>
  rankKey(RANKS.indexOf(hand[0]), RANKS.indexOf(hand[2]), RANKS.indexOf(hand[4]), RANKS.indexOf(hand[6]));

const valueOf = (h: SolutionHand, field: SortField): number | null =>
  field === "hand"
    ? handKey(h.hand)
    : field === "frequency"
    ? h.frequency
    : field === "weight"
    ? h.weight
    : field === "ev"
    ? h.ev
    : h.ev_diff;

/**
 * The hands each action already lists, put in `order`. A hand with no value in
 * the column (an EV the solve did not keep) is last either way, and equal
 * hands keep the order they were listed in.
 */
export function sortListed(actions: ActionSolution[], order: HandOrder): ActionSolution[] {
  const sign = order.direction === "asc" ? 1 : -1;
  return actions.map((a) => {
    const keyed = a.hands.map((hand, at) => ({ hand, at, value: valueOf(hand, order.field) }));
    keyed.sort((x, y) => {
      if (x.value == null || y.value == null) return (x.value == null ? 1 : 0) - (y.value == null ? 1 : 0) || x.at - y.at;
      return sign * (x.value - y.value) || x.at - y.at;
    });
    return { ...a, hands: keyed.map((k) => k.hand) };
  });
}
