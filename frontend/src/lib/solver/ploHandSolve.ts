// src/lib/solver/ploHandSolve.ts
//
// A recorded Pot-Limit Omaha hand as a flop solve: the draft the hand-history
// offer opens PloTreeForm on, and the upload it becomes. Pure and free of the
// API client, like ploStandalone.ts beside it, so the specs load it alone.
//
// It is the /solver flop tree with the hand's own numbers in it, and it is
// deliberately not a different tree:
//
//   - Money is in big blinds at 100 chips each, as every PLO solve is. The
//     hold'em hand solve runs in the hand's own money because its viewer can
//     convert back; /solutions/plo prints bb and nothing else.
//   - One effective stack: the engine's heads-up PLO takes equal stacks, and
//     heads-up the shorter stack is all either player can win or lose.
//   - The sizes start from the form's flop defaults - the tree its solve time
//     was measured on - and a size the hand actually used REPLACES the nearest
//     default rather than joining the list. A recorded hand should not be a
//     bigger tree than the one the time on screen is about.
//   - The ranges are proxies by how each player entered the pot, until there
//     are real presets to pick from. They are the ranges of the engine's own
//     measurement spot (engine/configs/plo_flop_srp.json), and the modal says
//     that they are rough and meant to be edited.
//
// A hand that went to the flop with THREE OR MORE players is the same solve
// with what the extra seats change (ploMultiwayDraftFromHand):
//
//   - Every seat keeps its own stack. Past two seats the deeper stacks can
//     still play for a side pot once the short one is in, and the engine
//     builds it.
//   - Sizes are for two groups, the seat that acts first and everybody else,
//     which is how the engine reads a tree's two sizing keys.
//   - The tree starts much smaller, because seats multiply a tree: one bet
//     size a street, and a raise on the flop only.
import type { PreflopRole } from "./defaultRanges";
import {
  buildPloUpload,
  defaultPloDraft,
  ploSizes,
  type PloDraft,
  type PloFlopSizes,
  type PloSeatSizes,
  type PloStreet,
  type PloUpload,
} from "./ploStandalone";
import { MULTIWAY_SMALL_TREE_SEATS } from "./multiwaySeats";
import type { StandaloneSeats } from "./standaloneSolve";

/** One bet or raise the hand's players made after the flop, as a size the
 *  tree could hold. `pct` is the percent of the pot in the solver's
 *  convention (a raise is over the call), unrounded. */
export interface ObservedSize {
  street: PloStreet;
  role: "oop" | "ip";
  /** "donk": OOP's bet into the player who bet the street before. */
  kind: "bet" | "donk" | "raise";
  pct: number;
  allIn: boolean;
}

/**
 * The ranges a player is given before presets exist, by how they entered the
 * pot: about 46% of hands for the player who raised, about 42% for the one who
 * called, every hand for a limped pot. Written in the engine's PLO range
 * syntax, copied from the engine's measurement spot. They are NOT solved
 * preflop ranges - a three-bettor is not this wide - which is why the modal
 * calls them rough.
 */
export const PLO_PROXY_RAISER =
  "AA,KK,QQ,JJ,TT,99,88,77,Axx,Kxx:RR,Kxx:KQ,Kxx:KJ,xxyy:AK,xxyy:KQ,xxyy:QJ,xxyy:JT,xxyy:T9," +
  "xxyy:98,xxyy:87,xxyy:76,AKQ,AKJ,KQJ,QJT,JT9,T98,987,876:xx";
export const PLO_PROXY_CALLER =
  "AA,KK,QQ,JJ,TT,99,88,Axx,Kxx:KQ,Kxx:KJ,xxyy:AK,xxyy:KQ,xxyy:QJ,xxyy:JT,xxyy:T9,xxyy:98," +
  "xxyy:87,AKQ,KQJ,QJT,JT9,T98:xx,987:xx";

export function ploProxyRange(role: PreflopRole): string {
  switch (role) {
    case "open":
    case "threeBet":
      return PLO_PROXY_RAISER;
    case "limp":
      return "*";
    default:
      return PLO_PROXY_CALLER;
  }
}

