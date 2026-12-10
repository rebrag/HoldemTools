// src/lib/plo/spot.ts
//
// One decision of a solved spot, as api/plo serves it - which is as
// GTO Wizard's API serves it (docs/reference/gtowizard-api/): the same field
// names, the same action codes, the same three documents. The documents are
// `engine spot`'s own output, so the types below describe engine/src/io/spot.cpp
// and engine/README.md says which fields are theirs and which are ours under
// their names.
//
// Pure: no API client and no React here, so the specs can import it.

/* ───────────────────────────── the documents ───────────────────────────── */

/** The action object every response shares. Amounts are in display units
 *  (big blinds), written by the engine as short decimals. */
export interface SpotAction {
  /** F, X, C or R<street total>: the key the three responses join on. */
  code: string;
  type: "FOLD" | "CHECK" | "CALL" | "RAISE" | string;
  position: string;
  betsize: string;
  /** The bet or raise as a fraction of the pot; null for a fold, check or call. */
  betsize_by_pot: string | null;
  allin: boolean;
  is_hand_end: boolean;
  is_showdown: boolean;
  next_street: boolean;
  display_name: string;
  next_position: string | null;
}

export interface SpotPlayer {
  position: string;
  stack: string;
  current_stack: string;
  chips_on_table: string;
  is_active: boolean;
  is_folded: boolean;
  relative_postflop_position: string;
}

export interface SpotGame {
  players: SpotPlayer[];
  current_street: { type: string; start_pot: string; end_pot: string };
  pot: string;
  pot_odds: string;
  active_position: string;
  board: string;
  bet_display_name: string;
}

export interface NextActionsResponse {
  next_actions: {
    game: SpotGame;
    available_actions: {
      action: SpotAction;
      frequency: number | null;
      is_solution_end: boolean;
      next_position: string | null;
    }[];
  };
}

export interface SolutionHand {
  hand: string;
  weight: number;
  frequency: number;
  /** On a sampled solve (a flop) this is the hand's GROUP's: the solve keeps
   *  a strategy and an average value per group of similar hands, so every
   *  hand of a group shows the same number. Null where it kept none - a flop
   *  solved before 2026-12-08, or a group too few sampled deals reached. */
  ev: number | null;
  ev_diff: number | null;
}

export interface ActionSolution {
  action: SpotAction;
  overall_frequency: number;
  filtered_frequency: number;
  total_combos: number;
  filtered_combos: number;
  hands: SolutionHand[];
  /** Rows there are for this action, of which `hands` is the first `limit`. */
  total_hands_rows_count: number;
}

export interface SolutionResponse {
  action_solutions: ActionSolution[];
  combo_stats: { total_combos: number; filtered_combos: number; filtered_combos_ratio: number };
  game: SpotGame;
}

export interface ReportRow {
  name: string;
  filter_syntax: string;
  num_combos: number;
  range_ratio: number;
  actions_frequencies: { action: string; frequency: number }[];
}

/**
 * A row of a category tree: the part of the range whose hands ARE this on the
 * board (a set, top pair, a flush draw), how it plays, and the rows under it.
 * Their `hand_categories` row, plus one field of ours: `hands_by_action`, the
 * category's own top hands under each action, in the order and with the rows
 * of the strategy document. That list is what makes a category a filter - the
 * page shows it where the whole range's was, with no second request.
 */
export interface HandCategory extends ReportRow {
  has_subcategories: boolean;
  subcategories: HandCategory[];
  hands_by_action: { action: string; hands: SolutionHand[]; total_hands_rows_count: number }[];
}

export interface EvDiffStats {
  data_points: { min_value: number; max_value: number; height_ratio: number }[];
  total_min: number;
  total_max: number;
}

