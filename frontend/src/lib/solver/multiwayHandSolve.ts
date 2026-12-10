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
import type { ObservedSize } from "./ploHandSolve";
import { bbText } from "./ploHandSolve";
import type { UploadGameTreeBody } from "./uploadGameTree";

/** Chips to the big blind in every solve of this kind. */
export const MULTIWAY_CHIP_SCALE = 100;

/**
 * Every seat a table of up to nine has, in the order they act after the flop.
 * The API holds a tree's seat labels to this list, distinct and ascending
 * (GameTreeCoordinates.MultiwayOrder). The recorder calls the seat between
 * UTG1 and the lojack MP and the sims call it UTG2; both are in it.
 */
export const MULTIWAY_ORDER: readonly string[] = [
  "SB",
  "BB",
  "UTG",
  "UTG1",
  "UTG2",
  "MP",
  "LJ",
  "HJ",
  "CO",
  "BTN",
];

/** The most seats a tree of this kind may hold (the engine's own ceiling).
 *  How many the running solver takes is the capabilities response's to say. */
export const MULTIWAY_MAX_SEATS = 9;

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

export function defaultMultiwaySizes(): { first: TreeSeatView; others: TreeSeatView } {
  const seat = (lead: boolean): TreeSeatView => {
    const street = (s: TreeStreet) => ({
      ...emptyStreetView(),
      bet: DEFAULT_BETS[s],
      raise: DEFAULT_RAISE,
      donk: lead && s !== "flop" ? DEFAULT_BETS[s] : "",
    });
    return { flop: street("flop"), turn: street("turn"), river: street("river") };
  };
  return { first: seat(true), others: seat(false) };
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The default sizes with the hand's own written in. `role` "oop" is the
 *  first seat to act and "ip" every other one; where two of the others bet a
 *  street, the first of them to do it is the size kept. */
export function multiwaySizesFromHand(observed: ObservedSize[]): { first: TreeSeatView; others: TreeSeatView } {
  const sizes = defaultMultiwaySizes();
  for (const size of observed) {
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
  const sizes = multiwaySizesFromHand(spot.observed);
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
    raisesAfterBet: MULTIWAY_DEFAULT_RAISES_AFTER_BET,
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

/** Whether the seats are ones the API will take: three to nine, each a known
 *  position, in acting order with none twice. */
export function multiwaySeatsValid(positions: string[]): boolean {
  if (positions.length < 3 || positions.length > MULTIWAY_MAX_SEATS) return false;
  let before = -1;
  for (const p of positions) {
    const at = MULTIWAY_ORDER.indexOf(p);
    if (at <= before) return false;
    before = at;
  }
  return true;
}

/** What stops this draft from being queued, in the user's terms, or null. */
export function multiwayDraftBlocker(draft: MultiwayDraft): string | null {
  if (!multiwaySeatsValid(draft.seats.map((s) => s.position))) {
    return "The seats are not three to nine positions in acting order.";
  }
  const cards = parseBoardCards(draft.board);
  if (cards.length !== 3 || new Set(cards).size !== 3 || draft.board.replace(/[^a-zA-Z0-9]/g, "").length !== 6) {
    return "Enter the three flop cards.";
  }
  const pot = chipsOf(draft.pot);
  if (pot == null || pot <= 0) return "The pot must be more than zero.";
  let canAct = 0;
  for (const seat of draft.seats) {
    const stack = chipsOf(seat.stack);
    if (stack == null) return `${seat.position}'s stack is not an amount.`;
    if (stack > 0) canAct += 1;
    if (!Object.values(seat.range).some((w) => w > 0)) return `${seat.position} has no hands in its range.`;
  }
  if (canAct < 2) return "At least two players need chips behind for there to be anything to solve.";

  const issues = inspectTreeView(multiwayView(draft), { requireLeadSizePerStreet: false });
  if (issues.badSizes.length > 0) return "A bet size is not a percent of the pot.";
  // Somebody has to be able to bet each street. The first seat's lead box is
  // only ever a bet into a previous aggressor, so it does not count.
  for (const street of ["flop", "turn", "river"] as const) {
    if (!draft.first[street].bet.trim() && !draft.others[street].bet.trim()) {
      return `Nobody has a bet size on the ${street}.`;
    }
  }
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
 *  a spot (multiwayDraftBlocker says the same thing first). */
export function multiwayEngineTree(draft: MultiwayDraft): EngineTree {
  const blocker = multiwayDraftBlocker(draft);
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
