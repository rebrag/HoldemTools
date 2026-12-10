// src/pages/handhistory/create/solveBridge.ts
//
// Bridges a recorded hand to the postflop solve pipeline: when a hand saw a
// flop heads-up, this derives everything the tree-building modal needs from
// the engine - pot, effective stack, positions (remapped to the solver's
// canonical names), per-street bet sizes from the actual bets, seeded ranges
// from canned charts, and the seat metadata shown in the solutions viewer.
//
// A hand is solved in its own game. extractHandSolve is the hold'em hand (a
// board in the Solution Library); extractPloHandSolve is the Pot-Limit Omaha
// hand (a flop solve read on /solutions/plo, see lib/solver/ploHandSolve.ts).
// Both read the same flop spot (flopSpotOf) and the same observed bet sizes,
// so they cannot disagree about who was in the hand or what was bet.
// extractMultiwayHandSolve is the hold'em hand that reached the flop with
// three or more players (read on /solutions/multiway, see
// lib/solver/multiwayHandSolve.ts): the same seat walk, with every seat kept. A game
// with no solver (five-card Omaha, "Other") is offered nothing: handSolveGame
// is where that is decided.
//
// Units: the hold'em solve runs in the hand's OWN money. The engine already
// works in raw chips, so nothing is converted to big blinds here - the amounts
// are multiplied by a per-hand `chipScale` only because Pio needs whole numbers
// (see pickChipScale). engine.bb survives just as the big-blind size, which
// the viewer uses for its optional bb display. The Omaha solve is in big
// blinds, as every PLO solve is.
import type { Engine, EngineAction } from "./engine";
import {
  DEFAULT_TREE_SIZES,
  POSTFLOP_ORDER,
  cloneTreeSizes,
  pickChipScale,
  type TreeParams,
  type TreeSizes,
} from "@/lib/solver/treeConfig";
import { getDefaultRange, type PreflopRole } from "@/lib/solver/defaultRanges";
import type { SeatMeta } from "@/lib/solver/uploadGameTree";
import { ploDraftFromHand, ploMultiwayDraftFromHand, type ObservedSize } from "@/lib/solver/ploHandSolve";
import { PLO_MULTIWAY_MAX_SEATS } from "@/lib/solver/multiwaySeats";
import {
  MULTIWAY_MAX_SEATS,
  multiwayDraftFromHand,
  multiwaySeatsValid,
  type MultiwayDraft,
} from "@/lib/solver/multiwayHandSolve";
import type { PloDraft } from "@/lib/solver/ploStandalone";
import type { PresetWant } from "@/lib/solver/rangePresets";
import type { Position } from "@/lib/solver/standaloneSolve";

export interface FlopPlayerInfo {
  engineIndex: number;
  name: string;
  hhPos: string;
  solverPos: string;
  /** Stacks in the hand's own money (chips/dollars), not big blinds. */
  startStack: number;
  flopStack: number;
}

/** Why a hand is offered no solve. */
export type HandSolveIneligible = "no-flop" | "not-hu" | "allin-preflop" | "no-flop-snapshot";

/**
 * The solver game a recorded hand's game is, or null when there is none to
 * offer: the recorder's own names ("Holdem", "PLO", "PLO5", "Other" - see
 * AdvancedHandState.game) against what can be solved. Five-card Omaha is next
 * in the pipeline and is not here until it is.
 */
export const handSolveGame = (game: string): "nlhe" | "plo" | null =>
  game === "Holdem" ? "nlhe" : game === "PLO" ? "plo" : null;

export type HandSolveExtract =
  | {
      eligible: false;
      reason: HandSolveIneligible;
    }
  | {
      eligible: true;
      oop: FlopPlayerInfo;
      ip: FlopPlayerInfo;
      /** Flop cards already entered in the hand's setup ([] when unknown). */
      flopCards: string[];
      /** Synthetic sim-folder name, e.g. "100BB_98BTN" (OOP token first).
       *  Becomes the {stacks} segment of the solution path; the watcher
       *  parses each token back into starting stacks in bb. */
      folder: string;
      preflopLine: string[];
      /** [OOP, IP] - ordered like POSTFLOP_ORDER, which is how the watcher
       *  re-derives seat roles. */
      alivePositions: string[];
      actingPos: string;
      params: TreeParams;
      seats: SeatMeta[];
      /** The hand's big blind in real chips (drives the viewer's chip display). */
      bigBlind: number;
      /** Pio chips per unit of the hand's money - see pickChipScale. */
      chipScale: number;
    };