export interface PlayerReport {
  player: SpotPlayer;
  num_combos: number;
  /** Null where the solve kept no EVs (a hand's `ev` says when); `ev_data`
   *  is then empty. */
  ev: number | null;
  /** Empty for a seat that is not the one to act. */
  single_cards: ReportRow[];
  /** The acting seat's range by made hand, strongest first: a partition of
   *  it. Absent on a solve published before the engine grouped hands
   *  (2026-12-08), and for the seat that is not to act. */
  hand_categories?: HandCategory[];
  /** Ours: the same range by what it is drawing to. Flop and turn only, and
   *  the rows overlap (a hand with both draws is in three). */
  draw_categories?: HandCategory[];
  ev_data: { hand: string; ev: number; percentile: number }[];
  ev_diff_stats: EvDiffStats | null;
}

export interface PlayersResponse {
  players_report: PlayerReport[];
  game: SpotGame;
}

/**
 * A row of GET api/plo/solves: one solved spot, from its artifact's metadata.
 *
 * There are two kinds of row and they differ only at the edges. A solve queued
 * from /solver is the caller's own: its id is the job's, and it carries the
 * name they typed and what the solve was aiming for. An artifact in a
 * developer's local directory has a file size instead, and its id is the file
 * stem.
 */
export interface PloSolve {
  id: string;
  game: string;
  board: string;
  pot: string;
  /** A seat solved with a range preset has `preset` in place of `range`:
   *  its range is tens of thousands of hands, so the row names it. */
  players: {
    position: string;
    stack?: string;
    range?: string;
    preset?: { id?: string | null; name?: string | null };
    num_hands?: number;
  }[];
  iterations: number;
  exploitable_pct_pot: number | null;
  decision_node_count: number | null;
  engine_build: string | null;
  solved_at: string;
  /** Local artifacts only. */
  size_bytes?: number;
  /** Solves from /solver only: the name its author gave it. */
  label?: string | null;
  /** "solver" for a solve queued from /solver, "handHistory" for one queued
   *  from a recorded hand; absent for a local artifact. */
  source?: string;
  /** A recorded hand's solve: the hand it is of, when the hand was saved
   *  before the solve was queued. Only its owner is ever sent this row. */
  hand_history_id?: number | null;
  /** The accuracy the solve was aiming for, percent of the pot. */
  target_exploitable_pct?: number | null;
  /** False when the solve ran out of time before reaching that target. The
   *  result is still the solver's best strategy; it is labelled, not hidden. */
  converged?: boolean | null;
  /** A solve on the sampled core (a flop): the deals it ran, where it was
   *  asked for more and stopped on its time budget first, and the hand groups
   *  it was solved over. It has no accuracy to show, and this says why. Its
   *  EVs, where it has them, are each group's average (SolutionHand.ev). */
  sampled?: {
    deals: number;
    requested_deals?: number;
    abstraction?: string;
    /** "budget" (its deals), "time_budget", or another engine reason. */
    stopped_reason?: string;
  } | null;
}

/** "1 billion", "812.4 million", "40,000". */
export function dealCount(n: number): string {
  if (n >= 1e9) return `${Number((n / 1e9).toFixed(2))} billion`;
  if (n >= 1e6) return `${Number((n / 1e6).toFixed(1))} million`;
  return Math.round(n).toLocaleString("en-US");
}

/** How a sampled solve was solved, as a sentence; null for an exact one. */
export function sampledText(solve: PloSolve): string | null {
  const s = solve.sampled;
  if (!s) return null;
  const ran =
    s.stopped_reason === "time_budget" && s.requested_deals && s.requested_deals > s.deals
      ? `Stopped at its time limit after ${dealCount(s.deals)} of ${dealCount(s.requested_deals)} sampled deals`
      : `Solved on ${dealCount(s.deals)} sampled deals`;
  return `${ran}, with similar hands grouped. Its accuracy is not measured.`;
}

/** What a solve is called in a list: its author's name for it (for a recorded
 *  hand, the two seats, which the API writes), else its id (a file stem says
 *  something; a queued solve's id is a GUID and does not). */
export const solveName = (solve: PloSolve): string =>
  solve.label?.trim() ||
  (solve.source === "solver" ? "Custom solve" : solve.source === "handHistory" ? "Recorded hand" : solve.id);

