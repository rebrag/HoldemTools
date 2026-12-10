// src/lib/spots/holdemGrid.ts
//
// One decision of a hold'em solve that is read a decision at a time (a flop of
// three or more players, /solutions/multiway), as the 13x13 grid the rest of
// Solutions draws.
//
// Such a solve publishes the acting seat's WHOLE range at every decision
// (`engine spot --response range`; POST api/spots/solutions/range): a hold'em
// range is 1,326 hands at most, so there is no "top 200 hands" document as
// Pot-Limit Omaha has. This module rolls those hands up to the 169 classes
// DecisionMatrix, ActionSummary and HandBreakdown already read, and keeps each
// hand's own row for the breakdown, where blockers make AhKh a different hand
// from AcKc.
//
// The roll-up is weighted by how much of each hand is still in the range, with
// a plain mean where a class has no weight left - the rule the schema-4
// pipeline and /compare use.
//
// Pure: no API client and no React, so a spec loads it alone.
import { combosForHand, expandHandCombos } from "@/lib/solver/aggregates";
import { comboKey, handClassOf, type ComboDetail, type ComboRow } from "@/lib/solver/comboDetail";
import type { HandCellData } from "@/lib/solver/utils";
import type { RangeResponse } from "@/lib/plo/range";
import { trimAmount, type SpotAction } from "@/lib/plo/spot";

/**
 * An action as the hold'em views name it. The label is also the key the grid,
 * the summary and the breakdown colour by (lib/solver/utils.ts), so a bet says
 * its unit: "Bet 4.29bb" is read as big blinds whatever the caller passes.
 * A bet or raise carries its street total, which is its code.
 */
export function holdemActionLabel(action: SpotAction): string {
  switch (action.type) {
    case "FOLD":
      return "Fold";
    case "CHECK":
      return "Check";
    case "CALL":
      return "Call";
    default:
      if (action.allin) return "ALLIN";
      return `${action.display_name.toUpperCase() === "BET" ? "Bet" : "Raise"} ${trimAmount(action.betsize)}bb`;
  }
}

export interface HoldemActionTotal {
  code: string;
  label: string;
  /** Share of the range that takes the action, 0..1. */
  frequency: number;
  /** Weighted combos that take it. */
  combos: number;
}

export interface HoldemView {
  /** The document's action codes and their labels, in the document's order. */
  codes: string[];
  labels: string[];
  /** A cell per hand class the range holds: each action's frequency within
   *  the class (sums to 1), and its EV in big blinds where the solve kept any. */
  grid: HandCellData[];
  /** The same classes with each action's frequency scaled by how much of the
   *  class is in the range, so a sum over combos is the range's own: what
   *  ActionSummary totals. */
  summary: HandCellData[];
  /** How much of each class is still in the range here, 0..1, over the combos
   *  the board leaves. */
  reachByHand: Map<string, number>;
  comboDetail: ComboDetail;
  /** Weighted combos in the range. */
  combos: number;
  totals: HoldemActionTotal[];
  /** Whether any hand carries an EV. */
  hasEv: boolean;
}