/** Hand-history position labels the solver doesn't use, remapped per
 *  dealt-in player count to the closest solver-canonical seat. */
const POS_MAPS: Record<number, Record<string, string>> = {
  4: { UTG: "CO" },
  5: { UTG: "HJ" },
  6: { UTG: "LJ" },
  7: { UTG: "UTG1", MP: "LJ" },
  8: { MP: "LJ" },
  9: { MP: "LJ" },
};

export const mapHHPosToSolver = (hhPos: string, dealtInCount: number): string =>
  POS_MAPS[dealtInCount]?.[hhPos] ?? hhPos;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

const streetKey = (s: number): keyof TreeSizes =>
  s === 1 ? "flop" : s === 2 ? "turn" : "river";

const fmtBBAmount = (x: number): string => {
  const s = x.toFixed(1);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
};

const lastAggressorOf = (acts: EngineAction[]): number | null => {
  let aggr: number | null = null;
  for (const a of acts) {
    if (a.kind === "bet" || a.kind === "raise") aggr = a.player;
  }
  return aggr;
};

/** How a flop player entered the pot preflop, for the canned-chart lookup. */
const preflopRoleOf = (
  acts: EngineAction[],
  idx: number,
  solverPos: string
): PreflopRole => {
  const aggressions = acts.filter((a) => a.kind === "raise" || a.kind === "bet");
  const mine = aggressions.filter((a) => a.player === idx);
  if (mine.length > 0) {
    const last = aggressions[aggressions.length - 1];
    if (last.player === idx) {
      const firstMineIdx = aggressions.findIndex((a) => a.player === idx);
      return firstMineIdx === 0 ? "open" : "threeBet";
    }
    // Raised earlier, then called someone's re-raise.
    return "threeBetCall";
  }
  if (aggressions.length === 0) return "limp";
  return solverPos === "BB" ? "bbDefend" : "flatCall";
};

/** Walk the recorded postflop actions and report the first bet and the first
 *  raise each of the two seats made on each street, as a percent of the pot in
 *  the solver's convention. What a tree does with them is its own business:
 *  deriveSizes below for the hold'em panel, ploSizesFromHand for Omaha.
 *
 *  `ipIdx` may be several seats: past two players a tree has one set of sizes
 *  for the first seat to act and one for everybody else, so every other seat
 *  is the "ip" role and the first of them to bet or raise a street is the
 *  size reported. */
const observeSizes = (engine: Engine, oopIdx: number, ipIdx: number | number[]): ObservedSize[] => {
  const observed: ObservedSize[] = [];
  const others = new Set(typeof ipIdx === "number" ? [ipIdx] : ipIdx);

  // Aggressor of the previous street decides whether an OOP turn/river lead
  // is a donk bet (into the aggressor) or a regular bet.
  let prevStreetAggressor = lastAggressorOf(engine.streetActions[0]);

  for (let s = 1; s <= 3; s++) {
    const meta = engine.streetMeta[s];
    const acts = engine.streetActions[s] ?? [];
    if (!meta || acts.length === 0) continue;

    let pot = meta.potStart;
    const commit: Record<number, number> = {};
    const firstBetDone: Record<string, boolean> = {};
    const firstRaiseDone: Record<string, boolean> = {};
    let streetAggressor: number | null = null;
    const street = streetKey(s);

    for (const a of acts) {
      const role = a.player === oopIdx ? "oop" : others.has(a.player) ? "ip" : null;
      const prev = commit[a.player] ?? 0;

      if (a.kind === "bet") {
        if (role && !firstBetDone[role]) {
          firstBetDone[role] = true;
          const donk =
            role === "oop" && s >= 2 && prevStreetAggressor !== null && others.has(prevStreetAggressor);
          observed.push({
            street,
            role,
            kind: donk ? "donk" : "bet",
            pct: (100 * a.amount) / Math.max(pot, 1),
            allIn: !!a.allIn,
          });
        }
        streetAggressor = a.player;
        pot += a.amount - prev;
        commit[a.player] = a.amount;
      } else if (a.kind === "raise") {
        // facing = the biggest street commitment before this raise
        const facing = Object.values(commit).reduce((m, v) => Math.max(m, v), 0);
        if (role && !firstRaiseDone[role]) {
          firstRaiseDone[role] = true;
          observed.push({
            street,
            role,
            kind: "raise",
            // Inverse of the solver's raise convention:
            // raiseTo = facing + pct/100 * (pot + facing)
            pct: (100 * (a.amount - facing)) / Math.max(pot + facing, 1),
            allIn: !!a.allIn,
          });
        }
        streetAggressor = a.player;
        pot += a.amount - prev;
        commit[a.player] = a.amount;
      } else if (a.kind === "call") {
        // call amount = chips ADDED, unlike bet/raise totals
        pot += a.amount;
        commit[a.player] = prev + a.amount;
      }
      // check/fold: no money moves
    }

    if (streetAggressor !== null) prevStreetAggressor = streetAggressor;
  }

  return observed;
};