/** Whether a solve was queued from a recorded hand. */
export const isHandSolve = (solve: PloSolve): boolean => solve.source === "handHistory";

/** A solve that stopped short of its target, as a sentence; null otherwise. */
export function stoppedEarlyText(solve: PloSolve): string | null {
  if (solve.converged !== false) return null;
  const target = solve.target_exploitable_pct;
  return target != null
    ? `Stopped early: the target was ${Number(target.toFixed(3))}% of the pot.`
    : "Stopped early, before reaching its accuracy target.";
}

/* ───────────────────────────── the address ─────────────────────────────── */

/** A spot is addressed by its line, not an id: the solve, one dash-joined
 *  string of action codes per street, and the board once a line crosses a
 *  deal - the solve's own cards with the dealt one after them, as GTO Wizard's
 *  client sends it. The keys are the request's own field names. */
export interface SpotAddress {
  solve: string;
  flop_actions: string;
  turn_actions: string;
  river_actions: string;
  board: string;
}

export type StreetKey = "flop_actions" | "turn_actions" | "river_actions";
const STREET_KEYS: StreetKey[] = ["flop_actions", "turn_actions", "river_actions"];

export const rootAddress = (solve: string): SpotAddress => ({
  solve,
  flop_actions: "",
  turn_actions: "",
  river_actions: "",
  board: "",
});

/** The request field a street's actions travel in. */
export function streetKey(streetType: string): StreetKey {
  const t = streetType.toUpperCase();
  return t === "FLOP" ? "flop_actions" : t === "TURN" ? "turn_actions" : "river_actions";
}

export const splitLine = (line: string): string[] => (line ? line.split("-") : []);

/** The cards a board names, in order: "AhKd7c4s" or "Ah Kd 7c 4s". */
export const boardCards = (board: string): string[] => board.match(/[2-9TJQKA][shdc]/g) ?? [];

/** A river solve's own board is five cards and a turn solve's four. It is what
 *  tells a card the line was dealt from one the solve started with. */
export const RIVER_BOARD_CARDS = 5;

/** What one step of a line is: an action a seat took, or a card that came. */
export type LineStep =
  | { kind: "action"; street: StreetKey; code: string }
  | { kind: "deal"; card: string };

/** The cards a line has been dealt, beyond the `ownCards` the solve started on. */
export const dealtCards = (address: SpotAddress, ownCards = RIVER_BOARD_CARDS): string[] =>
  boardCards(address.board).slice(ownCards);

/**
 * The line so far, in the order it happened: each street's actions, and after
 * them the card that opened the next street, when the line has one. A solve
 * that starts on the turn (`ownCards` 4) has its river card after the turn's
 * actions; one that starts on the river has no deal at all.
 */
export function lineSteps(address: SpotAddress, ownCards = RIVER_BOARD_CARDS): LineStep[] {
  const dealt = dealtCards(address, ownCards);
  const steps: LineStep[] = [];
  STREET_KEYS.forEach((street, i) => {
    for (const code of splitLine(address[street])) steps.push({ kind: "action", street, code });
    // The flop is three cards, so the card that follows street i is the board's (4 + i)th.
    const card = dealt[3 + i - ownCards];
    if (card) steps.push({ kind: "deal", card });
  });
  return steps;
}

/** The address one action further down, on the street being played. */
export function appendAction(address: SpotAddress, streetType: string, code: string): SpotAddress {
  const key = streetKey(streetType);
  return { ...address, [key]: address[key] ? `${address[key]}-${code}` : code };
}

/** The address after a card is dealt: the board so far (`ownBoard`, the
 *  solve's, until the line has one of its own) with the card after it. */
export function appendDeal(address: SpotAddress, ownBoard: string, card: string): SpotAddress {
  const sofar = boardCards(address.board).length > 0 ? boardCards(address.board) : boardCards(ownBoard);
  return { ...address, board: [...sofar, card].join("") };
}