/** A size as the form holds it: whole percents from 1 to 100. Pot-limit has no
 *  bigger bet, and an all-in is whatever the pot allows, which is at most that. */
const asPloPct = (size: ObservedSize): number =>
  size.allIn ? 100 : Math.min(100, Math.max(1, Math.round(size.pct)));

/** `sizes` with the entry nearest `pct` replaced by it. An empty list takes it
 *  as its only size. */
function replaceNearest(sizes: number[], pct: number): number[] {
  if (sizes.length === 0) return [pct];
  let at = 0;
  for (let i = 1; i < sizes.length; i++) {
    if (Math.abs(sizes[i] - pct) < Math.abs(sizes[at] - pct)) at = i;
  }
  const next = [...sizes];
  next[at] = pct;
  return [...new Set(next)].sort((a, b) => a - b);
}

const withSize = (text: string, pct: number): string =>
  replaceNearest(ploSizes(text) ?? [], pct).join(" ");

/**
 * The tree a flop of three or more players opens on: half the pot on the
 * flop, two thirds on the turn and the river with the first seat able to
 * lead the same size, a pot raise, and a raise allowed after a flop bet only.
 * It is the tree the solve was measured on (engine/docs/plo-plan.md, "A flop
 * of three players"): every raise a street allows multiplies a tree that
 * three seats have already multiplied, and a solve is a number of deals, so
 * a bigger tree is a rougher answer in the same time. `oop` is the seat that
 * acts first and `ip` every other seat.
 *
 * From four players (MULTIWAY_SMALL_TREE_SEATS) nobody raises and the river
 * has no bet size, so it is checked down: hold'em's four-player tree. With
 * its river the three-way tree is 7.9 million decisions against the 4 million
 * the worker takes, and with no raise at all it is still 205 million storage
 * cells. A flop with its raise and a turn are 85 million, and the time budget
 * dealt those about nine times each where the worker asks for ten; without
 * the raise they are 50 million, which it deals ten times with time to spare
 * (measured on the server, 2026-12-25; engine/docs/plo-plan.md, "A flop of
 * four players"). The river's boxes are there and empty and the raise counts
 * are on the form: either puts its part of the tree back.
 */
export function ploMultiwayFlopSizes(seats: number = 3): PloFlopSizes {
  const street = (bet: string, lead: boolean, maxRaises: number) => ({
    oop: { bet, raise: "100", ...(lead ? { donk: bet } : {}) },
    ip: { bet, raise: "100" },
    maxRaises,
  });
  const small = seats >= MULTIWAY_SMALL_TREE_SEATS;
  const unbet = { oop: { bet: "", raise: "", donk: "" }, ip: { bet: "", raise: "" }, maxRaises: 0 };
  return {
    flop: street("50", false, small ? 0 : 1),
    turn: street("66", true, 0),
    river: small ? unbet : street("66", true, 0),
  };
}

/** The flop tree's default sizing with the hand's own sizes written in.
 *  `base` is the tree they are written into: the /solver flop tree unless
 *  another is given. */
export function ploSizesFromHand(
  observed: ObservedSize[],
  base: PloFlopSizes = defaultPloDraft().flopTree
): PloFlopSizes {
  const tree: PloFlopSizes = {
    flop: { ...base.flop, oop: { ...base.flop.oop }, ip: { ...base.flop.ip } },
    turn: { ...base.turn, oop: { ...base.turn.oop }, ip: { ...base.turn.ip } },
    river: { ...base.river, oop: { ...base.river.oop }, ip: { ...base.river.ip } },
  };
  for (const size of observed) {
    const seat: PloSeatSizes = tree[size.street][size.role];
    const pct = asPloPct(size);
    if (size.kind === "raise") seat.raise = withSize(seat.raise, pct);
    else if (size.kind === "donk" && seat.donk !== undefined) seat.donk = withSize(seat.donk, pct);
    else seat.bet = withSize(seat.bet, pct);
  }
  return tree;
}

/** A hand's money as the form's text: big blinds to two places, no trailing
 *  zeros ("7.5", "96.25"). */
export const bbText = (money: number, bigBlind: number): string =>
  String(Number((money / (bigBlind > 0 ? bigBlind : 1)).toFixed(2)));