/** The hold'em panel's sizes: the observed bets and raises as Pio size
 *  percentages, everything else the solver's standard defaults. */
const deriveSizes = (observed: ObservedSize[]): { oop: TreeSizes; ip: TreeSizes } => {
  const oop = cloneTreeSizes(DEFAULT_TREE_SIZES.oop);
  const ip = cloneTreeSizes(DEFAULT_TREE_SIZES.ip);
  for (const size of observed) {
    const target = (size.role === "oop" ? oop : ip)[size.street];
    if (size.kind === "raise") {
      target.raiseSize = size.allIn ? "a" : String(clamp(Math.round(size.pct), 5, 400));
    } else {
      const pct = String(clamp(Math.round(size.pct), 5, 250));
      if (size.kind === "donk") target.donkBetSize = pct;
      else target.betSize = pct;
    }
  }
  return { oop, ip };
};

interface HandSolveArgs {
  /** Final engine of the completed hand. */
  engine: Engine;
  /** Pre-action snapshots kept by the recorder (used for exact flop-time stacks). */
  history: Engine[];
  /** state.board - flop cards may or may not have been entered. */
  board: (string | null)[];
  buttonSeat: number;
}

type FlopSpot =
  | { eligible: false; reason: HandSolveIneligible }
  | {
      eligible: true;
      /** The players as they stood when the flop was dealt. */
      players: Engine["players"];
      oopIdx: number;
      ipIdx: number;
      /** Solver positions, OOP sorting before IP in POSTFLOP_ORDER. */
      oopPos: string;
      ipPos: string;
      flopCards: string[];
    };

/** Who saw the flop, where they sat and what was on it: the part of a hand's
 *  solve that is the same whatever the game. */
function flopSpotOf(args: HandSolveArgs): FlopSpot {
  const { engine, history, board, buttonSeat } = args;

  // A preflop all-in has zero postflop decision points - solving the flop
  // would produce a trivial tree, so it's deliberately not offered.
  if (engine.allInStreet === 0) return { eligible: false, reason: "allin-preflop" };
  if (engine.reached < 1) return { eligible: false, reason: "no-flop" };
  if (engine.streetMeta[1]?.players !== 2) return { eligible: false, reason: "not-hu" };

  // Stacks at the moment the flop was dealt: the pre-action snapshot of the
  // first flop action (committed already swept into the pot).
  const flopSnap =
    history.find((h) => h.street === 1) ?? (engine.street === 1 ? engine : null);
  if (!flopSnap) return { eligible: false, reason: "no-flop-snapshot" };

  // The two flop players, in postflop acting order (seat-walk left of the
  // button, mirroring the engine's firstToActPostflop).
  const players = flopSnap.players;
  const n = players.length;
  const btnIdx = players.findIndex((p) => p.seat === buttonSeat);
  const live: number[] = [];
  for (let step = 1; step <= n && live.length < 2; step++) {
    const i = ((btnIdx >= 0 ? btnIdx : n - 1) + step) % n;
    if (!players[i].folded) live.push(i);
  }
  if (live.length !== 2) return { eligible: false, reason: "not-hu" };
  const [oopIdx, ipIdx] = live;

  let oopPos = mapHHPosToSolver(players[oopIdx].pos, n);
  let ipPos = mapHHPosToSolver(players[ipIdx].pos, n);
  const order = POSTFLOP_ORDER as readonly string[];

  // 9-max can collapse two labels onto one token (MP and LJ both -> LJ);
  // give the OOP seat the nearest earlier free token.
  if (oopPos === ipPos) {
    for (let i = order.indexOf(oopPos) - 1; i >= 0; i--) {
      if (order[i] !== "SB" && order[i] !== "BB") {
        oopPos = order[i];
        break;
      }
    }
  }
  // The watcher assigns Range0/Range1 by POSTFLOP_ORDER, so the OOP label
  // must sort before the IP label; swap if a mapping ever inverted them.
  if (order.indexOf(oopPos) > order.indexOf(ipPos)) {
    console.warn(
      `solveBridge: position mapping inverted OOP/IP order (${oopPos} vs ${ipPos}); swapping labels.`
    );
    [oopPos, ipPos] = [ipPos, oopPos];
  }

  const flopFromBoard = board.slice(0, 3);
  const flopCards = flopFromBoard.every((c): c is string => !!c)
    ? [...flopFromBoard] as string[]
    : [];

  return { eligible: true, players, oopIdx, ipIdx, oopPos, ipPos, flopCards };
}