/** The address after only the first `count` steps: 0 is the root. A card the
 *  shorter line was never dealt comes off the board with it, and a line with
 *  no deal left names no board at all (the solve's own is the API's default). */
export function truncateAddress(address: SpotAddress, count: number, ownCards = RIVER_BOARD_CARDS): SpotAddress {
  const steps = lineSteps(address, ownCards);
  if (count >= steps.length) return address;
  const next = rootAddress(address.solve);
  let deals = 0;
  for (const step of steps.slice(0, Math.max(0, count))) {
    if (step.kind === "deal") deals += 1;
    else next[step.street] = next[step.street] ? `${next[step.street]}-${step.code}` : step.code;
  }
  if (deals > 0) next.board = boardCards(address.board).slice(0, ownCards + deals).join("");
  return next;
}

/** Every address from the root to this one, in order; the last is `address`.
 *  The one just before a deal is a line waiting for its card, not a decision:
 *  it is in the trail so the strip can go back to it, and has no document. */
export function addressTrail(address: SpotAddress, ownCards = RIVER_BOARD_CARDS): SpotAddress[] {
  const total = lineSteps(address, ownCards).length;
  return Array.from({ length: total + 1 }, (_, n) => truncateAddress(address, n, ownCards));
}


export const addressKey = (a: SpotAddress): string =>
  [a.solve, a.flop_actions, a.turn_actions, a.river_actions, a.board].join("|");

const ADDRESS_PARAMS = ["solve", "flop_actions", "turn_actions", "river_actions", "board"] as const;

/** The address a URL names. Lines are kept only if they look like lines: the
 *  API refuses the rest, and a refusal is a worse page than the root. */
export function readAddress(params: URLSearchParams): SpotAddress {
  const line = (key: string) => {
    const value = params.get(key) ?? "";
    return /^([A-Za-z0-9.]+(-[A-Za-z0-9.]+)*)?$/.test(value) ? value : "";
  };
  return {
    solve: params.get("solve") ?? "",
    flop_actions: line("flop_actions"),
    turn_actions: line("turn_actions"),
    river_actions: line("river_actions"),
    board: /^[2-9TJQKAshdc]*$/.test(params.get("board") ?? "") ? (params.get("board") ?? "") : "",
  };
}

/** The address as URL parameters, empty fields left out. */
export function writeAddress(address: SpotAddress): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of ADDRESS_PARAMS) if (address[key]) params.set(key, address[key]);
  return params;
}

/* ───────────────────────────── reading a spot ──────────────────────────── */

const titleCase = (word: string): string => (word ? word[0].toUpperCase() + word.slice(1).toLowerCase() : word);

/** Trim a decimal string for display: "1.500" -> "1.5", "3.000" -> "3". */
export function trimAmount(value: string | number): string {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return String(value);
  return String(Math.round(n * 1000) / 1000);
}

export const percent = (fraction: number, digits = 1): string => `${(fraction * 100).toFixed(digits)}%`;

/** A number at fixed decimals that never prints a negative zero: an EV of
 *  -0.001 is "0.00", not "-0.00". */
export function fixed(value: number, digits = 2): string {
  const text = value.toFixed(digits);
  return Number(text) === 0 ? (0).toFixed(digits) : text;
}

/** The same, signed: "+0.66", "-0.66", "+0.00". */
export const signed = (value: number, digits = 2): string => {
  const text = fixed(value, digits);
  return text.startsWith("-") ? text : `+${text}`;
};

/** "Fold", "Check", "Call", "Bet 0.5", "Raise 2.5", "All-in 3". A bet or raise
 *  carries its street total, which is its code; a call carries no number,
 *  because its `betsize` is the total it matches, not what the caller adds
 *  (that is `toCall`, shown beside the pot). */
export function actionLabel(action: SpotAction): string {
  switch (action.type) {
    case "FOLD":
      return "Fold";
    case "CHECK":
      return "Check";
    case "CALL":
      return "Call";
    default:
      return `${action.allin ? "All-in" : titleCase(action.display_name)} ${trimAmount(action.betsize)}`;
  }
}

