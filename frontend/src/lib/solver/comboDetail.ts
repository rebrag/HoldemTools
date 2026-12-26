// Decodes a node doc's per-combo (1326) block into render-ready rows.
//
// The 169-class blocks elsewhere are class averages, which is all the matrix
// needs. The hand breakdown needs the real thing: combos of one class routinely
// play different mixes (blockers make Ah5h a different hand from Ac5c), and
// averaging them is what made every breakdown tile identical.
//
// Values arrive as fixed-point integers indexed against the street bundle's
// shared hand_order; this module is the only place that knows the encoding.
import { RANK_IDX } from "@/lib/cards";
import { expandHandCombos } from "./aggregates";
import type { PioSolutionDoc, ComboSeatBlock } from "./postflopClient";

export interface ComboActionValue {
  /** Frequency 0..1. */
  freq: number;
  /** EV in chips of taking this action with this combo, when known. */
  ev: number | null;
  /**
   * Chips given up versus this combo's best available action. 0 for the best
   * one. Null when any action's EV is missing, since the max is then unknown.
   */
  evLoss: number | null;
}

export interface ComboRow {
  /** Order-independent key, e.g. "AhKd". */
  key: string;
  /** Reach weight 0..1: how much of this combo the actor still holds here. */
  weight: number;
  /** Equity vs the opponent's range at this node, 0..1. */
  equity: number | null;
  /** EV in chips at this node. */
  ev: number | null;
  /** Weighted opponent combos this hand is up against. */
  matchups: number | null;
  /** Display action label -> that combo's own value. */
  actions: Record<string, ComboActionValue>;
}

export interface ComboDetail {
  /** Which seat the strategy belongs to. */
  actor: "oop" | "ip";
  /** Display action labels, in the doc's action order. */
  actions: string[];
  /** Keyed by comboKey; only combos the actor can hold appear. */
  byCombo: Map<string, ComboRow>;
}

/**
 * Order-independent key for a two-card combo. Pio writes "6d6c" and "AcKd"
 * while the UI expands classes to ["Ah","Kh"]; sorting the two codes makes both
 * sides agree without either having to replicate the other's convention.
 */
export const comboKey = (a: string, b: string): string =>
  a < b ? `${a}${b}` : `${b}${a}`;

/** Split a hand_order entry ("AcKd") into its two card codes. */
const splitCombo = (combo: string): [string, string] | null =>
  combo && combo.length === 4 ? [combo.slice(0, 2), combo.slice(2, 4)] : null;

const decode = (
  arr: (number | null)[] | null | undefined,
  slot: number,
  scale: number
): number | null => {
  const raw = arr?.[slot];
  return raw == null ? null : raw / scale;
};

/**
 * Build the per-combo view for one node.
 *
 * `displayLabels` maps the doc's raw pio labels to the labels the UI shows
 * ("b138" -> "Bet 1.4bb"), so the rows key by the same strings as the rest of
 * the solver page. Returns null for pre-schema-4 docs and for nodes the actor
 * never reaches, both of which carry no combo block.
 */
export function buildComboDetail(
  doc: PioSolutionDoc | null | undefined,
  handOrder: string[] | null | undefined,
  displayLabels?: string[]
): ComboDetail | null {
  const combos = doc?.combos;
  if (!combos || !handOrder?.length) return null;

  const seat: ComboSeatBlock | null =
    combos.actor === "ip" ? combos.ip : combos.oop;
  if (!seat?.idx?.length) return null;

  const { scale } = combos;
  const labels =
    displayLabels?.length === combos.actions.length
      ? displayLabels
      : combos.actions;

  const byCombo = new Map<string, ComboRow>();

  seat.idx.forEach((handIdx, slot) => {
    const cards = splitCombo(handOrder[handIdx]);
    if (!cards) return;

    const weight = decode(seat.w, slot, scale.w);
    if (weight == null || weight <= 0) return;

    // Pass 1: frequencies and per-action EVs.
    const actions: Record<string, ComboActionValue> = {};
    let best: number | null = null;
    let evKnown = true;
    labels.forEach((label, actionIdx) => {
      const freq = decode(combos.strategy?.[actionIdx], slot, scale.s) ?? 0;
      const ev = decode(combos.action_ev?.[actionIdx], slot, scale.ev);
      if (ev == null) evKnown = false;
      else best = best == null ? ev : Math.max(best, ev);
      actions[label] = { freq, ev, evLoss: null };
    });

    // Pass 2: EV loss needs every action's EV, so it waits for the max.
    if (evKnown && best != null) {
      for (const label of labels) {
        const entry = actions[label];
        if (entry.ev != null) entry.evLoss = best - entry.ev;
      }
    }

    byCombo.set(comboKey(cards[0], cards[1]), {
      key: comboKey(cards[0], cards[1]),
      weight,
      equity: decode(seat.eq, slot, scale.eq),
      ev: decode(seat.ev, slot, scale.ev),
      matchups: decode(seat.mu, slot, scale.mu),
      actions,
    });
  });

  return byCombo.size
    ? { actor: combos.actor, actions: [...labels], byCombo }
    : null;
}