const flopPlayerInfo = (
  players: Engine["players"],
  idx: number,
  solverPos: string
): FlopPlayerInfo => ({
  engineIndex: idx,
  name: players[idx].name,
  hhPos: players[idx].pos,
  solverPos,
  startStack: players[idx].startingStack,
  flopStack: players[idx].stack,
});

export function extractHandSolve(args: HandSolveArgs): HandSolveExtract {
  const { engine } = args;
  const bb = engine.bb || 1;

  const spot = flopSpotOf(args);
  if (!spot.eligible) return spot;
  const { players, oopIdx, ipIdx, oopPos, ipPos, flopCards } = spot;

  const oop = flopPlayerInfo(players, oopIdx, oopPos);
  const ip = flopPlayerInfo(players, ipIdx, ipPos);

  /* The solve runs in the hand's own money, not big blinds. Every amount that
   * becomes an integer in the config or the manifest has to survive the
   * scaling, so they all go into the choice. */
  const potMoney = engine.streetMeta[1].potStart;
  const effectiveStackMoney = Math.min(players[oopIdx].stack, players[ipIdx].stack);
  const chipScale = pickChipScale(
    [potMoney, effectiveStackMoney, ...players.map((p) => p.stack)],
    potMoney
  );
  const potChips = Math.round(potMoney * chipScale);
  const effectiveStackChips = Math.round(effectiveStackMoney * chipScale);

  /* Folder tokens use HAND-START stacks in the hand's money, so the library
   * reads "750SB_2000UTG" rather than the same hand's bb count. The viewer
   * treats them as starting stacks and subtracts the preflop money itself. */
  const token = (p: FlopPlayerInfo) =>
    `${Math.max(1, Math.round(p.startStack))}${p.solverPos}`;
  const folder = `${token(oop)}_${token(ip)}`;

  // Display line for the solutions library, from the two flop players'
  // preflop actions.
  const preflopLine = ["Root"];
  for (const a of engine.streetActions[0]) {
    if (a.player !== oopIdx && a.player !== ipIdx) continue;
    if (a.kind === "raise" || a.kind === "bet") {
      preflopLine.push(a.allIn ? "ALLIN" : `Raise ${fmtBBAmount(a.amount / bb)}bb`);
    } else if (a.kind === "call") {
      preflopLine.push("Call");
    } else if (a.kind === "check") {
      preflopLine.push("Check");
    }
  }

  // Last of the two to act preflop - mirrors the solver flow, where the
  // acting position is the caller who closed the action.
  let actingPos = ipPos;
  for (const a of engine.streetActions[0]) {
    if (a.player === oopIdx) actingPos = oopPos;
    else if (a.player === ipIdx) actingPos = ipPos;
  }

  const sizes = deriveSizes(observeSizes(engine, oopIdx, ipIdx));

  const roleOOP = preflopRoleOf(engine.streetActions[0], oopIdx, oopPos);
  const roleIP = preflopRoleOf(engine.streetActions[0], ipIdx, ipPos);

  const stackChipsAtFlop = (idx: number) => Math.round(players[idx].stack * chipScale);

  // Stacks literal: OOP first, IP second, then everyone else - Pio matches
  // these positionally against Range0/Range1. Literal "\n" separators.
  const otherIdxs = players.map((_, i) => i).filter((i) => i !== oopIdx && i !== ipIdx);
  const stacksLiteral = [oopIdx, ipIdx, ...otherIdxs]
    .map((i) => String(stackChipsAtFlop(i)))
    .join("\\n");

  const params: TreeParams = {
    rangeOOP: getDefaultRange(oopPos, roleOOP),
    rangeIP: getDefaultRange(ipPos, roleIP),
    potChips,
    effectiveStackChips,
    chipScale,
    allinThreshold: 60,
    addAllinOnlyIfLessThanThisTimesThePot: 250,
    mergeSimilarBets: true,
    mergeSimilarBetsThreshold: 12,
    oop: sizes.oop,
    ip: sizes.ip,
    icm: { enabled: false, payoutsLiteral: "0\\n0\\n0", stacksLiteral },
  };

  const seats: SeatMeta[] = players.map((p, i) => ({
    pos: i === oopIdx ? oopPos : i === ipIdx ? ipPos : p.pos,
    name: p.name,
    stackChips: stackChipsAtFlop(i),
    folded: p.folded,
    hero: engine.heroIndex === i,
    cards: p.hole.filter((c): c is string => !!c),
  }));

  return {
    eligible: true,
    oop,
    ip,
    flopCards,
    folder,
    preflopLine,
    alivePositions: [oopPos, ipPos],
    actingPos,
    params,
    seats,
    bigBlind: bb,
    chipScale,
  };
}