/** The size of a bet or raise as a share of the pot, or null when it has none. */
export function actionPotShare(action: SpotAction): string | null {
  if (action.betsize_by_pot == null) return null;
  const share = Number(action.betsize_by_pot);
  return Number.isFinite(share) ? `${Math.round(share * 100)}% pot` : null;
}

/**
 * The label the site's action palette knows this action by
 * (lib/solver/utils.ts getColorForAction), so a PLO bet is the colour the
 * same-sized hold'em bet is on /solutions.
 */
export function paletteLabel(action: SpotAction): string {
  if (action.type === "FOLD") return "Fold";
  if (action.type === "CHECK") return "Check";
  if (action.type === "CALL") return "Call";
  if (action.allin) return "ALLIN";
  const share = Number(action.betsize_by_pot);
  return Number.isFinite(share) && action.betsize_by_pot != null
    ? `Raise ${Math.round(share * 100)}%`
    : `Raise ${trimAmount(action.betsize)}bb`;
}

/** Can the line continue through this action? A hand that is over has nothing
 *  below it. An action that ends the street does: the next card, and then the
 *  street it opens. */
export function canFollow(action: SpotAction): boolean {
  return !action.is_hand_end;
}

/** Why an action cannot be followed, for its title; null when it can. */
export function whyNotFollow(action: SpotAction): string | null {
  if (action.is_hand_end) return action.is_showdown ? "Showdown: the hand is over" : "The hand is over";
  return null;
}

/** The street a board of this many cards is on. */
export function streetOfBoard(cards: number): "Flop" | "Turn" | "River" {
  return cards <= 3 ? "Flop" : cards === 4 ? "Turn" : "River";
}

/* ───────────────────────────── hand categories ─────────────────────────── */

/** Names that read better than their path's last word. */
const CATEGORY_LABELS: Record<string, string> = {
  high_card: "No Made Hand",
  two_pair_with_top_pair: "Top & Lower Pair",
  open_ended_straight_draw: "Open-Ended",
  gutshot_straight_draw: "Gutshot",
};

/** A category's name as a row shows it: "set/top_set" -> "Top Set". */
export function categoryLabel(name: string): string {
  const last = name.slice(name.lastIndexOf("/") + 1);
  return (
    CATEGORY_LABELS[last] ??
    last
      .split("_")
      .map((word) => (word ? word[0].toUpperCase() + word.slice(1) : word))
      .join(" ")
  );
}

export interface FlatCategory {
  row: HandCategory;
  /** 0 for a top row, 1 for a row under it. */
  depth: number;
  group: "made" | "draw";
  /** "Set" for a top row, "Set: Top Set" under it: what a search matches. */
  label: string;
}

/** Every category the report carries, parents before their children. */
export function flatCategories(report: PlayerReport | undefined | null): FlatCategory[] {
  const out: FlatCategory[] = [];
  const walk = (rows: HandCategory[], group: "made" | "draw", depth: number, parent: string) => {
    for (const row of rows) {
      const own = categoryLabel(row.name);
      out.push({ row, depth, group, label: parent ? `${parent}: ${own}` : own });
      walk(row.subcategories ?? [], group, depth + 1, own);
    }
  };
  walk(report?.hand_categories ?? [], "made", 0, "");
  walk(report?.draw_categories ?? [], "draw", 0, "");
  return out;
}

/** A search as a URL may carry it: an expression of the hand search
 *  (lib/plo/handSearch.ts), of which a category's `filter_syntax` is one, or
 *  nothing. Only its alphabet and length are held here; whether it reads is
 *  the search's to say, on the page. */
export const readFilter = (params: URLSearchParams): string | null => {
  const value = (params.get("filter") ?? "").trim();
  return /^[A-Za-z0-9=<>:!,()[\]$* ]{1,120}$/.test(value) ? value : null;
};

