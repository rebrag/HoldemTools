// src/lib/plo/range.ts
//
// The whole range of the seat to act at one decision, and the strategy of any
// part of it a search picks out.
//
// The document is ours (`engine spot --response range`; POST
// api/plo/solutions/range): every hand with weight, in columns - its weight,
// how often it takes each action, each action's EV, and what the hand is on
// the board as one packed number. GTO Wizard has no such response: their
// server evaluates a search on each request. A published solve of ours has no
// artifact left to ask, so the page is sent the range once per decision and
// answers every search from it, exactly and at once.
//
// `searchSolutions` is the engine's own strategy response (`solution()` in
// engine/src/io/spot.cpp) computed over the hands a search matched: the same
// sums, the same weight floor, the same order. e2e/plo-hand-search.spec.ts
// holds it to that - with a search that matches every hand it must give back
// the strategy document the API served.
//
// Pure, like spot.ts: a spec loads it without the API client.
import type { ClassLayout, HandPredicate } from "./handSearch";
import { writeCards } from "./handSearch";
import { rankKey, type HandOrder } from "./handOrder";
import type { ActionSolution, SolutionHand, SpotGame, SpotPlayer } from "./spot";

/** POST api/plo/solutions/range, as `engine spot` wrote it. */
export interface RangeResponse {
  range: {
    player: SpotPlayer;
    /** The actions' codes, in the order of `frequency` and `ev`. */
    actions: string[];
    num_hands: number;
    /** Characters a hand: 8 for four cards. */
    hand_chars: number;
    /** Every hand's cards, end to end: "AhKh7d2cAhKh7d2d..." */
    hands: string;
    weight_unit: number;
    weight: number[];
    frequency_unit: number;
    /** Per action, per hand. */
    frequency: number[][];
    /** Per action, per hand, in display units; null for a hand whose EV the
     *  solve does not show, and null altogether where it kept none. */
    ev: (number | null)[][] | null;
    /** What each hand is on the board. Null off the board (never, for PLO). */
    classes: (ClassLayout & { values: number[] }) | null;
  };
  game: SpotGame;
}

/** The document in typed columns, ready to be searched many times. */
export interface DecodedRange {
  hands: number;
  /** Every hand's cards, eight characters a hand. */
  names: string;
  ranks: Uint8Array;
  suits: Uint8Array;
  weight: Float64Array;
  actions: string[];
  frequency: Float32Array[];
  /** NaN where the document had null. */
  ev: Float32Array[] | null;
  classes: Uint32Array | null;
  layout: ClassLayout | null;
}

const HAND_CHARS = 8;

/** Throws on a document this page cannot read (a hold'em one, a cut one). */
export function decodeRange(doc: RangeResponse): DecodedRange {
  const r = doc.range;
  const n = r.num_hands;
  if (r.hand_chars !== HAND_CHARS && n > 0) throw new Error("The range is not one of four-card hands.");
  if (r.hands.length !== n * HAND_CHARS || r.weight.length !== n) throw new Error("The range document is incomplete.");
  const ranks = new Uint8Array(n * 4);
  const suits = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) writeCards(r.hands, i * HAND_CHARS, ranks, suits, i * 4);
  const weight = new Float64Array(n);
  for (let i = 0; i < n; i++) weight[i] = r.weight[i] * r.weight_unit;
  const column = (values: (number | null)[], unit: number) => {
    if (values.length !== n) throw new Error("The range document is incomplete.");
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const v = values[i];
      out[i] = v === null ? NaN : v * unit;
    }
    return out;
  };
  const classes = r.classes ? Uint32Array.from(r.classes.values) : null;
  if (classes && classes.length !== n) throw new Error("The range document is incomplete.");
  let layout: ClassLayout | null = null;
  if (r.classes) {
    const { values: _values, ...rest } = r.classes;
    void _values;
    layout = rest;
  }
  return {
    hands: n,
    names: r.hands,
    ranks,
    suits,
    weight,
    actions: r.actions,
    frequency: r.frequency.map((f) => column(f, r.frequency_unit)),
    ev: r.ev ? r.ev.map((e) => column(e, 1)) : null,
    classes,
    layout,
  };
}

export interface SearchResult {
  /** Each action over the hands the search matched: `filtered_*` are the
   *  match's, the rest is the whole range's, as in their response. */
  actions: ActionSolution[];
  /** Their `combo_stats`: the whole range, the match, and its share. */
  stats: { total_combos: number; filtered_combos: number; filtered_combos_ratio: number };
  /** Hands of the range the search matched, whatever their weight. */
  matched: number;
}