export type PloHandSolveExtract =
  | { eligible: false; reason: HandSolveIneligible | "seats" }
  | {
      eligible: true;
      oop: FlopPlayerInfo;
      ip: FlopPlayerInfo;
      /** The players between them, in the order they act: a hand that went
       *  to the flop with three or more. Empty heads-up. */
      mid: FlopPlayerInfo[];
      /** The flop solve the offer opens on (lib/solver/ploHandSolve.ts): the
       *  hand's flop, pot and effective stack in big blinds, its own bet sizes
       *  written into the default tree, and a proxy range per player. */
      draft: PloDraft;
      /** Whether the hand's flop was entered. When it was, it is the board the
       *  solve is of and the form does not offer to change it. */
      boardKnown: boolean;
      /** The hand's big blind in its own money. */
      bigBlind: number;
      /** What each seat needs a range for - how it entered the pot, from
       *  which seat, against whom, at what table and depth - which is what a
       *  range preset is picked by (lib/solver/rangePresets.ts pickPreset). */
      wants: { oop: PresetWant; ip: PresetWant; mid: PresetWant[] };
    };

/**
 * A recorded Pot-Limit Omaha hand as a flop solve. The same spot as
 * extractHandSolve reads - heads-up to the flop, not all-in before it - in the
 * shape a PLO solve takes: big blinds, one effective stack, typed ranges.
 * No seat metadata: a PLO solve is published without names or hole cards.
 *
 * A hand that went to the flop with three or more players is the same solve
 * with every seat in it (extractPloMultiway below).
 */
export function extractPloHandSolve(args: HandSolveArgs): PloHandSolveExtract {
  const { engine } = args;
  const bb = engine.bb || 1;

  if (engine.allInStreet !== 0 && flopPlayerCount(engine) >= 3) return extractPloMultiway(args);

  const spot = flopSpotOf(args);
  if (!spot.eligible) return spot;
  const { players, oopIdx, ipIdx, oopPos, ipPos, flopCards } = spot;

  const potMoney = engine.streetMeta[1].potStart;
  const effectiveStackMoney = Math.min(players[oopIdx].stack, players[ipIdx].stack);
  const oopRole = preflopRoleOf(engine.streetActions[0], oopIdx, oopPos);
  const ipRole = preflopRoleOf(engine.streetActions[0], ipIdx, ipPos);
  const draft = ploDraftFromHand({
    seats: { oop: oopPos as Position, ip: ipPos as Position },
    flopCards,
    potMoney,
    effectiveStackMoney,
    bigBlind: bb,
    oopRole,
    ipRole,
    observed: observeSizes(engine, oopIdx, ipIdx),
  });
  // The depth the hand started at, near enough: what is behind on the flop
  // plus the half of the pot each of the two put in.
  const stackBb = Math.round((effectiveStackMoney + potMoney / 2) / bb);
  const want = (role: PreflopRole, position: string, vsPosition: string): PresetWant => ({
    role,
    position,
    vsPosition,
    tableSize: players.length,
    stackBb,
  });

  return {
    eligible: true,
    oop: flopPlayerInfo(players, oopIdx, oopPos),
    ip: flopPlayerInfo(players, ipIdx, ipPos),
    mid: [],
    draft,
    boardKnown: flopCards.length === 3,
    bigBlind: bb,
    wants: { oop: want(oopRole, oopPos, ipPos), ip: want(ipRole, ipPos, oopPos), mid: [] },
  };
}