/**
 * How many combos of a range take each action, by display label: the sum over
 * the combos the seat holds of reach weight times frequency. These are the
 * range-wide totals the action summary shows.
 *
 * It has to come from here and not from the 169 class averages. A class
 * average says how the seat plays the combos of a class it HOLDS; counting
 * every class at its full 6, 4 or 12 combos gives a class the seat barely
 * holds, or does not hold at all, the weight of one it holds whole. That is
 * what the summary did on a postflop decision until 2026-12-26: on one
 * fixture decision it read Raise 25.1 / Call 32.1 / Fold 42.8 where the range
 * raises 22.4, calls 28.9 and folds 48.7.
 *
 * The API's digest of a decision (backend/Services/Explain/HoldemDigest.cs)
 * sums the same bundle the same way, and e2e/explain-digest.spec.ts holds the
 * two to the same printed numbers. Null when there is no per-combo block.
 */
export function buildActionCombos(
  detail: ComboDetail | null | undefined
): Map<string, number> | null {
  if (!detail) return null;
  const totals = new Map<string, number>(detail.actions.map((a) => [a, 0]));
  for (const row of detail.byCombo.values()) {
    for (const action of detail.actions) {
      totals.set(action, totals.get(action)! + row.weight * (row.actions[action]?.freq ?? 0));
    }
  }
  return totals;
}

/** Hand class ("AKs" / "T9o" / "77") for two card codes, either order. */
export const handClassOf = (a: string, b: string): string => {
  const [hi, lo] =
    (RANK_IDX[a[0]] ?? 99) <= (RANK_IDX[b[0]] ?? 99) ? [a, b] : [b, a];
  if (hi[0] === lo[0]) return hi[0] + lo[0];
  return hi[0] + lo[0] + (hi[1] === lo[1] ? "s" : "o");
};

/**
 * Per-hand-class reach at a node for one seat: how much of each class is still
 * in the seat's range here, 0..1. This is what scales the matrix cells' bar
 * heights (GTO Wizard's "Range height" / "Normalized" modes).
 *
 * Numerator: sum of the seat's per-combo reach weights over the class.
 * Denominator: the class's combos NOT blocked by the board, matching the
 * HandBreakdown convention - board blocking is dead-card arithmetic, not
 * strategy, so a suited class with one card on the board can still read 100%.
 *
 * Both seats' weight arrays are always present in a schema-4 combo block (only
 * strategy/action_ev are actor-only), so this works for the opponent's plate
 * too. Returns null when the doc predates schema 4 or the seat block is
 * missing, which downstream renders as full-height cells.
 */
export function buildClassReach(
  doc: PioSolutionDoc | null | undefined,
  handOrder: string[] | null | undefined,
  seat: "oop" | "ip",
  blockedCards: ReadonlySet<string>
): Map<string, number> | null {
  const combos = doc?.combos;
  const block = combos?.[seat];
  if (!combos || !block?.idx?.length || !handOrder?.length) return null;

  const sums = new Map<string, number>();
  block.idx.forEach((handIdx, slot) => {
    const cards = splitCombo(handOrder[handIdx]);
    if (!cards) return;
    if (blockedCards.has(cards[0]) || blockedCards.has(cards[1])) return;
    const weight = decode(block.w, slot, combos.scale.w);
    if (weight == null || weight <= 0) return;
    const cls = handClassOf(cards[0], cards[1]);
    sums.set(cls, (sums.get(cls) ?? 0) + weight);
  });

  const reach = new Map<string, number>();
  for (const [cls, sum] of sums) {
    const unblocked = expandHandCombos(cls).filter(
      ([a, b]) => !blockedCards.has(a) && !blockedCards.has(b)
    ).length;
    if (unblocked > 0) reach.set(cls, Math.min(1, sum / unblocked));
  }
  return reach;
}
