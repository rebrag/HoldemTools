// src/lib/solver/multiwayHandSolve.ts
//
// A recorded hold'em hand that reached the flop with three or more players,
// as a flop solve: the draft the hand-history offer opens the tree panel on,
// and the upload it becomes. Pure and free of the API client, like
// ploHandSolve.ts beside it, so the specs load it alone.
//
// It is not the heads-up hand solve with a seat added. A heads-up hold'em
// hand is a board in the Solution Library, built by PioSOLVER or htsolver from
// one Pio text; three players have no Pio text and no library board. So this
// solve is described by the engine tree alone, is read a decision at a time on
// /solutions/multiway, and follows the rules a Pot-Limit Omaha hand's does:
//
//   - Money is in big blinds at 100 chips each. The viewer prints bb.
//   - Every seat keeps its OWN stack behind. Heads-up the shorter stack is all
//     either player can win; three-handed the two deeper stacks can still play
//     for more after the short one is all in, and the engine builds that side
//     pot.
//   - Sizes are typed for two groups, not per seat: the first seat to act
//     reads the "first to act" boxes and every other seat the other ones.
//     That is how the engine's tree takes them (its `oop` and `ip` keys), and
//     the modal says so.
//   - The tree starts small: one bet size a street and one raise after it.
//     Seats multiply a tree's size, and the time on screen was measured on
//     this tree. A size the hand actually used REPLACES the default.
//   - From four players it starts smaller still (defaultMultiwaySizes): the
//     flop and the turn are bet, nobody raises and the river is checked down.
//     That is the largest four-way tree whose deals fit the solver's time
//     (engine/docs/roadmap.md, M8g, "Four-way flops").
//   - Names and hole cards never leave the hand: the upload carries positions
//     and ranges, and the API lists the solve by its positions.
import {
  emptyStreetView,
  inspectTreeView,
  parseBoardCards,
  type TreeBuildingView,
  type TreeSeatView,
  type TreeStreet,
} from "@/components/treeBuildingView";
import { buildEngineTree, type EngineTree } from "./engineTree";
import { MULTIWAY_SMALL_TREE_SEATS, multiwaySeatsValid } from "./multiwaySeats";
import type { ObservedSize } from "./ploHandSolve";
import { bbText } from "./ploHandSolve";
import type { UploadGameTreeBody } from "./uploadGameTree";

/** Chips to the big blind in every solve of this kind. */
export const MULTIWAY_CHIP_SCALE = 100;

// The seats' names and order are both games' (multiwaySeats.ts).
export { MULTIWAY_MAX_SEATS, MULTIWAY_ORDER, MULTIWAY_SMALL_TREE_SEATS, multiwaySeatsValid } from "./multiwaySeats";

export interface MultiwaySeatDraft {
  /** The seat's position, one of MULTIWAY_ORDER. */
  position: string;
  /** Behind when the flop was dealt, in big blinds, as typed. */
  stack: string;
  /** 169-class weights. */
  range: Record<string, number>;
}

export interface MultiwayDraft {
  /** Who saw the flop, first to act first. */
  seats: MultiwaySeatDraft[];
  /** The flop as typed ("Ks 7d 2c"). */
  board: string;
  /** The pot when the flop was dealt, in big blinds, as typed. */
  pot: string;
  /** The first seat's sizes, and the sizes every other seat plays. */
  first: TreeSeatView;
  others: TreeSeatView;
  /** % of the stack at which a bet becomes a jam, as typed. */
  allinThresholdPct: string;
  /** "Add all-in only if less than this % of the pot", as typed. */
  addAllinCapPct: string;
  /** Raises allowed after a street's opening bet, as typed. */
  raisesAfterBet: string;
}

/** One bet size a street and one raise size, for both groups. Half the pot on
 *  the flop and two thirds on the turn and the river: the tree the solve
 *  settings on screen were measured on. The first seat leads with the same
 *  size into a player who bet the street before. */
const DEFAULT_BETS: Record<TreeStreet, string> = { flop: "50", turn: "66", river: "66" };
const DEFAULT_RAISE = "100";
export const MULTIWAY_DEFAULT_RAISES_AFTER_BET = "1";