/**
 * The strategy narrowed to one category: each action's frequency and combos
 * are the category's (`filtered_*`, the fields their response has for this),
 * and its hands are the category's own listing. `category` null is a filter
 * nothing in the range matches here: every action is then empty, which is the
 * truthful answer to "how are my sets played" where there are none.
 */
export function filterSolutions(actions: ActionSolution[], category: HandCategory | null): ActionSolution[] {
  return actions.map((a) => {
    const frequency = category?.actions_frequencies.find((f) => f.action === a.action.code)?.frequency ?? 0;
    const listing = category?.hands_by_action.find((h) => h.action === a.action.code);
    return {
      ...a,
      filtered_frequency: frequency,
      filtered_combos: (category?.num_combos ?? 0) * frequency,
      hands: listing?.hands ?? [],
      total_hands_rows_count: listing?.total_hands_rows_count ?? 0,
    };
  });
}

/** The action a spot opens on: the one played most. */
export function mostPlayed(actions: ActionSolution[]): string | null {
  let best: ActionSolution | null = null;
  for (const a of actions) if (!best || a.overall_frequency > best.overall_frequency) best = a;
  return best ? best.action.code : null;
}

/** A four-card (or two-card) hand string as its cards: "AhKh7d2c" -> ["Ah", ...]. */
export function handCards(hand: string): string[] {
  const cards: string[] = [];
  for (let i = 0; i + 1 < hand.length; i += 2) cards.push(hand.slice(i, i + 2));
  return cards;
}

/** What the seat to act must put in to continue, from the two seats' chips. */
export function toCall(game: SpotGame): number {
  const active = game.players.find((p) => p.position === game.active_position);
  if (!active) return 0;
  const most = Math.max(...game.players.map((p) => Number(p.chips_on_table) || 0));
  return Math.max(0, most - (Number(active.chips_on_table) || 0));
}

/** "206.7K", "1.2M", "75": a combo count short enough for a column header. */
export function shortCount(n: number): string {
  if (!Number.isFinite(n)) return "-";
  if (n >= 1e6) return `${Number((n / 1e6).toFixed(1))}M`;
  if (n >= 1e4) return `${Number((n / 1e3).toFixed(1))}K`;
  return n.toLocaleString("en-US", { maximumFractionDigits: 1 });
}

/**
 * The table after `action` is taken at `game`: who has put what in, what is
 * left behind, and the pot. It is what the page draws while a line is waiting
 * for a card or for the solver - there is no document for that moment, and the
 * decision before it shows the chips as they stood BEFORE the call that ended
 * the street.
 *
 * A bet or raise carries its street total (`betsize`); a call matches the most
 * anyone has in. An action that ends the street or the hand sweeps the chips
 * into the middle, and nobody is to act.
 */
export function gameAfter(game: SpotGame, action: SpotAction): SpotGame {
  const most = Math.max(0, ...game.players.map((p) => Number(p.chips_on_table) || 0));
  const closes = action.next_street || action.is_hand_end;
  let added = 0;
  const players = game.players.map((p) => {
    let chips = Number(p.chips_on_table) || 0;
    let stack = Number(p.current_stack) || 0;
    let folded = p.is_folded;
    if (p.position === action.position) {
      const target =
        action.type === "CALL" ? most : action.type === "RAISE" ? Number(action.betsize) || chips : chips;
      const put = Math.max(0, Math.min(stack, target - chips));
      chips += put;
      stack -= put;
      added = put;
      if (action.type === "FOLD") folded = true;
    }
    return {
      ...p,
      chips_on_table: trimAmount(closes ? 0 : chips),
      current_stack: trimAmount(stack),
      is_folded: folded,
      is_active: !closes && p.position === action.next_position,
    };
  });
  return {
    ...game,
    players,
    pot: trimAmount((Number(game.pot) || 0) + added),
    pot_odds: "0",
    active_position: closes ? "" : (action.next_position ?? ""),
  };
}