export interface SearchOptions {
  /** Hands listed an action. */
  limit: number;
  /** A hand lighter than this is counted and not listed. */
  weightFrom: number;
  /** The order the reader asked for (a column heading); without one, the
   *  engine's: best EV first, or most often where the solve kept no EVs. */
  order?: HandOrder | null;
}

/**
 * The strategy of the hands `matches` picks out of `range`; null matches
 * every hand. `base` is the strategy document's actions, which supply each
 * action's description and the whole range's numbers.
 */
export function searchSolutions(
  range: DecodedRange,
  matches: HandPredicate | null,
  base: ActionSolution[],
  { limit, weightFrom, order = null }: SearchOptions
): SearchResult {
  const n = range.hands;
  const hit = new Uint8Array(n);
  let matched = 0;
  let total = 0;
  let combos = 0;
  for (let i = 0; i < n; i++) {
    total += range.weight[i];
    if (matches && !matches(range.ranks, range.suits, i * 4, range.classes ? range.classes[i] : 0)) continue;
    hit[i] = 1;
    matched++;
    combos += range.weight[i];
  }

  const columnOf = new Map(range.actions.map((code, k) => [code, k]));
  const evs = range.ev;
  const actions = base.map((a): ActionSolution => {
    const k = columnOf.get(a.action.code);
    if (k === undefined) {
      return { ...a, filtered_frequency: 0, filtered_combos: 0, hands: [], total_hands_rows_count: 0 };
    }
    const frequency = range.frequency[k];
    let mass = 0;
    const rows: number[] = [];
    for (let i = 0; i < n; i++) {
      if (!hit[i]) continue;
      mass += range.weight[i] * frequency[i];
      if (range.weight[i] >= weightFrom && frequency[i] > 0) rows.push(i);
    }
    /** This action's EV for a hand less the best other action's; NaN where
     *  either is not known. */
    const diffOf = (i: number): number => {
      if (!evs || Number.isNaN(evs[k][i])) return NaN;
      let other = -Infinity;
      for (let j = 0; j < evs.length; j++) if (j !== k && evs[j][i] > other) other = evs[j][i];
      return other > -Infinity ? evs[k][i] - other : NaN;
    };
    // The engine's order: best EV first, a hand with no EV last, equal ones in
    // the range's order; most often first where the solve kept no EVs.
    if (evs) {
      const ev = evs[k];
      const known = (i: number) => (Number.isNaN(ev[i]) ? -Infinity : ev[i]);
      rows.sort((x, y) => known(y) - known(x) || x - y);
    } else {
      rows.sort((x, y) => frequency[y] - frequency[x] || range.weight[y] - range.weight[x] || x - y);
    }
    if (order && !((order.field === "ev" || order.field === "ev_diff") && !evs)) {
      // One number a hand, worked out once; then a stable sort over it, so
      // equal hands stay in the engine's order and a hand with no value in
      // the column is last whichever way the column runs.
      const value = new Float64Array(n);
      for (const i of rows) {
        value[i] =
          order.field === "hand"
            ? rankKey(range.ranks[i * 4], range.ranks[i * 4 + 1], range.ranks[i * 4 + 2], range.ranks[i * 4 + 3])
            : order.field === "frequency"
            ? frequency[i]
            : order.field === "weight"
            ? range.weight[i]
            : order.field === "ev"
            ? evs![k][i]
            : diffOf(i);
      }
      const sign = order.direction === "asc" ? 1 : -1;
      const at = new Int32Array(n);
      rows.forEach((i, r) => {
        at[i] = r;
      });
      rows.sort((x, y) => {
        const a = value[x];
        const b = value[y];
        const aNone = Number.isNaN(a);
        const bNone = Number.isNaN(b);
        if (aNone || bNone) return (aNone ? 1 : 0) - (bNone ? 1 : 0) || at[x] - at[y];
        return sign * (a - b) || at[x] - at[y];
      });
    }
    const listed: SolutionHand[] = [];
    for (let r = 0; r < rows.length && r < limit; r++) {
      const i = rows[r];
      let ev: number | null = null;
      let diff: number | null = null;
      if (evs && !Number.isNaN(evs[k][i])) {
        ev = evs[k][i];
        const d = diffOf(i);
        if (!Number.isNaN(d)) diff = d;
      }
      listed.push({
        hand: range.names.slice(i * HAND_CHARS, (i + 1) * HAND_CHARS),
        weight: range.weight[i],
        frequency: frequency[i],
        ev,
        ev_diff: diff,
      });
    }
    return {
      ...a,
      filtered_frequency: combos > 0 ? mass / combos : 0,
      filtered_combos: mass,
      hands: listed,
      total_hands_rows_count: rows.length,
    };
  });
  return {
    actions,
    stats: { total_combos: total, filtered_combos: combos, filtered_combos_ratio: total > 0 ? combos / total : 0 },
    matched,
  };
}