/**
 * A recorded Pot-Limit Omaha hand that reached the flop with three or more
 * players. Every seat that saw the flop is in the tree, in the order they
 * act, under the position the recorder gave it (distinct and already in
 * acting order, which is what the API holds such a tree's seats to), each
 * with its own stack. Every one of them needs chips behind: the engine's
 * Omaha takes no seat that is already all in.
 */
function extractPloMultiway(args: HandSolveArgs): PloHandSolveExtract {
  const { engine, history, board, buttonSeat } = args;
  const bb = engine.bb || 1;

  const flopSnap = history.find((h) => h.street === 1) ?? (engine.street === 1 ? engine : null);
  if (!flopSnap) return { eligible: false, reason: "no-flop-snapshot" };

  // The seat walk flopSpotOf does, with every live seat kept.
  const players = flopSnap.players;
  const n = players.length;
  const btnIdx = players.findIndex((p) => p.seat === buttonSeat);
  const live: number[] = [];
  for (let step = 1; step <= n; step++) {
    const i = ((btnIdx >= 0 ? btnIdx : n - 1) + step) % n;
    if (!players[i].folded) live.push(i);
  }
  if (live.length < 3) return { eligible: false, reason: "not-hu" };
  if (
    live.length > PLO_MULTIWAY_MAX_SEATS ||
    !multiwaySeatsValid(
      live.map((i) => players[i].pos),
      PLO_MULTIWAY_MAX_SEATS
    )
  ) {
    return { eligible: false, reason: "seats" };
  }
  if (live.some((i) => !(players[i].stack > 0))) return { eligible: false, reason: "allin-preflop" };

  const flopFromBoard = board.slice(0, 3);
  const flopCards = flopFromBoard.every((c): c is string => !!c) ? ([...flopFromBoard] as string[]) : [];
  const potMoney = engine.streetMeta[1].potStart;

  // A seat's role is looked up under the solver's name for its position;
  // the tree keeps the recorder's.
  const seats = live.map((i) => {
    const chartPos = mapHHPosToSolver(players[i].pos, n);
    return { info: flopPlayerInfo(players, i, players[i].pos), role: preflopRoleOf(engine.streetActions[0], i, chartPos) };
  });
  const draft = ploMultiwayDraftFromHand({
    seats: seats.map((s) => ({ position: s.info.solverPos, stackMoney: s.info.flopStack, role: s.role })),
    flopCards,
    potMoney,
    bigBlind: bb,
    observed: observeSizes(engine, live[0], live.slice(1)),
  });

  // A range preset is picked against one opponent: the last player to
  // raise before the flop, or for that player the seat next to act.
  const aggressor = lastAggressorOf(engine.streetActions[0]);
  const shortest = Math.min(...live.map((i) => players[i].stack));
  const stackBb = Math.round((shortest + potMoney / live.length) / bb);
  const wants = seats.map((s, at): PresetWant => {
    const facing =
      aggressor !== null && aggressor !== s.info.engineIndex
        ? seats.find((o) => o.info.engineIndex === aggressor)
        : seats[(at + 1) % seats.length];
    return {
      role: s.role,
      position: s.info.solverPos,
      vsPosition: facing ? facing.info.solverPos : null,
      tableSize: n,
      stackBb,
    };
  });

  const last = seats.length - 1;
  return {
    eligible: true,
    oop: seats[0].info,
    ip: seats[last].info,
    mid: seats.slice(1, last).map((s) => s.info),
    draft,
    boardKnown: flopCards.length === 3,
    bigBlind: bb,
    wants: { oop: wants[0], ip: wants[last], mid: wants.slice(1, last) },
  };
}