export interface PloHandSpot {
  /** The two seats in the solver's position names, OOP first. */
  seats: StandaloneSeats;
  /** The flop as entered in the hand ("Kh"), or [] when it was not. */
  flopCards: string[];
  /** Pot when the flop was dealt and the shorter of the two stacks behind,
   *  in the hand's own money. */
  potMoney: number;
  effectiveStackMoney: number;
  bigBlind: number;
  oopRole: PreflopRole;
  ipRole: PreflopRole;
  observed: ObservedSize[];
}

/** The draft the offer opens on. Everything in it is editable in the form but
 *  the board, which is the hand's. */
export function ploDraftFromHand(spot: PloHandSpot): PloDraft {
  return {
    ...defaultPloDraft(),
    seats: spot.seats,
    street: "flop",
    board: spot.flopCards.join(" "),
    pot: bbText(spot.potMoney, spot.bigBlind),
    stack: bbText(spot.effectiveStackMoney, spot.bigBlind),
    oopRange: ploProxyRange(spot.oopRole),
    ipRange: ploProxyRange(spot.ipRole),
    flopTree: ploSizesFromHand(spot.observed),
  };
}

export interface PloMultiwayHandSpot {
  /** Who saw the flop, first to act first: the position the recorder gave
   *  the seat, what it had behind in the hand's own money, and how its
   *  player entered the pot. */
  seats: { position: string; stackMoney: number; role: PreflopRole }[];
  flopCards: string[];
  potMoney: number;
  bigBlind: number;
  /** Role "oop" is the first seat to act, "ip" any other. */
  observed: ObservedSize[];
}

/** The draft a flop of three or more players opens on. */
export function ploMultiwayDraftFromHand(spot: PloMultiwayHandSpot): PloDraft {
  const first = spot.seats[0];
  const last = spot.seats[spot.seats.length - 1];
  const base = ploMultiwayFlopSizes(spot.seats.length);
  // A size the hand used replaces a default and never adds a street: on one
  // the tree of this many players leaves unbet (the river, from four), what
  // the hand did there is left out, so the tree stays the one that was
  // measured.
  const bet = (street: "flop" | "turn" | "river") => base[street].ip.bet !== "";
  const observed = spot.observed.filter((s) => bet(s.street));
  const sizes = ploSizesFromHand(observed, base);
  // The first seat's lead follows its bet until the hand shows another.
  for (const street of ["turn", "river"] as const) {
    const led = observed.some((s) => s.street === street && s.role === "oop" && s.kind === "donk");
    if (!led) sizes[street].oop.donk = sizes[street].oop.bet;
  }
  return {
    ...defaultPloDraft(),
    // The recorder's own positions, which is what the API orders three or
    // more seats by; they are not all names the /solver page has.
    seats: { oop: first.position, ip: last.position } as StandaloneSeats,
    mid: spot.seats.slice(1, -1).map((s) => ({ seat: s.position, range: ploProxyRange(s.role) })),
    stacks: spot.seats.map((s) => bbText(s.stackMoney, spot.bigBlind)),
    street: "flop",
    board: spot.flopCards.join(" "),
    pot: bbText(spot.potMoney, spot.bigBlind),
    oopRange: ploProxyRange(first.role),
    ipRange: ploProxyRange(last.role),
    flopTree: sizes,
  };
}

/**
 * The upload for a hand's draft: the /solver upload for the same draft, said
 * to be a recorded hand's. No name (the API lists a hand by its seats and
 * links it back to the hand) and no seat metadata: the players' names and
 * cards stay with the hand, which only its owner can read. `bigBlind` is the
 * hand's, in its own money, as a hold'em hand's upload carries it.
 */
export function buildPloHandUpload(
  draft: PloDraft,
  hand: { handHistoryId: number | null; bigBlind: number }
): PloUpload {
  const { engineTree, body } = buildPloUpload(draft);
  const { label: _label, ...rest } = body;
  void _label;
  return {
    engineTree,
    body: {
      ...rest,
      kind: "handHistory",
      handHistoryId: hand.handHistoryId,
      bigBlind: hand.bigBlind,
    },
  };
}
