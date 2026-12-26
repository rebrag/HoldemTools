// e2e/solver-multiway.spec.ts
//
// /solver with three players picked: a flop of three or more, built by hand,
// in both games. Two halves, like the page's other specs.
//
// The logic (src/lib/solver/multiwayStandalone.ts, multiwaySeats.ts) is pure,
// so the first half runs in plain Node. The second half drives the page
// against the stubbed API, whose capabilities response is the API's real one
// (fixtures/solver-capabilities.json, written by the backend's own test).
//
// Two more files tie this page to the other layers:
//
//   fixtures/solver-multiway-upload.json      the upload the page emits for its
//     default three-way hold'em flop. The backend suite posts this very file
//     (MultiwaySolveTests), and the worker's suite composes the sampled solve
//     from its tree and runs the real engine's dry-run over it (test_multiway).
//
//   fixtures/solver-plo-multiway-upload.json  the same for Pot-Limit Omaha
//     (PloMultiwaySolveTests, test_plo_multiway).
//
//   fixtures/solver-multiway4-upload.json and solver-plo-multiway4-upload.json
//     the same two for FOUR players, which open on a smaller tree: the river
//     is checked down, and hold'em allows no raise. They are the trees the
//     four-way solves were measured on (root CLAUDE.md, "Four players"), read
//     by the same suites.
//
// Regenerate them with WRITE_SOLVER_FIXTURE=1 after a deliberate change. The
// page tests below hold the page to exactly those bytes.
import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stubSolverApi, type ApiStub, type SolverFixture } from "./fixtures/api";
import capabilities from "./fixtures/solver-capabilities.json" with { type: "json" };
import { forSeatCount, readCapabilities } from "../src/lib/solver/capabilities";
import { getDefaultRange } from "../src/lib/solver/defaultRanges";
import {
  defaultMultiwaySizes,
  multiwayDraftBlocker,
  multiwaySizesFromHand,
} from "../src/lib/solver/multiwayHandSolve";
import { MULTIWAY_SMALL_TREE_SEATS, seatsForCount } from "../src/lib/solver/multiwaySeats";
import {
  SOLVER_SEATS,
  buildMultiwayStandaloneUpload,
  defaultMultiwayStandaloneDraft,
  defaultMultiwayTree,
  defaultPloMultiwayDraft,
  multiwaySeatRole,
  readMultiwayStandaloneDraft,
  readPloMultiwayDraft,
  solverPositions,
  withMultiwaySeatCount,
  withPloMultiwaySeatCount,
  withPloPresetsOf,
} from "../src/lib/solver/multiwayStandalone";
import { actingOrderText, playerName, playerNames, playerNumber } from "../src/lib/solver/playerNames";
import { ploMultiwayDraftFromHand, ploMultiwayFlopSizes, ploProxyRange } from "../src/lib/solver/ploHandSolve";
import { buildPloUpload, ploDraftBlocker, ploSeatsOf } from "../src/lib/solver/ploStandalone";
import { gameSolveTimeHint } from "../src/lib/solver/solveTimeHint";
import { jobSolutionUrl, jobStageText } from "../src/lib/solver/standaloneSolve";
import { serializeRange } from "../src/lib/solver/treeConfig";

const here = path.dirname(fileURLToPath(import.meta.url));
const NLHE_FIXTURE = path.join(here, "fixtures", "solver-multiway-upload.json");
const PLO_FIXTURE = path.join(here, "fixtures", "solver-plo-multiway-upload.json");

const NLHE_LABEL = "BTN opens, both blinds call";
const NLHE_BOARD = "Ks 7d 2c";
const PLO_LABEL = "Three-way single-raised pot";
const PLO_BOARD = "Kh 9h 4c";
/** What a draft with no board is told, in every form of the page. */
const PICK_BOARD = "Pick the board: three cards start on the flop, four on the turn, five on the river.";

const NLHE4_FIXTURE = path.join(here, "fixtures", "solver-multiway4-upload.json");
const PLO4_FIXTURE = path.join(here, "fixtures", "solver-plo-multiway4-upload.json");
const NLHE4_LABEL = "CO opens, three callers";
const PLO4_LABEL = "Four-way single-raised pot";

const nlheUpload = () => buildMultiwayStandaloneUpload({ ...defaultMultiwayTree(), board: NLHE_BOARD }, NLHE_LABEL);
const ploUpload = () => buildPloUpload({ ...defaultPloMultiwayDraft(), board: PLO_BOARD, label: PLO_LABEL });
const nlhe4Upload = () => buildMultiwayStandaloneUpload({ ...defaultMultiwayTree(4), board: NLHE_BOARD }, NLHE4_LABEL);
const plo4Upload = () => buildPloUpload({ ...defaultPloMultiwayDraft(4), board: PLO_BOARD, label: PLO4_LABEL });