/** Throws on a document that is not one of two-card hands, or is cut short. */
export function buildHoldemView(doc: RangeResponse, actions: SpotAction[], board: string[]): HoldemView {
  const r = doc.range;
  const n = r.num_hands;
  if (n > 0 && r.hand_chars !== 4) throw new Error("The range is not one of two-card hands.");
  if (r.hands.length !== n * 4 || r.weight.length !== n) throw new Error("The range document is incomplete.");
  const codes = r.actions;
  const nActions = codes.length;
  if (r.frequency.length !== nActions || r.frequency.some((col) => col.length !== n)) {
    throw new Error("The range document is incomplete.");
  }
  const byCode = new Map(actions.map((a) => [a.code, a]));
  const labels = codes.map((code) => {
    const action = byCode.get(code);
    return action ? holdemActionLabel(action) : code;
  });

  interface Agg {
    weight: number;
    hands: number;
    freqW: number[];
    freqPlain: number[];
    evW: number[];
    evWeight: number[];
  }
  const classes = new Map<string, Agg>();
  const byCombo = new Map<string, ComboRow>();
  const took = Array<number>(nActions).fill(0);
  let combos = 0;
  let hasEv = false;

  for (let i = 0; i < n; i++) {
    const c1 = r.hands.slice(i * 4, i * 4 + 2);
    const c2 = r.hands.slice(i * 4 + 2, i * 4 + 4);
    const weight = r.weight[i] * r.weight_unit;
    const cls = handClassOf(c1, c2);
    let agg = classes.get(cls);
    if (!agg) {
      agg = {
        weight: 0,
        hands: 0,
        freqW: Array<number>(nActions).fill(0),
        freqPlain: Array<number>(nActions).fill(0),
        evW: Array<number>(nActions).fill(0),
        evWeight: Array<number>(nActions).fill(0),
      };
      classes.set(cls, agg);
    }
    agg.weight += weight;
    agg.hands += 1;
    combos += weight;

    const row: ComboRow["actions"] = {};
    let handEv = 0;
    let handEvKnown = r.ev != null;
    for (let k = 0; k < nActions; k++) {
      const freq = r.frequency[k][i] * r.frequency_unit;
      const ev = r.ev?.[k]?.[i] ?? null;
      agg.freqW[k] += weight * freq;
      agg.freqPlain[k] += freq;
      took[k] += weight * freq;
      if (ev != null) {
        hasEv = true;
        // Each action has its own denominator: a hand can carry an EV for one
        // action and none for another.
        agg.evW[k] += weight * ev;
        agg.evWeight[k] += weight;
        handEv += freq * ev;
      } else if (freq > 0) {
        handEvKnown = false;
      }
      row[labels[k]] = { freq, ev, evLoss: null };
    }
    const key = comboKey(c1, c2);
    byCombo.set(key, {
      key,
      weight,
      equity: null,
      ev: handEvKnown ? handEv : null,
      matchups: null,
      actions: row,
    });
  }

  const dead = new Set(board);
  const grid: HandCellData[] = [];
  const summary: HandCellData[] = [];
  const reachByHand = new Map<string, number>();
  for (const [cls, agg] of classes) {
    const live = expandHandCombos(cls).filter(([a, b]) => !dead.has(a) && !dead.has(b)).length;
    if (live > 0) reachByHand.set(cls, Math.min(1, agg.weight / live));
    const cell: Record<string, number> = {};
    const scaled: Record<string, number> = {};
    const evs: Record<string, number> = {};
    for (let k = 0; k < nActions; k++) {
      cell[labels[k]] = agg.weight > 0 ? agg.freqW[k] / agg.weight : agg.freqPlain[k] / agg.hands;
      scaled[labels[k]] = agg.freqW[k] / combosForHand(cls);
      if (agg.evWeight[k] > 0) evs[labels[k]] = agg.evW[k] / agg.evWeight[k];
    }
    grid.push({ hand: cls, actions: cell, evs });
    summary.push({ hand: cls, actions: scaled, evs });
  }

  return {
    codes,
    labels,
    grid,
    summary,
    reachByHand,
    comboDetail: { actor: "oop", actions: labels, byCombo },
    combos,
    totals: codes.map((code, k) => ({
      code,
      label: labels[k],
      frequency: combos > 0 ? took[k] / combos : 0,
      combos: took[k],
    })),
    hasEv,
  };
}

/** The hand class a view opens its breakdown on: the one the range holds most
 *  of, so the panel is never empty. Null for an empty range. */
export function heaviestClass(view: HoldemView): string | null {
  let best: string | null = null;
  let most = -1;
  for (const cell of view.grid) {
    const weight = (view.reachByHand.get(cell.hand) ?? 0) * combosForHand(cell.hand);
    if (weight > most) {
      most = weight;
      best = cell.hand;
    }
  }
  return best;
}