/** The streets the default tree of `seats` players has a bet size for: from
 *  four players the river is checked down (MULTIWAY_SMALL_TREE_SEATS). */
const defaultBetStreets = (seats: number): readonly TreeStreet[] =>
  seats >= MULTIWAY_SMALL_TREE_SEATS ? ["flop", "turn"] : ["flop", "turn", "river"];

/** How many raises after a bet the default tree of `seats` players allows.
 *  None from four: hold'em deals a four-way tree with a flop raise in it at
 *  about 200,000 deals a second against 440,000 without, so the raise is
 *  what does not fit the time. The raise boxes keep their size for whoever
 *  turns one on. */
export const multiwayDefaultRaisesAfterBet = (seats: number): string =>
  seats >= MULTIWAY_SMALL_TREE_SEATS ? "0" : MULTIWAY_DEFAULT_RAISES_AFTER_BET;

/** The sizes a tree of `seats` players opens on. A street the default does
 *  not bet has empty boxes: everybody checks it, and filling a box in puts
 *  it back in the tree. */
export function defaultMultiwaySizes(seats: number = 3): { first: TreeSeatView; others: TreeSeatView } {
  const bet = defaultBetStreets(seats);
  const seat = (lead: boolean): TreeSeatView => {
    const street = (s: TreeStreet) =>
      bet.includes(s)
        ? {
            ...emptyStreetView(),
            bet: DEFAULT_BETS[s],
            raise: DEFAULT_RAISE,
            donk: lead && s !== "flop" ? DEFAULT_BETS[s] : "",
          }
        : { ...emptyStreetView(), bet: "", raise: "", donk: "" };
    return { flop: street("flop"), turn: street("turn"), river: street("river") };
  };
  return { first: seat(true), others: seat(false) };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The default sizes with the hand's own written in. `role` "oop" is the
 *  first seat to act and "ip" every other one; where two of the others bet a
 *  street, the first of them to do it is the size kept. A size replaces a
 *  default and never adds a street: on one the default for `seats` players
 *  leaves unbet (the river, from four), what the hand did there is left out,
 *  so a recorded hand is never a bigger tree than the one that was measured. */
export function multiwaySizesFromHand(
  observed: ObservedSize[],
  seats: number = 3
): { first: TreeSeatView; others: TreeSeatView } {
  const sizes = defaultMultiwaySizes(seats);
  const bet = defaultBetStreets(seats);
  for (const size of observed) {
    if (!bet.includes(size.street)) continue;
    const boxes = (size.role === "oop" ? sizes.first : sizes.others)[size.street];
    if (size.kind === "raise") {
      boxes.raise = size.allIn ? "a" : String(clamp(Math.round(size.pct), 5, 400));
    } else {
      const pct = String(clamp(Math.round(size.pct), 5, 250));
      if (size.kind === "donk") boxes.donk = pct;
      else {
        // The first seat's lead mirrors its bet until the hand shows another.
        if (size.role === "oop" && size.street !== "flop" && boxes.donk === boxes.bet) boxes.donk = pct;
        boxes.bet = pct;
      }
    }
  }
  return sizes;
}

export interface MultiwayHandSpot {
  /** Who saw the flop, first to act first: position, what was behind in the
   *  hand's own money, and the range the seat starts on. */
  seats: { position: string; stackMoney: number; range: Record<string, number> }[];
  /** The flop as entered in the hand, or [] when it was not. */
  flopCards: string[];
  /** The pot when the flop was dealt, in the hand's own money. */
  potMoney: number;
  bigBlind: number;
  observed: ObservedSize[];
}

/** The draft the offer opens on. */
export function multiwayDraftFromHand(spot: MultiwayHandSpot): MultiwayDraft {
  const sizes = multiwaySizesFromHand(spot.observed, spot.seats.length);
  return {
    seats: spot.seats.map((s) => ({
      position: s.position,
      stack: bbText(s.stackMoney, spot.bigBlind),
      range: s.range,
    })),
    board: spot.flopCards.join(" "),
    pot: bbText(spot.potMoney, spot.bigBlind),
    first: sizes.first,
    others: sizes.others,
    allinThresholdPct: "67",
    addAllinCapPct: "250",
    raisesAfterBet: multiwayDefaultRaisesAfterBet(spot.seats.length),
  };
}

/* ---------- the tree panel's view of a draft ---------- */

/** The draft as the shared tree panel edits it. The panel has one stack box,
 *  which this kind of tree has no use for (the modal draws one per seat), and
 *  its raise cap and aggressor controls stay hidden. */
export function multiwayView(draft: MultiwayDraft): TreeBuildingView {
  const last = draft.seats.length - 1;
  return {
    oopRange: draft.seats[0]?.range ?? {},
    midRanges: draft.seats.slice(1, last).map((s) => s.range),
    ipRange: draft.seats[last]?.range ?? {},
    board: draft.board,
    pot: draft.pot,
    effectiveStacks: "",
    allinThresholdPct: draft.allinThresholdPct,
    addAllinCapPct: draft.addAllinCapPct,
    maxRaises: "",
    preflopAggressor: "none",
    betStructureOnly: false,
    oop: draft.first,
    ip: draft.others,
  };
}

/** The draft with the panel's edits taken back in. The seats themselves
 *  (who, and how many) are the hand's and cannot change there. */
export function withMultiwayView(draft: MultiwayDraft, view: TreeBuildingView): MultiwayDraft {
  const last = draft.seats.length - 1;
  const mids = view.midRanges ?? [];
  return {
    ...draft,
    seats: draft.seats.map((s, i) => ({
      ...s,
      range: i === 0 ? view.oopRange : i === last ? view.ipRange : (mids[i - 1] ?? s.range),
    })),
    board: view.board,
    pot: view.pot,
    first: view.oop,
    others: view.ip,
    allinThresholdPct: view.allinThresholdPct,
    addAllinCapPct: view.addAllinCapPct,
  };
}

/* ---------- validation and the upload ---------- */

const MONEY_RE = /^\d+(\.\d+)?$/;

/** Typed big blinds as whole chips, or null when the text is not an amount. */
const chipsOf = (text: string): number | null => {
  const t = text.trim();
  if (!MONEY_RE.test(t)) return null;
  const chips = Math.round(Number(t) * MULTIWAY_CHIP_SCALE);
  return Number.isFinite(chips) ? chips : null;
};

/** The form counts raises after a street's opening bet; the engine's
 *  `max_raises` counts every aggressive action, the bet included. */
export const multiwayEngineMaxRaises = (raisesAfterBet: number): number => raisesAfterBet + 1;

/** Raises after a bet a tree of this kind may allow. Each one multiplies the
 *  tree, and three seats can already re-raise each other. */
export const MULTIWAY_RAISE_CHOICES: readonly string[] = ["0", "1", "2", "3"];

/** What stops this draft from being queued, in the user's terms, or null.
 *  `names` is what the form calls the seats, in acting order, where that is
 *  not their positions (/solver's player numbers). `maxBoardCards` is the
 *  board the form has: a recorded hand's tree is its flop and nothing else
 *  (3, the default), while /solver's board has a river's five slots and the
 *  tree starts wherever the cards stop (5). Whether the solver can start a
 *  tree of three there is not this function's to say: that is the running
 *  system's answer, which the page asks before it asks this. */
export function multiwayDraftBlocker(
  draft: MultiwayDraft,
  names?: readonly string[],
  maxBoardCards: 3 | 5 = 3
): string | null {
  if (!multiwaySeatsValid(draft.seats.map((s) => s.position))) {
    return "The seats are not three to nine positions in acting order.";
  }
  const cards = parseBoardCards(draft.board);
  // Different cards, and nothing typed beside them.
  const whole =
    new Set(cards).size === cards.length && draft.board.replace(/[^a-zA-Z0-9]/g, "").length === cards.length * 2;
  if (maxBoardCards === 3) {
    if (cards.length !== 3 || !whole) return "Enter the three flop cards.";
  } else if (cards.length < 3 || cards.length > maxBoardCards || !whole) {
    return "Enter the board: three cards for a flop, four for a turn, five for a river.";
  }
  const pot = chipsOf(draft.pot);
  if (pot == null || pot <= 0) return "The pot must be more than zero.";
  let canAct = 0;
  for (const [i, seat] of draft.seats.entries()) {
    const name = names?.[i] ?? seat.position;
    const stack = chipsOf(seat.stack);
    if (stack == null) return `${name}'s stack is not an amount.`;
    if (stack > 0) canAct += 1;
    if (!Object.values(seat.range).some((w) => w > 0)) return `${name} has no hands in its range.`;
  }
  if (canAct < 2) return "At least two players need chips behind for there to be anything to solve.";

  // An empty box is not a problem: a street nobody has a size for is checked
  // through, and the engine builds that tree.
  const issues = inspectTreeView(multiwayView(draft));
  if (issues.badSizes.length > 0) return "A bet size is not a percent of the pot.";
  const threshold = Number(draft.allinThresholdPct);
  if (!(threshold > 0 && threshold <= 150)) return "The all-in threshold is a percent of the stack, up to 150.";
  const cap = Number(draft.addAllinCapPct);
  if (!(draft.addAllinCapPct.trim() !== "" && cap >= 0 && cap <= 10000)) {
    return "The all-in cap is a percent of the pot.";
  }
  if (!MULTIWAY_RAISE_CHOICES.includes(draft.raisesAfterBet)) return "Pick how many raises a street allows.";
  return null;
}

/** The engine tree for a draft. Throws a readable Error when the draft is not
 *  a spot (multiwayDraftBlocker says the same thing first). The tree starts on
 *  the street the board says, with sizing for that street and those after it
 *  (buildEngineTree); `maxBoardCards` is the blocker's. */
export function multiwayEngineTree(draft: MultiwayDraft, maxBoardCards: 3 | 5 = 3): EngineTree {
  const blocker = multiwayDraftBlocker(draft, undefined, maxBoardCards);
  if (blocker) throw new Error(blocker);
  const seatStreets = (view: TreeSeatView, isFirst: boolean) => {
    const street = (s: TreeStreet) => ({
      bet: view[s].bet,
      raise: view[s].raise,
      donk: isFirst ? view[s].donk : "",
      addAllin: view[s].addAllin,
      noThreeBet: false,
    });
    return { flop: street("flop"), turn: street("turn"), river: street("river") };
  };
  return buildEngineTree({
    board: parseBoardCards(draft.board),
    potChips: chipsOf(draft.pot)!,
    chipScale: MULTIWAY_CHIP_SCALE,
    players: draft.seats.map((s) => ({ seat: s.position, stackChips: chipsOf(s.stack)!, range: s.range })),
    sizes: { oop: seatStreets(draft.first, true), ip: seatStreets(draft.others, false) },
    allinThreshold: Number(draft.allinThresholdPct) / 100,
    maxRaises: multiwayEngineMaxRaises(Number(draft.raisesAfterBet)),
    // The flop's first-in is an ordinary bet for whoever makes it.
    preflopAggressor: "none",
    // The all-in is a flag under a pot-ratio cap rather than one more size in
    // each list; no merging of nearby sizes, which is PioViewer's own rule.
    pioRules: { addAllinMaxPotRatio: Number(draft.addAllinCapPct) / 100, mergeSimilarPct: 0 },
  });
}

export interface MultiwayUpload {
  engineTree: EngineTree;
  body: UploadGameTreeBody;
}

/**
 * The upload for a hand's draft. It has to state its kind: a tree of three
 * players is taken from a recorded hand only, and an upload that stated none
 * would be read as the shared kind. `folder`, `line`, `actingPos` and
 * `alivePositions` are empty because the API derives them from the tree, and
 * there is no Pio text because PioSOLVER builds heads-up trees only. No seat
 * metadata: the players' names and cards stay with the hand.
 */
export function buildMultiwayHandUpload(
  draft: MultiwayDraft,
  hand: { handHistoryId: number | null; bigBlind: number }
): MultiwayUpload {
  const engineTree = multiwayEngineTree(draft);
  return {
    engineTree,
    body: {
      kind: "handHistory",
      folder: "",
      line: [],
      actingPos: "",
      isICM: false,
      text: "",
      alivePositions: [],
      engineTree,
      handHistoryId: hand.handHistoryId,
      bigBlind: hand.bigBlind,
    },
  };
}