const pinned = (file: string, body: unknown) => {
  const json = JSON.stringify(body, null, 1) + "\n";
  if (process.env.WRITE_SOLVER_FIXTURE === "1") {
    fs.writeFileSync(file, json);
    return;
  }
  expect(json).toBe(fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n"));
};

/* ─────────────────────────────── the seats ─────────────────────────────── */

test.describe("seats are a count, and players are numbers", () => {
  test("players are numbered as MonkerSolver numbers them: the button is 0, the first to act is 1", () => {
    // First to act first, which is the order every form lists its seats in.
    expect(playerNames(2)).toEqual(["Player 1", "Player 0"]);
    expect(playerNames(3)).toEqual(["Player 1", "Player 2", "Player 0"]);
    expect(playerNames(5)).toEqual(["Player 1", "Player 2", "Player 3", "Player 4", "Player 0"]);
    expect(playerNumber(4, 5)).toBe(0);
    expect(playerNumber(0, 5)).toBe(1);
    expect(playerName(1, 3)).toBe("Player 2");
    expect(actingOrderText(2)).toBe("Acting order: Player 1, Player 0 (the button).");
    expect(actingOrderText(3)).toBe("Acting order: Player 1, Player 2, Player 0 (the button).");
  });

  test("a count has one set of labels in the upload, in acting order", () => {
    expect(solverPositions(3)).toEqual(["SB", "BB", "BTN"]);
    expect(solverPositions(4)).toEqual(["SB", "BB", "CO", "BTN"]);
    expect(solverPositions(6)).toEqual(["SB", "BB", "LJ", "HJ", "CO", "BTN"]);
    // Whatever the count, the last seat is the button: Player 0.
    for (let n = 3; n <= SOLVER_SEATS.length; n += 1) expect(solverPositions(n).at(-1)).toBe("BTN");
  });

  test("a table grows by the likeliest seat and shrinks by the least likely, in acting order", () => {
    expect(seatsForCount([], 3, SOLVER_SEATS)).toEqual(["SB", "BB", "BTN"]);
    expect(seatsForCount(["SB", "BB", "BTN"], 4, SOLVER_SEATS)).toEqual(["SB", "BB", "CO", "BTN"]);
    expect(seatsForCount(["SB", "BB", "CO", "BTN"], 3, SOLVER_SEATS)).toEqual(["SB", "BB", "BTN"]);
    // A seat that is there stays: BB / CO / BTN gains the small blind, not a second look at the defaults.
    expect(seatsForCount(["BB", "CO", "BTN"], 4, SOLVER_SEATS)).toEqual(["SB", "BB", "CO", "BTN"]);
    // Never more than there are positions.
    expect(seatsForCount([], 12, SOLVER_SEATS)).toEqual([...SOLVER_SEATS]);
  });

  test("each seat starts on a range for how it got to a three-way flop", () => {
    const seats = ["SB", "BB", "CO", "BTN"];
    expect(seats.map((_, i) => multiwaySeatRole(seats, i))).toEqual(["flatCall", "bbDefend", "open", "flatCall"]);
    // With no blind in the pot the first seat opened.
    expect(multiwaySeatRole(["HJ", "CO", "BTN"], 0)).toBe("open");
    expect(multiwaySeatRole(["HJ", "CO", "BTN"], 2)).toBe("flatCall");
  });
});

/* ─────────────────────────────── hold'em ─────────────────────────────── */

test.describe("a hold'em flop of three, built by hand", () => {
  test("the default is a spot once it has a flop", () => {
    const tree = defaultMultiwayTree();
    expect(tree.seats.map((s) => s.position)).toEqual(["SB", "BB", "BTN"]);
    expect(tree.seats.map((s) => s.stack)).toEqual(["97", "97", "97"]);
    expect(multiwayDraftBlocker(tree)).toBe("Enter the three flop cards.");
    expect(multiwayDraftBlocker({ ...tree, board: NLHE_BOARD })).toBeNull();
  });

  test("on /solver the board is three to five cards, and the tree starts where they stop", () => {
    const tree = defaultMultiwayTree();
    const on = (board: string) => ({ ...tree, board });
    const BOARD_RULE = "Enter the board: three cards for a flop, four for a turn, five for a river.";

    // A recorded hand's form is its flop and nothing else; /solver's has a
    // river's five slots.
    expect(multiwayDraftBlocker(on("Ks 7d 2c 9h"))).toBe("Enter the three flop cards.");
    expect(multiwayDraftBlocker(on("Ks 7d 2c 9h"), undefined, 5)).toBeNull();
    expect(multiwayDraftBlocker(on("Ks 7d 2c 9h 4s"), undefined, 5)).toBeNull();
    expect(multiwayDraftBlocker(on("Ks 7d"), undefined, 5)).toBe(BOARD_RULE);
    expect(multiwayDraftBlocker(on("Ks 7d 2c 9h 4s 3d"), undefined, 5)).toBe(BOARD_RULE);
    expect(multiwayDraftBlocker(on("Ks 7d 2c Ks"), undefined, 5)).toBe(BOARD_RULE);
    expect(multiwayDraftBlocker(on("Ks 7d 2c 9"), undefined, 5)).toBe(BOARD_RULE);

    // The upload is the same tree with the whole board, sized for the street
    // it starts on and those after it. No layer past the page takes a tree of
    // three off the flop yet, which is the page's to ask, not this builder's.
    const turn = buildMultiwayStandaloneUpload(on("Ks 7d 2c 9h"), NLHE_LABEL).engineTree;
    expect(turn.board).toBe("Ks 7d 2c 9h");
    expect(Object.keys(turn.bet_sizing).sort()).toEqual(["river", "turn"]);
    expect(turn.players).toEqual(nlheUpload().engineTree.players);
    const river = buildMultiwayStandaloneUpload(on("Ks 7d 2c 9h 4s"), NLHE_LABEL).engineTree;
    expect(Object.keys(river.bet_sizing)).toEqual(["river"]);
    expect(() => buildMultiwayStandaloneUpload(on("Ks 7d"), NLHE_LABEL)).toThrow(BOARD_RULE);
  });

  test("the default spot is exactly the committed fixture the other layers read", () => {
    pinned(NLHE_FIXTURE, nlheUpload().body);
  });

  test("it is a standalone upload with no Pio text: the engine tree is the whole spot", () => {
    const { body, engineTree } = nlheUpload();
    expect(body).toMatchObject({
      kind: "standalone",
      label: NLHE_LABEL,
      text: "",
      folder: "",
      line: [],
      actingPos: "",
      alivePositions: [],
      isICM: false,
    });
    // The page never picks the solver, and a typed-in tree has no hand behind it.
    expect(body).not.toHaveProperty("solver");
    expect(body).not.toHaveProperty("handHistoryId");
    expect(body.engineTree).toBe(engineTree);

    const tree = engineTree as unknown as {
      game: string;
      board: string;
      pot: number;
      chip_scale: number;
      players: { seat: string; stack: number; range: string }[];
      bet_sizing: Record<string, Record<string, unknown>>;
    };
    expect(tree).toMatchObject({ game: "nlhe", board: NLHE_BOARD, pot: 900, chip_scale: 100 });
    expect(tree.players.map((p) => [p.seat, p.stack])).toEqual([
      ["SB", 9700],
      ["BB", 9700],
      ["BTN", 9700],
    ]);
    expect(tree.players.every((p) => p.range.length > 0)).toBe(true);
    // Two sizing groups, whatever the seat count: the first seat reads
    // `oop` and every other seat `ip`, so no key names a third.
    for (const street of ["flop", "turn", "river"]) {
      const groups = Object.keys(tree.bet_sizing[street]).filter((k) => typeof tree.bet_sizing[street][k] === "object");
      expect(groups.sort()).toEqual(["ip", "oop"]);
    }
  });

  test("no street needs a bet size, and what stands in the way names the player by number", () => {
    const tree = { ...defaultMultiwayTree(), board: NLHE_BOARD };
    const names = playerNames(3);
    expect(multiwayDraftBlocker(tree, names)).toBeNull();
    // Nobody bets the turn: it is a street of checks, and it is sent as one.
    const noBet = (s: typeof tree.first) => ({ ...s, turn: { ...s.turn, bet: "", donk: "" } });
    const checked = { ...tree, first: noBet(tree.first), others: noBet(tree.others) };
    expect(multiwayDraftBlocker(checked, names)).toBeNull();
    const sent = JSON.parse(JSON.stringify(buildMultiwayStandaloneUpload(checked, NLHE_LABEL).body)).engineTree;
    expect(sent.bet_sizing.turn.oop.bets).toEqual([]);
    expect(sent.bet_sizing.turn.ip.bets).toEqual([]);
    expect(sent.bet_sizing.flop.ip.bets.length).toBeGreaterThan(0);

    const noRange = { ...tree, seats: tree.seats.map((s, i) => (i === 2 ? { ...s, range: {} } : s)) };
    expect(multiwayDraftBlocker(noRange, names)).toContain("Player 0");
    // Without names (a recorded hand's form) a seat is its position.
    expect(multiwayDraftBlocker(noRange)).toContain("BTN");
  });

  test("a fourth seat is added in order with its own range, and the caller behind it becomes one", () => {
    const tree = defaultMultiwayTree();
    const four = withMultiwaySeatCount({ ...tree, seats: tree.seats.map((s) => ({ ...s, stack: "60" })) }, 4);
    expect(four.seats.map((s) => s.position)).toEqual(["SB", "BB", "CO", "BTN"]);
    expect(four.seats.map((s) => s.stack)).toEqual(["60", "60", "60", "60"]);
    expect(serializeRange(four.seats[2].range)).toBe(serializeRange(getDefaultRange("CO", "open")));
    // The button opened three-handed; behind a cutoff open it called.
    expect(serializeRange(four.seats[3].range)).toBe(serializeRange(getDefaultRange("BTN", "flatCall")));
    // And back: the same count is the same tree.
    expect(withMultiwaySeatCount(four, 4)).toBe(four);
    expect(withMultiwaySeatCount(four, 3).seats.map((s) => s.position)).toEqual(["SB", "BB", "BTN"]);
  });

  test("a saved draft reads back as it was, and anything else is a fresh one", () => {
    const draft = {
      label: NLHE_LABEL,
      tree: { ...defaultMultiwayTree(), board: NLHE_BOARD, raisesAfterBet: "0" },
    };
    expect(readMultiwayStandaloneDraft(JSON.parse(JSON.stringify(draft)))).toEqual(draft);

    // A draft saved while a seat's position could be picked keeps its ranges
    // and stacks, seat for seat, under the labels its count has now.
    const picked = {
      ...draft,
      tree: {
        ...draft.tree,
        seats: ["BB", "HJ", "CO"].map((position, i) => ({ position, stack: String(40 + i), range: { AA: 1 } })),
      },
    };
    const read = readMultiwayStandaloneDraft(JSON.parse(JSON.stringify(picked)));
    expect(read.tree.seats.map((s) => s.position)).toEqual(["SB", "BB", "BTN"]);
    expect(read.tree.seats.map((s) => s.stack)).toEqual(["40", "41", "42"]);
    expect(read.tree.seats.every((s) => serializeRange(s.range) === serializeRange({ AA: 1 }))).toBe(true);

    const fresh = defaultMultiwayStandaloneDraft();
    expect(readMultiwayStandaloneDraft(null)).toEqual(fresh);
    expect(readMultiwayStandaloneDraft({ label: "x", tree: { seats: "three" } })).toEqual(fresh);
    // Seats out of order, or a position this page does not offer.
    const seat = (position: string) => ({ position, stack: "50", range: { AA: 1 } });
    expect(readMultiwayStandaloneDraft({ tree: { seats: [seat("BTN"), seat("BB"), seat("SB")] } })).toEqual(fresh);
    expect(readMultiwayStandaloneDraft({ tree: { seats: [seat("SB"), seat("BB"), seat("__proto__")] } })).toEqual(
      fresh,
    );
  });
});

/* ─────────────────────────── Pot-Limit Omaha ─────────────────────────── */

test.describe("a Pot-Limit Omaha flop of three, built by hand", () => {
  test("the default is a flop for three seats, each with a stack and a stand-in range", () => {
    const draft = defaultPloMultiwayDraft();
    expect(draft.street).toBe("flop");
    expect(ploSeatsOf(draft).map((s) => [s.seat, s.stack])).toEqual([
      ["SB", "97"],
      ["BB", "97"],
      ["BTN", "97"],
    ]);
    expect(ploSeatsOf(draft).map((s) => s.range)).toEqual([
      ploProxyRange("flatCall"),
      ploProxyRange("bbDefend"),
      ploProxyRange("open"),
    ]);
    expect(ploDraftBlocker(draft)).toBe("Pick the three flop cards.");
    expect(ploDraftBlocker({ ...draft, board: PLO_BOARD })).toBeNull();
  });

  test("the default spot is exactly the committed fixture the other layers read", () => {
    pinned(PLO_FIXTURE, ploUpload().body);
  });

  test("it is a standalone PLO upload: three seats, a stack each, sizing for every street", () => {
    const { body, engineTree } = ploUpload();
    expect(body).toMatchObject({ kind: "standalone", label: PLO_LABEL, text: "" });
    const tree = engineTree as unknown as {
      game: string;
      board: string;
      pot: number;
      chip_scale: number;
      players: { seat: string; stack: number; range?: string }[];
      bet_sizing: Record<string, unknown>;
    };
    expect(tree).toMatchObject({ game: "plo", board: PLO_BOARD, pot: 900, chip_scale: 100 });
    expect(tree.players.map((p) => [p.seat, p.stack])).toEqual([
      ["SB", 9700],
      ["BB", 9700],
      ["BTN", 9700],
    ]);
    expect(Object.keys(tree.bet_sizing)).toEqual(["flop", "turn", "river"]);
  });

  test("a seat is added without touching anybody's range", () => {
    const draft = { ...defaultPloMultiwayDraft(), oopRange: "AA", oopPreset: "abcdefgh12" };
    const four = withPloMultiwaySeatCount(draft, 4);
    expect(ploSeatsOf(four).map((s) => s.seat)).toEqual(["SB", "BB", "CO", "BTN"]);
    expect(ploSeatsOf(four)[0]).toMatchObject({ range: "AA", preset: "abcdefgh12" });
    expect(ploSeatsOf(four)[2]).toMatchObject({ range: ploProxyRange("open"), stack: "97" });
    expect(withPloMultiwaySeatCount(four, 4)).toBe(four);
    expect(ploSeatsOf(withPloMultiwaySeatCount(four, 3)).map((s) => s.seat)).toEqual(["SB", "BB", "BTN"]);
  });

  test("a preset the form was not shown is kept, seat for seat", () => {
    const kept = {
      ...defaultPloMultiwayDraft(),
      oopPreset: "abcdefgh12",
      mid: [{ seat: "BB", range: "*", preset: "ijklmnop34" }],
    };
    // What the form hands back while presets are off: no preset anywhere.
    const shown = { ...kept, pot: "9", mid: [{ seat: "BB", range: "*" }] };
    delete (shown as { oopPreset?: string }).oopPreset;
    const back = withPloPresetsOf(shown, kept);
    expect(back.pot).toBe("9");
    expect(ploSeatsOf(back).map((s) => s.preset)).toEqual(["abcdefgh12", "ijklmnop34", undefined]);
  });

  test("a saved draft reads back as it was, and anything else is a fresh one", () => {
    const draft = { ...defaultPloMultiwayDraft(), board: PLO_BOARD, label: PLO_LABEL };
    expect(readPloMultiwayDraft(JSON.parse(JSON.stringify(draft)))).toEqual(draft);

    // A draft saved while a seat's position could be picked keeps what was
    // typed for each seat, under the labels its count has now.
    const picked = {
      ...draft,
      seats: { oop: "BB", ip: "CO" },
      oopRange: "AA",
      mid: [{ seat: "HJ", range: "KK" }],
      stacks: ["60", "55", "70"],
    };
    const read = ploSeatsOf(readPloMultiwayDraft(JSON.parse(JSON.stringify(picked))));
    expect(read.map((s) => s.seat)).toEqual(["SB", "BB", "BTN"]);
    expect(read[0].range).toBe("AA");
    expect(read[1]).toMatchObject({ range: "KK", stack: "55" });

    const fresh = defaultPloMultiwayDraft();
    expect(readPloMultiwayDraft(null)).toEqual(fresh);
    // A heads-up draft is not one of these.
    expect(readPloMultiwayDraft({ ...draft, mid: [] })).toEqual(fresh);
    // Seats out of order: the small blind cannot act after the big blind.
    expect(readPloMultiwayDraft({ ...draft, mid: [{ seat: "SB", range: "*" }] })).toEqual(fresh);
    expect(readPloMultiwayDraft({ ...draft, mid: [{ seat: "__proto__", range: "*" }] })).toEqual(fresh);
  });
});

/* ─────────────────────────── four players ─────────────────────────── */

type SentSizing = Record<
  string,
  { oop: { bets: number[]; raises: number[]; donks?: number[] }; ip: { bets: number[] }; max_raises: number }
>;

test.describe("four players open on a smaller tree", () => {
  test("hold'em: a 12bb pot, the flop and the turn bet, no raise, the river checked down", () => {
    expect(MULTIWAY_SMALL_TREE_SEATS).toBe(4);
    const tree = defaultMultiwayTree(4);
    expect(tree.seats.map((s) => [s.position, s.stack])).toEqual([
      ["SB", "97"],
      ["BB", "97"],
      ["CO", "97"],
      ["BTN", "97"],
    ]);
    // A 3bb open and three callers.
    expect(tree.pot).toBe("12");
    expect(tree.raisesAfterBet).toBe("0");
    expect([tree.first.flop.bet, tree.first.turn.bet, tree.first.river.bet]).toEqual(["50", "66", ""]);
    expect([tree.others.flop.bet, tree.others.turn.bet, tree.others.river.bet]).toEqual(["50", "66", ""]);
    // The first seat still leads the turn; nobody has a size on the river.
    expect([tree.first.turn.donk, tree.first.river.donk, tree.first.river.raise]).toEqual(["66", "", ""]);
    expect(multiwayDraftBlocker({ ...tree, board: NLHE_BOARD }, playerNames(4))).toBeNull();

    const sizing = (nlhe4Upload().engineTree as unknown as { bet_sizing: SentSizing }).bet_sizing;
    expect(sizing.river.oop.bets).toEqual([]);
    expect(sizing.river.ip.bets).toEqual([]);
    expect(sizing.turn.ip.bets).toEqual([66]);
    // The engine counts the bet itself: 1 is a bet nobody can raise.
    expect(["flop", "turn", "river"].map((s) => sizing[s].max_raises)).toEqual([1, 1, 1]);

    // Three players are what they were, and five start as four do.
    expect(defaultMultiwayTree(3).pot).toBe("9");
    expect(defaultMultiwayTree(3).raisesAfterBet).toBe("1");
    expect(defaultMultiwayTree(3).first.river.bet).toBe("66");
    expect(defaultMultiwayTree(5).first.river.bet).toBe("");
    expect(defaultMultiwayTree(5).pot).toBe("15");
  });

  test("hold'em: the default spot of four is exactly the committed fixture the other layers read", () => {
    pinned(NLHE4_FIXTURE, nlhe4Upload().body);
  });

  test("hold'em: a tree nobody edited follows the count, and one somebody did keeps what they typed", () => {
    // Untouched: three become four's default, and four become three's again.
    const four = withMultiwaySeatCount(defaultMultiwayTree(), 4);
    expect(four).toEqual(defaultMultiwayTree(4));
    expect(withMultiwaySeatCount(four, 3)).toEqual(defaultMultiwayTree());

    // The board and the stacks are not sizes: typing them leaves the tree a default.
    const dealt = withMultiwaySeatCount({ ...defaultMultiwayTree(), board: NLHE_BOARD }, 4);
    expect(dealt.first).toEqual(defaultMultiwayTree(4).first);
    expect(dealt.board).toBe(NLHE_BOARD);

    // A size somebody typed is theirs: every size stays, the river's too.
    const base = defaultMultiwayTree();
    const sized = { ...base, first: { ...base.first, flop: { ...base.first.flop, bet: "33" } } };
    const kept = withMultiwaySeatCount(sized, 4);
    expect(kept.first.flop.bet).toBe("33");
    expect(kept.first.river.bet).toBe("66");
    expect(kept.raisesAfterBet).toBe("1");
    // ... while the pot, which nobody touched, is four players'.
    expect(kept.pot).toBe("12");
    // The same for the raise count alone, and for a pot that was typed.
    expect(withMultiwaySeatCount({ ...base, raisesAfterBet: "2" }, 4).first.river.bet).toBe("66");
    expect(withMultiwaySeatCount({ ...base, pot: "20" }, 4).pot).toBe("20");
    expect(withMultiwaySeatCount({ ...base, pot: "20" }, 4).first.river.bet).toBe("");

    // A saved draft of four reads back as it was; what it lacks is four's default.
    const draft = { label: NLHE4_LABEL, tree: { ...defaultMultiwayTree(4), board: NLHE_BOARD } };
    expect(readMultiwayStandaloneDraft(JSON.parse(JSON.stringify(draft)))).toEqual(draft);
    const bare = { label: "", tree: { seats: draft.tree.seats } };
    expect(readMultiwayStandaloneDraft(JSON.parse(JSON.stringify(bare))).tree).toEqual(defaultMultiwayTree(4));
  });

  test("hold'em: a recorded hand's sizes replace a default and never add the river back", () => {
    const observed = [
      { street: "flop", role: "ip", kind: "bet", pct: 40, allIn: false },
      { street: "turn", role: "oop", kind: "bet", pct: 75, allIn: false },
      { street: "river", role: "ip", kind: "bet", pct: 80, allIn: false },
      { street: "river", role: "oop", kind: "donk", pct: 30, allIn: false },
    ] as Parameters<typeof multiwaySizesFromHand>[0];
    const four = multiwaySizesFromHand(observed, 4);
    expect(four.others.flop.bet).toBe("40");
    expect([four.first.turn.bet, four.first.turn.donk]).toEqual(["75", "75"]);
    expect(four.others.river).toEqual(defaultMultiwaySizes(4).others.river);
    expect(four.first.river).toEqual(defaultMultiwaySizes(4).first.river);
    // Three players bet the river by default, so the hand's size goes in.
    const three = multiwaySizesFromHand(observed, 3);
    expect(three.others.river.bet).toBe("80");
    expect(three.first.river.donk).toBe("30");
    expect(multiwaySizesFromHand(observed)).toEqual(three);
  });

  test("Pot-Limit Omaha: the same shape - the flop and the turn bet, no raise, the river checked down", () => {
    const draft = defaultPloMultiwayDraft(4);
    expect(ploSeatsOf(draft).map((s) => [s.seat, s.stack])).toEqual([
      ["SB", "97"],
      ["BB", "97"],
      ["CO", "97"],
      ["BTN", "97"],
    ]);
    expect(draft.pot).toBe("12");
    expect(draft.flopTree).toEqual(ploMultiwayFlopSizes(4));
    // The three-way tree with the flop's raise off and the river's boxes empty.
    expect(draft.flopTree.flop).toEqual({ ...ploMultiwayFlopSizes(3).flop, maxRaises: 0 });
    expect(ploMultiwayFlopSizes(3).flop.maxRaises).toBe(1);
    expect(draft.flopTree.turn).toEqual(ploMultiwayFlopSizes(3).turn);
    expect(draft.flopTree.river.oop.bet).toBe("");
    expect(draft.flopTree.river.ip.bet).toBe("");
    expect(ploMultiwayFlopSizes()).toEqual(ploMultiwayFlopSizes(3));
    expect(ploDraftBlocker({ ...draft, board: PLO_BOARD }, playerNames(4))).toBeNull();

    const sizing = (plo4Upload().engineTree as unknown as { bet_sizing: SentSizing }).bet_sizing;
    // Nobody raises: the engine's count is the opening bet alone, on every street.
    expect(["flop", "turn", "river"].map((s) => sizing[s].max_raises)).toEqual([1, 1, 1]);
    expect(sizing.turn.oop.donks).toEqual([66]);
    expect(sizing.river.oop.bets).toEqual([]);
    expect(sizing.river.ip.bets).toEqual([]);
    expect(sizing.river.oop.donks).toBeUndefined();
  });

  test("Pot-Limit Omaha: the default spot of four is exactly the committed fixture the other layers read", () => {
    pinned(PLO4_FIXTURE, plo4Upload().body);
  });

  test("Pot-Limit Omaha: an untouched draft follows the count, an edited one stays, a hand never adds the river", () => {
    const four = withPloMultiwaySeatCount(defaultPloMultiwayDraft(), 4);
    expect(four).toEqual(defaultPloMultiwayDraft(4));
    expect(withPloMultiwaySeatCount(four, 3)).toEqual(defaultPloMultiwayDraft());

    const base = defaultPloMultiwayDraft();
    const sized = {
      ...base,
      flopTree: { ...base.flopTree, flop: { ...base.flopTree.flop, maxRaises: 0 } },
    };
    const kept = withPloMultiwaySeatCount(sized, 4);
    expect(kept.flopTree.river.ip.bet).toBe("66");
    expect(kept.flopTree.flop.maxRaises).toBe(0);
    expect(kept.pot).toBe("12");
    expect(withPloMultiwaySeatCount({ ...base, pot: "20" }, 4).pot).toBe("20");

    // A saved draft of four reads back as it was.
    const saved = { ...defaultPloMultiwayDraft(4), board: PLO_BOARD, label: PLO4_LABEL };
    expect(readPloMultiwayDraft(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    // ... and still follows the count afterwards: storage does not make it "edited".
    const read = readPloMultiwayDraft(JSON.parse(JSON.stringify(defaultPloMultiwayDraft(4))));
    expect(withPloMultiwaySeatCount(read, 3).flopTree).toEqual(ploMultiwayFlopSizes(3));

    // A recorded hand of four: the river bet it saw is not a box the tree has.
    const spot = {
      seats: ["SB", "BB", "CO", "BTN"].map((position) => ({ position, stackMoney: 970, role: "flatCall" as const })),
      flopCards: ["Kh", "9h", "4c"],
      potMoney: 120,
      bigBlind: 10,
      observed: [
        { street: "flop", role: "ip", kind: "bet", pct: 40, allIn: false },
        { street: "river", role: "ip", kind: "bet", pct: 80, allIn: false },
        { street: "river", role: "oop", kind: "donk", pct: 30, allIn: false },
      ],
    } as Parameters<typeof ploMultiwayDraftFromHand>[0];
    const hand = ploMultiwayDraftFromHand(spot);
    expect(hand.flopTree.flop.ip.bet).toBe("40");
    expect(hand.flopTree.river).toEqual(ploMultiwayFlopSizes(4).river);
    expect(hand.flopTree.turn).toEqual(ploMultiwayFlopSizes(4).turn);
    // Three players at the flop keep the river and take the hand's size for it.
    const three = ploMultiwayDraftFromHand({ ...spot, seats: spot.seats.slice(1) });
    expect(three.flopTree.river.ip.bet).toBe("80");
    expect(three.flopTree.river.oop.donk).toBe("30");
  });
});

/* ───────────────────────── what the page is told ───────────────────────── */

test.describe("a seat count and where its tree starts", () => {
  const caps = readCapabilities(capabilities);
  const plo = caps.games.find((g) => g.id === "plo")!;

  test("three players start on the flop: the other streets are off, and say so", () => {
    const three = plo.players.find((p) => p.id === "3")!;
    expect(three.startsOn).toEqual(["flop"]);
    const [flop, turn, river] = plo.startingStreets.map((s) => forSeatCount(s, three, three.startsOn));
    expect(flop.enabled).toBe(true);
    expect(turn.enabled).toBe(false);
    expect(turn.reason).toBe("A tree of 3 players starts on the flop.");
    expect(river.enabled).toBe(false);
    // Heads-up takes every street the game lists.
    const two = plo.players.find((p) => p.id === "2")!;
    for (const street of plo.startingStreets) expect(forSeatCount(street, two, two.startsOn)).toBe(street);
  });

  test("a job of three is read a decision at a time, and promises no time it has not measured", () => {
    const job = { id: "j", game: "nlhe", seats: 3, status: "Extracting", queuePosition: null } as const;
    expect(jobStageText(job)).toBe("Reading the decisions");
    expect(jobSolutionUrl({ ...job, status: "Done" } as never)).toBe("/solutions/multiway?solve=j");
    expect(gameSolveTimeHint("nlhe", "htsolver", null, 3)).toBeNull();
    expect(gameSolveTimeHint("nlhe", "htsolver", 1500, 3)).toContain("25 min");
    // Heads-up keeps its measured fallback.
    expect(gameSolveTimeHint("nlhe", "htsolver", null, 2)).not.toBeNull();
  });
});

/* ──────────────────────────────── the page ──────────────────────────────── */

const LIMITS = {
  unlimited: false,
  maxOpenJobs: 1,
  dailyCap: 10,
  openJobs: 0,
  usedToday: 0,
  nextSlotUtc: null,
  refusal: null,
  refusalCode: null,
};

const JOB_ID = "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
const job = (status: string, extra: Record<string, unknown> = {}) => ({
  id: JOB_ID,
  status,
  kind: "standalone",
  game: "nlhe",
  seats: 3,
  label: NLHE_LABEL,
  board: "Ks7d2c",
  folder: "97SB_97BB_97BTN",
  lineKey: "Root",
  actingPos: "SB",
  isIcm: false,
  solver: "htsolver",
  queuePosition: status === "Queued" ? 1 : null,
  activeAhead: null,
  typicalSeconds: null,
  error: null,
  attemptCount: 1,
  resultStacks: "97SB_97BB_97BTN",
  resultNodeName: "101500_sa=0123456789abcdef_line=Root_pos=SB_icm=0",
  createdAtUtc: new Date(Date.now() - 95_000).toISOString(),
  claimedAtUtc: status === "Queued" ? null : new Date(Date.now() - 65_000).toISOString(),
  completedAtUtc: status === "Done" ? new Date().toISOString() : null,
  lastHeartbeatUtc: null,
  progress: null,
  ...extra,
});

const uploadOk = (extra: Record<string, unknown> = {}) => ({
  body: {
    ok: true,
    path: "gametrees/2026/12/10/dev-user/folder=97SB_97BB_97BTN/node.json",
    jobId: JOB_ID,
    deduped: false,
    solver: "htsolver",
    typicalSeconds: null,
    kind: "standalone",
    game: "nlhe",
    label: NLHE_LABEL,
    resultStacks: "97SB_97BB_97BTN",
    resultNodeName: "node",
    board: "Ks7d2c",
    ...extra,
  },
});

async function open(page: Page, solver: SolverFixture, stored: Record<string, string> = {}): Promise<ApiStub> {
  await page.addInitScript((items) => {
    try {
      window.localStorage.setItem("tourSeen", "1");
      window.localStorage.setItem("ht_dev_signed_in", "true");
      for (const [key, value] of Object.entries(items)) {
        if (window.localStorage.getItem(key) === null) window.localStorage.setItem(key, value);
      }
    } catch {
      /* not the app's document yet */
    }
  }, stored);
  const api = await stubSolverApi(page, { solver });
  await page.goto("/solver");
  return api;
}

const group = (page: Page, id: string) => page.getByTestId(`solver-${id}`);
const option = (page: Page, groupId: string, id: string) => group(page, groupId).locator(`[data-option="${id}"]`);
/** The one line that says who acts when; there is nothing to pick. */
const seatOrder = (page: Page) => page.getByTestId("solver-seat-order");
/** Every dropdown in the Spot pane: there are none, since nobody picks a seat. */
const spotSelects = (page: Page) => page.getByTestId("solver-pane-spot").locator("select");

test.describe("/solver with three players", () => {
  test("hold'em: a seat, a stack and a range each, and the upload is the committed fixture", async ({ page }) => {
    let jobs: unknown[] = [];
    const api = await open(page, {
      capabilities,
      standalone: () => ({ jobs, limits: LIMITS }),
      upload: uploadOk(),
    });

    // Heads-up until asked.
    await expect(option(page, "players", "2")).toHaveAttribute("aria-pressed", "true");
    await expect(seatOrder(page)).toHaveText("Acting order: Player 1, Player 0 (the button).");
    await option(page, "players", "3").click();
    await expect(option(page, "players", "3")).toHaveAttribute("aria-pressed", "true");

    // Three players, numbered in the order they act. Nobody picks a seat or
    // a street: the count is the whole choice, and the board says the street.
    await expect(seatOrder(page)).toHaveText("Acting order: Player 1, Player 2, Player 0 (the button).");
    await expect(spotSelects(page)).toHaveCount(0);
    await expect(group(page, "streets")).toHaveCount(0);

    // A stack a seat and the raise count, above the shared panel's own fields.
    const stacks = page.getByTestId("solver-multiway-stacks");
    await expect(stacks.locator("input")).toHaveCount(3);
    await expect(stacks.getByLabel("Player 1 stack behind, in big blinds")).toHaveValue("97");
    await expect(stacks.getByLabel("Player 0 stack behind, in big blinds")).toBeVisible();
    await expect(page.getByTestId("solver-multiway-raises")).toHaveValue("1");
    await expect(page.getByTestId("solver-multiway-note")).toContainText("two groups");
    await expect(page.getByTestId("solver-multiway-note")).toContainText("Player 1, who acts first");

    // The board is the one every form has: a river's five slots.
    await expect(page.getByTestId("tree-board").locator("button[data-slot]")).toHaveCount(5);
    await expect(page.getByTestId("tree-board-hint")).toBeVisible();
    await expect(page.getByTestId("solver-blocker")).toHaveText(PICK_BOARD);
    await expect(page.getByTestId("solver-submit")).toBeDisabled();
    await page.getByTestId("solver-name").fill(NLHE_LABEL);
    await page.getByLabel("Board").fill(NLHE_BOARD);
    await expect(page.getByTestId("tree-board-street")).toHaveAttribute("data-street", "flop");
    await expect(page.getByTestId("solver-blocker")).toHaveCount(0);

    // With nothing in the way, how it is solved is the worker's own sentence
    // for a tree of three: deals under a time budget, never the heads-up
    // accuracy target.
    await expect(page.getByText("as many sampled deals as its tree calls for")).toBeVisible();
    await expect(page.getByText("% of the pot or after")).toHaveCount(0);

    jobs = [job("Solving")];
    await page.getByTestId("solver-submit").click();
    await expect(page.getByTestId("toast")).toContainText("a decision at a time");
    // No time is promised for a solve nobody has measured.
    await expect(page.getByTestId("toast")).toContainText("when it is done.");

    expect(api.gameTrees).toHaveLength(1);
    expect(JSON.stringify(api.gameTrees[0], null, 1) + "\n").toBe(
      fs.readFileSync(NLHE_FIXTURE, "utf8").replace(/\r\n/g, "\n"),
    );

    // The row says how many players, and makes no promise either.
    const row = page.getByTestId("solver-job");
    await expect(row).toHaveCount(1);
    await expect(row.getByTestId("solver-job-seats")).toHaveText("3 players");
    await expect(row).not.toContainText("usually");
  });

  test("a finished solve of three opens a decision at a time, not in the library", async ({ page }) => {
    await open(page, { capabilities, standalone: { jobs: [job("Done")], limits: LIMITS } });
    const openLink = page.getByTestId("solver-job-open");
    await expect(openLink).toHaveAttribute("href", `/solutions/multiway?solve=${JOB_ID}`);
  });

  test("a player is a number on the form and a fixed seat in the upload, and a street may have no bet", async ({
    page,
  }) => {
    const api = await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS }, upload: uploadOk() });
    await option(page, "players", "3").click();

    await page.getByLabel("Board").fill(NLHE_BOARD);
    await page.getByTestId("solver-multiway-stacks").getByLabel("Player 2 stack behind, in big blinds").fill("40");
    // Nobody bets, on any street. That used to be refused; it is a hand
    // checked down, and what the solver is asked is who wins it.
    const bets = page.getByTestId("solver-pane-tree").getByLabel(/^(Bet|Donk) sizes, percent of pot$/);
    expect(await bets.count()).toBeGreaterThanOrEqual(6);
    for (const box of await bets.all()) await box.fill("");
    await expect(page.getByTestId("solver-blocker")).toHaveCount(0);
    await page.getByTestId("solver-submit").click();
    await expect(page.getByTestId("toast")).toContainText("Solve queued");

    const sent = api.gameTrees[0] as {
      engineTree: {
        players: { seat: string; stack: number; range: string }[];
        bet_sizing: Record<string, Record<string, { bets: number[] }>>;
      };
    };
    // Player 1, Player 2, Player 0: the blinds and the button, whatever the form calls them.
    expect(sent.engineTree.players.map((p) => [p.seat, p.stack])).toEqual([
      ["SB", 9700],
      ["BB", 4000],
      ["BTN", 9700],
    ]);
    // Three ranges, each the seat's own.
    expect(new Set(sent.engineTree.players.map((p) => p.range)).size).toBe(3);
    for (const street of ["flop", "turn", "river"]) {
      expect(sent.engineTree.bet_sizing[street].oop.bets).toEqual([]);
      expect(sent.engineTree.bet_sizing[street].ip.bets).toEqual([]);
    }
  });

  test("the choice and both drafts survive a reload, and two players is the form it always was", async ({ page }) => {
    await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } });
    await option(page, "players", "3").click();
    await page.getByTestId("solver-name").fill(NLHE_LABEL);
    await page.getByLabel("Board").fill(NLHE_BOARD);
    const lastStack = () =>
      page.getByTestId("solver-multiway-stacks").getByLabel("Player 0 stack behind, in big blinds");
    await lastStack().fill("55");

    await page.reload();
    await expect(option(page, "players", "3")).toHaveAttribute("aria-pressed", "true");
    await expect(lastStack()).toHaveValue("55");
    await expect(page.getByTestId("solver-name")).toHaveValue(NLHE_LABEL);
    await expect(page.getByTestId("solver-blocker")).toHaveCount(0);

    // Heads-up is another draft: no name, no flop, two players.
    await option(page, "players", "2").click();
    await expect(seatOrder(page)).toHaveText("Acting order: Player 1, Player 0 (the button).");
    await expect(page.getByTestId("solver-multiway-stacks")).toHaveCount(0);
    await expect(page.getByTestId("solver-name")).toHaveValue("");

    await option(page, "players", "3").click();
    await expect(page.getByTestId("solver-name")).toHaveValue(NLHE_LABEL);
  });

  test("Pot-Limit Omaha: the same form with a seat each, on the flop, and the upload is the committed fixture", async ({
    page,
  }) => {
    const api = await open(page, {
      capabilities,
      standalone: { jobs: [], limits: LIMITS },
      upload: uploadOk({ game: "plo", label: PLO_LABEL, board: "Kh9h4c" }),
    });
    await option(page, "games", "plo").click();
    // Heads-up, the board has a river's five slots and says the street.
    await expect(page.getByTestId("plo-board-hint")).toBeVisible();

    await option(page, "players", "3").click();
    await expect(option(page, "players", "3")).toHaveAttribute("aria-pressed", "true");
    // Three players have the same board: no street control, five slots, and
    // the street said once there are cards to say it.
    await expect(group(page, "streets")).toHaveCount(0);
    await expect(page.getByTestId("plo-board").locator("button[data-slot]")).toHaveCount(5);
    await expect(page.getByTestId("plo-board-hint")).toBeVisible();
    await expect(page.getByTestId("plo-board-street")).toHaveCount(0);

    await expect(page.getByTestId("plo-form")).toBeVisible();
    await expect(seatOrder(page)).toHaveText("Acting order: Player 1, Player 2, Player 0 (the button).");
    await expect(spotSelects(page)).toHaveCount(0);
    await expect(page.getByTestId("plo-seat-stacks").locator("input")).toHaveCount(3);
    await expect(page.getByTestId("plo-stack-0")).toHaveValue("97");
    await expect(page.getByTestId("plo-multiway-note")).toBeVisible();
    await expect(page.getByTestId("plo-sizing-flop")).toBeVisible();
    await expect(page.getByTestId("plo-sizing-river")).toBeVisible();

    await expect(page.getByTestId("solver-blocker")).toHaveText(PICK_BOARD);
    await page.getByTestId("solver-name").fill(PLO_LABEL);
    await page.getByLabel("Board").fill(PLO_BOARD);
    await expect(page.getByTestId("plo-board-street")).toHaveAttribute("data-street", "flop");
    await expect(page.getByTestId("solver-blocker")).toHaveCount(0);
    await expect(page.getByText("as many sampled deals as its tree calls for")).toBeVisible();
    await page.getByTestId("solver-submit").click();
    await expect(page.getByTestId("toast")).toContainText("opens on the PLO page");

    expect(api.gameTrees).toHaveLength(1);
    expect(JSON.stringify(api.gameTrees[0], null, 1) + "\n").toBe(
      fs.readFileSync(PLO_FIXTURE, "utf8").replace(/\r\n/g, "\n"),
    );

    // Back to two players: the heads-up draft, with its own board.
    await option(page, "players", "2").click();
    await expect(seatOrder(page)).toHaveText("Acting order: Player 1, Player 0 (the button).");
    await expect(page.getByTestId("plo-board-hint")).toBeVisible();
    await expect(page.getByLabel("Board")).toHaveValue("");
    await expect(page.getByTestId("plo-seat-stacks")).toHaveCount(0);
  });

  test("a fourth card is a turn, which no tree of three starts on yet: the board takes it and Solve says why", async ({
    page,
  }) => {
    await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } });
    await option(page, "players", "3").click();
    const blocker = page.getByTestId("solver-blocker");

    // Hold'em. The board is not held back to what can be solved: four cards
    // are a turn tree. Heads-up the solver starts one there, so what stands
    // in the way is the seat count's own reason, as it is for Omaha below.
    await page.getByLabel("Board").fill("Ks 7d 2c 9h");
    await expect(page.getByTestId("tree-board-street")).toHaveAttribute("data-street", "turn");
    await expect(page.getByTestId("solver-submit")).toBeDisabled();
    await expect(blocker).toHaveText(
      "The solver cannot start on the turn yet. A tree of 3 players starts on the flop."
    );
    // The card off again, and it is the flop that solves.
    await page.getByTestId("tree-board").getByTitle("Remove 9h").click();
    await expect(page.getByTestId("tree-board-street")).toHaveAttribute("data-street", "flop");
    await expect(blocker).toHaveCount(0);

    // Pot-Limit Omaha, still three players. Heads-up a PLO turn is on, so
    // here the reason is the seat count's: the draft follows its board (the
    // flop's sizes give way to the turn's) and Solve names the count.
    await option(page, "games", "plo").click();
    await expect(option(page, "players", "3")).toHaveAttribute("aria-pressed", "true");
    await page.getByLabel("Board").fill("Kh 9h 4c 2d");
    await expect(page.getByTestId("plo-board-street")).toHaveAttribute("data-street", "turn");
    await expect(page.getByTestId("plo-sizing-flop")).toHaveCount(0);
    await expect(page.getByTestId("plo-sizing-turn")).toBeVisible();
    await expect(page.getByTestId("solver-submit")).toBeDisabled();
    await expect(blocker).toHaveText(
      "The solver cannot start on the turn yet. A tree of 3 players starts on the flop."
    );
    // It is the same draft when the page is opened again: a turn, not a flop
    // the reader put back.
    await page.reload();
    await expect(page.getByLabel("Board")).toHaveValue("Kh 9h 4c 2d");
    await expect(page.getByTestId("plo-board-street")).toHaveAttribute("data-street", "turn");
    await expect(page.getByTestId("plo-sizing-turn")).toBeVisible();
    await page.getByTestId("plo-board").getByTitle("Remove 2d").click();
    await expect(page.getByTestId("plo-sizing-flop")).toBeVisible();
    await expect(blocker).toHaveCount(0);
  });

  test("a worker that carries two seats leaves three off, whatever was chosen last", async ({ page }) => {
    const WORKER = "This queue carries a hold'em flop heads-up.";
    const behind = structuredClone(capabilities) as { games: { id: string; players: Record<string, unknown>[] }[] };
    Object.assign(
      behind.games.find((g) => g.id === "nlhe")!.players.find((p) => p.id === "3")!,
      {
        enabled: false,
        restrictedBy: ["worker"],
        reasons: [{ layer: "worker", reason: WORKER }],
        reason: WORKER,
      },
    );
    await open(
      page,
      { capabilities: behind, standalone: { jobs: [], limits: LIMITS } },
      { "ht.solver.players.v1": "3" },
    );

    await expect(option(page, "players", "3")).toHaveAttribute("data-enabled", "false");
    await expect(option(page, "players", "2")).toHaveAttribute("aria-pressed", "true");
    // The heads-up form, which is what can be solved.
    await expect(seatOrder(page)).toHaveText("Acting order: Player 1, Player 0 (the button).");
    await expect(page.getByTestId("solver-multiway-stacks")).toHaveCount(0);
    await option(page, "players", "3").click({ force: true });
    await expect(page.getByTestId("solver-players-reason")).toContainText(WORKER);
  });

  /* The committed capabilities are a worker that carries three seats. Four
     is the same response with the worker's ceiling raised: nothing else in
     the page changes, which is the point of reading the count from it. */
  const withFour = () => {
    const caps = structuredClone(capabilities) as { games: { id: string; players: Record<string, unknown>[] }[] };
    for (const g of caps.games) {
      Object.assign(g.players.find((p) => p.id === "4")!, {
        enabled: true,
        restrictedBy: [],
        reasons: [],
        reason: null,
      });
    }
    return caps;
  };

  test("hold'em with four players: the smaller tree, said on the form, and the upload is the committed fixture", async ({
    page,
  }) => {
    const api = await open(page, {
      capabilities: withFour(),
      standalone: { jobs: [], limits: LIMITS },
      upload: uploadOk(),
    });
    await option(page, "players", "3").click();
    await expect(page.getByTestId("solver-multiway-raises")).toHaveValue("1");
    const pot = page.getByTestId("solver-pane-tree").getByLabel(/^Pot/);
    await expect(pot).toHaveValue("9");

    await option(page, "players", "4").click();
    await expect(seatOrder(page)).toHaveText("Acting order: Player 1, Player 2, Player 3, Player 0 (the button).");
    await expect(page.getByTestId("solver-multiway-stacks").locator("input")).toHaveCount(4);
    // The untouched tree of three became the tree four open on.
    await expect(page.getByTestId("solver-multiway-raises")).toHaveValue("0");
    await expect(pot).toHaveValue("12");
    const bets = page.getByTestId("solver-pane-tree").getByLabel(/^Bet sizes, percent of pot$/);
    expect((await Promise.all((await bets.all()).map((b) => b.inputValue()))).sort()).toEqual(
      ["", "", "50", "50", "66", "66"],
    );

    // Why the river is empty is behind the note's "i".
    await page.getByTestId("solver-multiway-note").getByRole("button").click();
    await expect(page.getByTestId("solver-multiway-small-tree")).toContainText("the river is checked down");
    // ... and so is what of the solve is ready when, in the worker's figures.
    await expect(page.getByTestId("solver-flop-streets")).toContainText("Its turns are worked out next");
    await expect(page.getByTestId("solver-flop-streets")).toContainText("every river, is worked out the first time");
    await page.keyboard.press("Escape");

    await page.getByTestId("solver-name").fill(NLHE4_LABEL);
    await page.getByLabel("Board").fill(NLHE_BOARD);
    await expect(page.getByTestId("solver-blocker")).toHaveCount(0);
    await page.getByTestId("solver-submit").click();
    await expect(page.getByTestId("toast")).toContainText("a decision at a time");
    expect(api.gameTrees).toHaveLength(1);
    expect(JSON.stringify(api.gameTrees[0], null, 1) + "\n").toBe(
      fs.readFileSync(NLHE4_FIXTURE, "utf8").replace(/\r\n/g, "\n"),
    );

    // Back to three: the draft was edited (a board, a name), its sizes were not.
    await option(page, "players", "3").click();
    await expect(page.getByTestId("solver-multiway-raises")).toHaveValue("1");
    await expect(pot).toHaveValue("9");
  });

  test("Pot-Limit Omaha with four players: the river starts empty, and the upload is the committed fixture", async ({
    page,
  }) => {
    const api = await open(page, {
      capabilities: withFour(),
      standalone: { jobs: [], limits: LIMITS },
      upload: uploadOk({ game: "plo", label: PLO4_LABEL, board: "Kh9h4c" }),
    });
    await option(page, "games", "plo").click();
    await option(page, "players", "4").click();
    await expect(seatOrder(page)).toHaveText("Acting order: Player 1, Player 2, Player 3, Player 0 (the button).");
    await expect(page.getByTestId("plo-seat-stacks").locator("input")).toHaveCount(4);
    await expect(page.getByTestId("plo-stack-3")).toHaveValue("97");
    // The river's block is there, with nothing in it.
    const river = page.getByTestId("plo-sizing-river");
    await expect(river).toBeVisible();
    for (const box of await river.locator("input").all()) await expect(box).toHaveValue("");

    await page.getByTestId("solver-name").fill(PLO4_LABEL);
    await page.getByLabel("Board").fill(PLO_BOARD);
    await expect(page.getByTestId("solver-blocker")).toHaveCount(0);
    await page.getByTestId("solver-submit").click();
    await expect(page.getByTestId("toast")).toContainText("opens on the PLO page");
    expect(api.gameTrees).toHaveLength(1);
    expect(JSON.stringify(api.gameTrees[0], null, 1) + "\n").toBe(
      fs.readFileSync(PLO4_FIXTURE, "utf8").replace(/\r\n/g, "\n"),
    );
  });
});