/** One seat of a multiway flop: who it is in the hand, and its position as
 *  the solve names it. */
export interface MultiwaySeatInfo extends FlopPlayerInfo {
  role: PreflopRole;
}

export type MultiwayHandSolveExtract =
  | { eligible: false; reason: HandSolveIneligible | "not-multiway" | "seats" }
  | {
      eligible: true;
      /** Who saw the flop, first to act first. */
      players: MultiwaySeatInfo[];
      /** The flop solve the offer opens on (lib/solver/multiwayHandSolve.ts):
       *  the hand's flop and pot and each player's own stack in big blinds,
       *  the hand's bet sizes written into the default tree, and a range per
       *  player by how it entered the pot. */
      draft: MultiwayDraft;
      /** Whether the hand's flop was entered; when it was, it is the board the
       *  solve is of. */
      boardKnown: boolean;
      /** The hand's big blind in its own money. */
      bigBlind: number;
    };

/** How many players saw the flop, or 0 before there is one: what the recorder
 *  asks the solver's capabilities about. */
export const flopPlayerCount = (engine: Engine | null): number =>
  engine && engine.reached >= 1 ? (engine.streetMeta[1]?.players ?? 0) : 0;

/**
 * A recorded hold'em hand that reached the flop with three or more players, as
 * a flop solve. Every seat that saw the flop is in the tree, in the order they
 * act, under the position the recorder gave it: those are distinct and already
 * in acting order, which is what the API holds a tree's seats to. No seat
 * metadata: the solve is published without names or hole cards.
 */
export function extractMultiwayHandSolve(args: HandSolveArgs): MultiwayHandSolveExtract {
  const { engine, history, board, buttonSeat } = args;
  const bb = engine.bb || 1;

  if (engine.allInStreet === 0) return { eligible: false, reason: "allin-preflop" };
  if (engine.reached < 1) return { eligible: false, reason: "no-flop" };
  if ((engine.streetMeta[1]?.players ?? 0) < 3) return { eligible: false, reason: "not-multiway" };

  const flopSnap = history.find((h) => h.street === 1) ?? (engine.street === 1 ? engine : null);
  if (!flopSnap) return { eligible: false, reason: "no-flop-snapshot" };

  // The seat walk flopSpotOf does, with every live seat kept.
  const players = flopSnap.players;
  const n = players.length;
  const btnIdx = players.findIndex((p) => p.seat === buttonSeat);
  const live: number[] = [];
  for (let step = 1; step <= n; step++) {
    const i = ((btnIdx >= 0 ? btnIdx : n - 1) + step) % n;
    if (!players[i].folded) live.push(i);
  }
  if (live.length < 3) return { eligible: false, reason: "not-multiway" };
  if (live.length > MULTIWAY_MAX_SEATS || !multiwaySeatsValid(live.map((i) => players[i].pos))) {
    return { eligible: false, reason: "seats" };
  }
  // With one stack or none behind there is no decision left to solve.
  if (live.filter((i) => players[i].stack > 0).length < 2) return { eligible: false, reason: "allin-preflop" };

  const flopFromBoard = board.slice(0, 3);
  const flopCards = flopFromBoard.every((c): c is string => !!c) ? ([...flopFromBoard] as string[]) : [];

  const seats: MultiwaySeatInfo[] = live.map((i) => {
    // The chart a seat's range starts from is looked up under the solver's
    // name for the position; the tree keeps the recorder's.
    const chartPos = mapHHPosToSolver(players[i].pos, n);
    return {
      ...flopPlayerInfo(players, i, players[i].pos),
      role: preflopRoleOf(engine.streetActions[0], i, chartPos),
    };
  });

  const draft = multiwayDraftFromHand({
    seats: seats.map((s) => ({
      position: s.solverPos,
      stackMoney: s.flopStack,
      range: getDefaultRange(mapHHPosToSolver(s.hhPos, n), s.role),
    })),
    flopCards,
    potMoney: engine.streetMeta[1].potStart,
    bigBlind: bb,
    observed: observeSizes(engine, live[0], live.slice(1)),
  });

  return { eligible: true, players: seats, draft, boardKnown: flopCards.length === 3, bigBlind: bb };
}
