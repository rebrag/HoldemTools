// Pure-function tests for the React-free halves of /solver:
// lib/solver/capabilities.ts (reading what the solver can run),
// lib/solver/standaloneSolve.ts (the hold'em spot, the upload, the job rows)
// and lib/solver/ploStandalone.ts (the Pot-Limit Omaha river, turn or flop and
// its upload).
// No browser; same harness as engine-tree.spec.ts.
//
// Three files tie this page to the rest of the system, and all are real output
// rather than something written for the test:
//
//   fixtures/solver-capabilities.json  the API's response for today's worker
//     report. backend/Tests/SolverCapabilitiesTests.cs produces it and fails
//     if it drifts, and that report is in turn real `engine capabilities`
//     output wrapped by the worker. So the reader here is tested against what
//     the API actually sends.
//
//   fixtures/solver-default-upload.json  the upload this page emits for its
//     default spot. It is what gets fed to the real engine (the worker's
//     compose_solve_config, `engine dry-run`, a solve, dump-streets and
//     ht_bundles) to prove the page's tree is one the engine accepts. Pinned
//     here so that proof is about the bytes the page sends. Regenerate with
//     WRITE_SOLVER_FIXTURE=1 after a deliberate change, and re-run that check.
//
//   fixtures/solver-nlhe-turn-upload.json, solver-nlhe-river-upload.json  the
//     same default tree with a fourth and a fifth board card: a hold'em tree
//     that starts on the turn or the river. The backend suite posts both
//     (LaterStreetSolveTests) and the worker's suite runs each through the
//     real engine and its own publishing code (test_later_streets). Written
//     by the same variable.
//
//   fixtures/solver-plo-upload.json  the same for a PLO river: the upload the
//     page emits for its default PLO spot. The backend suite posts this very
//     file (PloSolveTests) and the worker's suite builds a solve config from
//     its tree and runs the real engine over it (test_plo_job), so the three
//     layers agree about one set of bytes. Written by the same variable.
//
//   fixtures/solver-plo-turn-upload.json  and for a PLO turn: the form's
//     default turn spot, four board cards and sizing for two streets. Read by
//     the same two suites, for the same reason, and written the same way.
//
//   fixtures/solver-plo-flop-upload.json  and for a PLO flop: three board
//     cards, sizing for every street and OOP's leads after the flop. The
//     backend suite posts it (PloFlopSolveTests) and the worker's suite
//     composes a sampled solve from it and runs the real engine's dry-run
//     over it (test_plo_flop). Written the same way.
import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import capabilitiesFixture from "./fixtures/solver-capabilities.json" with { type: "json" };
import {
  PAGE_BUILDS,
  PAGE_GAMES,
  forPage,
  handSolveOffer,
  flopStreetsText,
  multiwaySettingsText,
  multiwaySolveSettings,
  layerList,
  pageBuilds,
  readCapabilities,
  solveSettingsText,
  solveTargetPct,
  streetSolveSettings,
  whyDisabled,
} from "../src/lib/solver/capabilities";
import { startStreetFor } from "../src/lib/solver/engineTree";
import {
  PLO_MAX_RANGE_CHARS,
  asPloStreet,
  buildPloUpload,
  engineMaxRaises,
  defaultPloDraft,
  ploBoardCards,
  ploBoardCount,
  ploDraftBlocker,
  ploOffersLead,
  ploRangeProblem,
  ploSizes,
  ploStreetSizes,
  ploStreetsFrom,
  ploStreetOfBoard,
  readPloDraft,
  withBoardStreet,
  withPloStreetSizes,
  type PloDraft,
} from "../src/lib/solver/ploStandalone";
import {
  DEFAULT_SEATS,
  buildStandaloneUpload,
  cleanLabel,
  defaultStandaloneParams,
  elapsedText,
  isOpenJob,
  isViewable,
  jobSolutionUrl,
  jobStageText,
  seatsValid,
} from "../src/lib/solver/standaloneSolve";
import { gameSolveTimeHint } from "../src/lib/solver/solveTimeHint";
import { POSTFLOP_ORDER } from "../src/lib/solver/treeConfig";

/* These run once, not per browser project. */
test.skip(({ isMobile }) => !!isMobile, "pure logic - desktop project only");

const here = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_FIXTURE = path.join(here, "fixtures", "solver-default-upload.json");
const TURN_UPLOAD_FIXTURE = path.join(here, "fixtures", "solver-nlhe-turn-upload.json");
const RIVER_UPLOAD_FIXTURE = path.join(here, "fixtures", "solver-nlhe-river-upload.json");
const PLO_UPLOAD_FIXTURE = path.join(here, "fixtures", "solver-plo-upload.json");
const PLO_TURN_UPLOAD_FIXTURE = path.join(here, "fixtures", "solver-plo-turn-upload.json");
const PLO_FLOP_UPLOAD_FIXTURE = path.join(here, "fixtures", "solver-plo-flop-upload.json");

/** The spot the upload fixture is: the page's defaults on a dry king-high flop. */
const DEFAULT_FLOP = ["Ks", "7d", "2c"];
const DEFAULT_LABEL = "BTN vs BB, single-raised pot";
const defaultUpload = () =>
  buildStandaloneUpload({
    params: defaultStandaloneParams(),
    boardCards: DEFAULT_FLOP,
    seats: DEFAULT_SEATS,
    label: DEFAULT_LABEL,
  });

/* ───────────────────────────── capabilities ───────────────────────────── */

test.describe("reading the API's capabilities response", () => {
  const caps = readCapabilities(capabilitiesFixture);
  const game = (id: string) => caps.games.find((g) => g.id === id)!;

  test("today: No-Limit Hold'em and Pot-Limit Omaha from the flop, turn or river heads-up, or a flop three-handed", () => {
    expect(caps.available).toBe(true);
    expect(caps.unavailableReason).toBeNull();
    expect(caps.solver).toBe("htsolver");
    expect(caps.engine).toEqual({ version: "0.1.0", build: "fixture" });

    const nlhe = game("nlhe");
    expect(nlhe).toMatchObject({ label: "No-Limit Hold'em", enabled: true, restrictedBy: [] });
    // Two players, or three: every layer carries a three-way flop, and the
    // response says where a tree of that many starts.
    expect(nlhe.players.filter((p) => p.enabled).map((p) => p.id)).toEqual(["2", "3"]);
    expect(nlhe.players[0].startsOn).toBeNull();
    expect(nlhe.players[1].startsOn).toEqual(["flop"]);
    // Heads-up a hold'em tree starts on any street: a turn or a river is a
    // library board whose root is that street (the monorepo CLAUDE.md).
    expect(nlhe.startingStreets.map((s) => [s.id, s.enabled, s.restrictedBy])).toEqual([
      ["flop", true, []],
      ["turn", true, []],
      ["river", true, []],
    ]);
    // Every seat count the engine knows is still drawn, so the page can say why not.
    expect(nlhe.players.map((p) => p.id)).toEqual(["2", "3", "4", "5", "6", "7", "8", "9"]);

    // The engine, the worker and the upload all carry a heads-up PLO river,
    // a turn with its river, and - on the sampled core, which the worker now
    // runs for it - a flop.
    const plo = game("plo");
    expect(plo).toMatchObject({ label: "Pot-Limit Omaha", enabled: true, restrictedBy: [] });
    // Heads-up, or three players on a flop. Four to six the engine deals
    // and the upload takes; the worker has not been measured at them.
    expect(plo.players.map((p) => [p.id, p.enabled])).toEqual([
      ["2", true],
      ["3", true],
      ["4", false],
      ["5", false],
      ["6", false],
    ]);
    expect(plo.players[0].startsOn).toBeNull();
    expect(plo.players[1].startsOn).toEqual(["flop"]);
    expect(plo.players[2].restrictedBy).toEqual(["worker"]);
    expect(plo.startingStreets.map((s) => [s.id, s.enabled, s.restrictedBy])).toEqual([
      ["flop", true, []],
      ["turn", true, []],
      ["river", true, []],
    ]);
  });

  test("everything ruled out says which layers rule it out, and why", () => {
    // Four seats: the engine deals them and the upload takes them; the
    // worker has not been measured at them yet, and is the one layer named.
    const four = game("nlhe").players.find((p) => p.id === "4")!;
    expect(four.enabled).toBe(false);
    expect(four.restrictedBy).toEqual(["worker"]);
    expect(whyDisabled(four)).toContain("the seat count this worker has been measured at");
    // Two layers are named together.
    const both = { ...four, restrictedBy: ["worker", "api"] };
    expect(whyDisabled(both)).toContain("Still to change: the solver worker and the site.");
  });

  test("the page adds its own limit: it only draws what it can build", () => {
    // Say the whole system could run ten seats tomorrow. This build of the
    // page draws a range card a seat for nine, so the option stays off here.
    const enabledTen = { ...game("nlhe").players[1], id: "10", label: "10 players" };
    expect(enabledTen.enabled).toBe(true);
    const offered = forPage(enabledTen, pageBuilds("nlhe").players);
    expect(offered.enabled).toBe(false);
    expect(offered.restrictedBy).toEqual(["page"]);
    expect(whyDisabled(offered)).toBe("This version of the page cannot build it yet.");

    // What it can build passes through untouched, and so does anything already off.
    expect(forPage(game("nlhe").players[0], pageBuilds("nlhe").players)).toBe(game("nlhe").players[0]);
    expect(forPage(game("plo"), PAGE_GAMES)).toBe(game("plo"));
    const turn = game("nlhe").startingStreets.find((s) => s.id === "turn")!;
    expect(forPage(turn, pageBuilds("nlhe").startingStreets)).toBe(turn);
  });

  test("what the page can build is per game: a flop, turn or river for both, on a board of five slots", () => {
    expect(PAGE_GAMES).toEqual(["nlhe", "plo"]);
    // The seat counts are the most each form can draw; how many are offered
    // is the API's answer.
    expect(PAGE_BUILDS.nlhe).toEqual({
      players: ["2", "3", "4", "5", "6", "7", "8", "9"],
      startingStreets: ["flop", "turn", "river"],
    });
    expect(PAGE_BUILDS.plo).toEqual({
      players: ["2", "3", "4", "5", "6"],
      startingStreets: ["flop", "turn", "river"],
    });

    // The page narrows neither game's streets: what is on or off is the
    // system's verdict, untouched.
    for (const id of ["nlhe", "plo"]) {
      for (const street of game(id).startingStreets) {
        expect(forPage(street, pageBuilds(id).startingStreets)).toBe(street);
      }
    }
    // A hold'em turn is on, because every layer carries one and this build
    // has the form for it.
    const nlheTurn = game("nlhe").startingStreets.find((s) => s.id === "turn")!;
    expect(nlheTurn.enabled).toBe(true);
    expect(forPage(nlheTurn, pageBuilds("nlhe").startingStreets).enabled).toBe(true);
    // Against a worker from before it, it is off for the reason that worker
    // gave, not for one of the page's: the board still takes the fourth card.
    const flopOnly =
      "The worker publishes a flop with its turns and serves rivers on demand, so a tree has to start on the flop.";
    const behind = {
      ...nlheTurn,
      enabled: false,
      restrictedBy: ["worker"],
      reasons: [{ layer: "worker", reason: flopOnly }],
      reason: flopOnly,
    };
    const offered = forPage(behind, pageBuilds("nlhe").startingStreets);
    expect(offered).toBe(behind);
    expect(whyDisabled(offered)).toBe(flopOnly);
    // A street this build has never heard of still stays off here.
    const nlheFlop = game("nlhe").startingStreets.find((s) => s.id === "flop")!;
    const preflop = { ...nlheFlop, id: "preflop", label: "Preflop" };
    expect(forPage(preflop, pageBuilds("nlhe").startingStreets).restrictedBy).toEqual(["page"]);

    // A game with no form builds nothing - and a name borrowed from Object
    // (a response can say anything) is not a game.
    expect(pageBuilds("plo5")).toEqual({ players: [], startingStreets: [] });
    expect(pageBuilds("constructor")).toEqual({ players: [], startingStreets: [] });
  });

  test("a game closed to this account is off for one reason, in the API's words", () => {
    // What the API answers a non-admin while Solve:Plo:Enabled is off.
    const reason = "Pot-Limit Omaha solves are not open to every account yet.";
    const closed = structuredClone(capabilitiesFixture) as { games: Record<string, unknown>[] };
    Object.assign(closed.games.find((g) => g.id === "plo")!, {
      enabled: false,
      restrictedBy: ["api"],
      reasons: [{ layer: "api", reason }],
      reason,
    });
    const plo = readCapabilities(closed).games.find((g) => g.id === "plo")!;
    expect(plo.enabled).toBe(false);
    // One layer, so nothing is "still to change": the sentence stands alone.
    expect(whyDisabled(plo)).toBe(reason);
    expect(readCapabilities(closed).games.find((g) => g.id === "nlhe")!.enabled).toBe(true);
  });

  test("a recorded hand is offered what the API says a hand can be solved as", () => {
    // Today: a Pot-Limit Omaha hand that was heads-up or three-handed to the
    // flop, and a hold'em hand with three players there. Heads-up hold'em is
    // not asked here - its offer predates capabilities.
    expect(caps.handHistory.map((g) => [g.id, g.enabled, g.players.map((p) => p.id)])).toEqual([
      ["nlhe", true, ["3", "4", "5", "6", "7", "8", "9"]],
      ["plo", true, ["2", "3", "4", "5", "6"]],
    ]);
    expect(handSolveOffer(caps, "plo", 2)).toMatchObject({ id: "2", enabled: true });
    // Omaha's third seat is on as hold'em's is, and its fourth waits on the worker.
    expect(handSolveOffer(caps, "plo", 3)).toMatchObject({ id: "3", enabled: true });
    expect(handSolveOffer(caps, "plo", 4)).toMatchObject({ id: "4", enabled: false, restrictedBy: ["worker"] });
    expect(handSolveOffer(caps, "plo", 7)).toBeNull();
    // A three-way PLO flop takes the multiway figures, on Omaha's own buckets.
    expect(multiwaySolveSettings(caps, "plo", 3)).toEqual({
      minSeats: 3,
      deals: 1_500_000_000,
      maxSeconds: 2700,
      core: "sampled",
      abstraction: "monker_plo",
    });
    expect(multiwaySolveSettings(caps, "plo", 2)).toBeNull();
    // Three players are on; four are named and off until the worker takes them.
    expect(handSolveOffer(caps, "nlhe", 3)).toMatchObject({ id: "3", enabled: true });
    expect(handSolveOffer(caps, "nlhe", 4)).toMatchObject({ id: "4", enabled: false, restrictedBy: ["worker"] });
    // A multiway flop is solved to a number of deals, and the response says how many.
    expect(multiwaySolveSettings(caps, "nlhe", 3)).toEqual({
      minSeats: 3,
      deals: 1_500_000_000,
      maxSeconds: 2700,
      core: "sampled",
      abstraction: "monker",
    });
    expect(multiwaySolveSettings(caps, "nlhe", 2)).toBeNull();
    expect(multiwaySettingsText(caps, "nlhe", 3)).toContain("at most 1.5 billion");
    // Anything the API did not name is no offer: more players, another game,
    // a name borrowed from Object.
    expect(handSolveOffer(caps, "plo5", 2)).toBeNull();
    expect(handSolveOffer(caps, "nlhe", 2)).toBeNull();
    expect(handSolveOffer(caps, "constructor", 2)).toBeNull();

    // An API from before the key, and junk in it, name nothing.
    const older = structuredClone(capabilitiesFixture) as Record<string, unknown>;
    delete older.handHistory;
    expect(readCapabilities(older).handHistory).toEqual([]);
    expect(handSolveOffer(readCapabilities(older), "plo", 2)).toBeNull();
    older.handHistory = { games: [null, 7, { label: "no id" }, { id: "plo", enabled: "yes", players: "two" }] };
    expect(readCapabilities(older).handHistory).toMatchObject([{ id: "plo", enabled: false, players: [] }]);

    // A verdict that is off is returned as it is, with its reason, so the
    // caller can tell "no" from "never heard of it"; the recorder offers on
    // neither. And with no solver there is no offer at all.
    const closed = structuredClone(capabilitiesFixture) as unknown as {
      handHistory: { games: { id: string; players: Record<string, unknown>[] }[] };
    };
    const closedPlo = closed.handHistory.games.find((g) => g.id === "plo")!;
    Object.assign(closedPlo.players[0], { enabled: false, restrictedBy: ["api"] });
    expect(handSolveOffer(readCapabilities(closed), "plo", 2)).toMatchObject({ enabled: false, restrictedBy: ["api"] });
    expect(handSolveOffer({ ...caps, available: false }, "plo", 2)).toBeNull();
  });

  test("the worker's own settings are printed, never invented", () => {
    expect(solveSettingsText(caps)).toBe(
      "A solve stops at 0.2% of the pot or after 30 min, whichever comes first."
    );
    expect(solveSettingsText({ ...caps, solve: null })).toBeNull();
    expect(
      solveSettingsText({
        ...caps,
        solve: { targetExploitablePct: null, timeoutSeconds: 600, perGame: [], turnsAtSolve: null },
      })
    ).toBe("A solve stops after 10 min, whichever comes first.");
  });

  test("what of a flop is ready when is the worker's to say, and no wait is promised for the rest", () => {
    // The worker works out a flop's most played turns itself, right after
    // the solve, within a budget of streets and of minutes it states.
    const turns = caps.solve!.turnsAtSolve!;
    expect(turns.maxStreets).toBeGreaterThan(0);
    expect(turns.maxSeconds).toBeGreaterThan(0);
    expect(turns.wholeRanges).toBe(true);
    const minutes = Math.max(1, Math.round(turns.maxSeconds! / 60));
    expect(flopStreetsText(caps)).toBe(
      "The flop is ready when the solve is. Its turns are worked out next, the ones behind the most played flop lines first: " +
        `up to ${turns.maxStreets.toLocaleString("en-US")} of them, for at most ${minutes} min. ` +
        "Any other turn, and every river, is worked out the first time you deal its card."
    );

    // An API or a worker from before the key, a worker set to work out none
    // ahead, and no answer at all: the sentence that is true of any worker.
    const plain = "The flop is ready when the solve is; each turn and river is worked out the first time you deal its card.";
    const older = structuredClone(capabilitiesFixture) as { solve: Record<string, unknown> };
    delete older.solve.turnsAtSolve;
    expect(readCapabilities(older).solve!.turnsAtSolve).toBeNull();
    expect(flopStreetsText(readCapabilities(older))).toBe(plain);
    expect(flopStreetsText(null)).toBe(plain);
    expect(flopStreetsText({ ...caps, solve: null })).toBe(plain);
    // Junk in the key is dropped, not thrown on.
    for (const junk of [0, "600", [], { maxStreets: 0 }, { maxStreets: "many" }, { maxSeconds: 300 }]) {
      older.solve.turnsAtSolve = junk;
      expect(readCapabilities(older).solve!.turnsAtSolve).toBeNull();
    }
    // A budget with no minutes stated still names its streets.
    older.solve.turnsAtSolve = { maxStreets: 120, wholeRanges: false };
    expect(readCapabilities(older).solve!.turnsAtSolve).toEqual({ maxStreets: 120, maxSeconds: null, wholeRanges: false });
    expect(flopStreetsText(readCapabilities(older))).toContain("up to 120 of them. Any other turn");

    // Neither sentence names how long a street takes when it is worked out
    // on request: that has not been measured on the real queue.
    for (const said of [flopStreetsText(caps), plain]) expect(said).not.toMatch(/second/);
  });

  test("a game and a street that are solved to their own accuracy say so", () => {
    // The worker solves a PLO river ten times further than a hold'em flop,
    // and a PLO turn - hundreds of times the work - less far than its river.
    expect(solveTargetPct(caps, "nlhe", "flop")).toBe(0.2);
    // A hold'em turn or river is seconds of work, so each is solved further
    // than the flop: the worker names a target for each.
    expect(solveTargetPct(caps, "nlhe", "turn")).toBe(0.05);
    expect(solveTargetPct(caps, "nlhe", "river")).toBe(0.02);
    expect(solveSettingsText(caps, "nlhe", "turn")).toBe(
      "A solve stops at 0.05% of the pot or after 30 min, whichever comes first."
    );
    expect(solveSettingsText(caps, "nlhe", "flop")).toBe(
      "A solve stops at 0.2% of the pot or after 30 min, whichever comes first."
    );
    expect(solveTargetPct(caps, "plo", "river")).toBe(0.02);
    expect(solveTargetPct(caps, "plo", "turn")).toBe(0.1);
    expect(solveSettingsText(caps, "plo", "river")).toBe(
      "A solve stops at 0.02% of the pot or after 30 min, whichever comes first."
    );
    expect(solveSettingsText(caps, "plo", "turn")).toBe(
      "A solve stops at 0.1% of the pot or after 30 min, whichever comes first."
    );
    // A game nobody named is solved to the one target, and so is a name
    // borrowed from Object.
    expect(solveTargetPct(caps, "plo5", "river")).toBe(0.2);
    expect(solveTargetPct(caps, "constructor", "toString")).toBe(0.2);

    // A flop is solved on sampled deals to a time budget, not to an accuracy:
    // the game's target is not its, and the page says what it is instead.
    expect(streetSolveSettings(caps, "plo", "flop")).toEqual({
      street: "flop",
      targetExploitablePct: null,
      deals: 1_000_000_000,
      maxSeconds: 2700,
      core: "sampled",
      abstraction: "monker_plo",
    });
    expect(solveTargetPct(caps, "plo", "flop")).toBeNull();
    expect(solveSettingsText(caps, "plo", "flop")).toBe(
      "A solve runs as many sampled deals as its tree calls for, at most 1 billion, or 45 min, " +
        "whichever comes first, with similar hands grouped. " +
        "Its accuracy is not measured on each solve."
    );
    expect(streetSolveSettings(caps, "nlhe", "flop")).toBeNull();

    // An API or a worker from before the key: one target stands for everything.
    const older = structuredClone(capabilitiesFixture) as { solve: Record<string, unknown> };
    delete older.solve.perGame;
    expect(readCapabilities(older).solve).toEqual({
      targetExploitablePct: 0.2,
      timeoutSeconds: 1800,
      perGame: [],
      turnsAtSolve: caps.solve!.turnsAtSolve,
    });
    expect(solveTargetPct(readCapabilities(older), "plo", "turn")).toBe(0.2);
    // Junk in it is dropped, not thrown on.
    older.solve.perGame = {
      plo: { targetExploitablePct: "tiny", perStreet: { turn: null, flop: { deals: "many" }, river: { targetExploitablePct: 0.05 } } },
      x: 7,
    };
    expect(readCapabilities(older).solve!.perGame).toEqual([
      {
        game: "plo",
        targetExploitablePct: null,
        perStreet: [
          { street: "river", targetExploitablePct: 0.05, deals: null, maxSeconds: null, core: null, abstraction: null },
        ],
        multiway: null,
      },
      { game: "x", targetExploitablePct: null, perStreet: [], multiway: null },
    ]);
    expect(solveTargetPct(readCapabilities(older), "plo", "turn")).toBe(0.2);
  });

  test("layers are named in plain words, and an unknown one as the API named it", () => {
    expect(layerList(["engine"])).toBe("the solver engine");
    expect(layerList(["worker", "api"])).toBe("the solver worker and the site");
    expect(layerList(["engine", "licensing", "api"])).toBe("the solver engine, licensing and the site");
  });
});

test.describe("a response this build has never seen", () => {
  test("an unknown future value is a disabled, labelled option", () => {
    const caps = readCapabilities({
      schema: 1,
      available: true,
      solver: "htsolver",
      someNewTopLevelField: { anything: true },
      games: [
        {
          id: "shortdeck",
          // no label: the id stands in
          enabled: false,
          restrictedBy: ["worker", "licensing"],
          reasons: [{ layer: "licensing", reason: "Not licensed here yet." }, { junk: 1 }, null],
          newPerGameField: 7,
          players: [{ id: "2", label: "Heads-up", enabled: true }, { label: "no id" }, 5, null],
          startingStreets: [{ id: "bomb_pot", label: "Bomb pot", enabled: "yes" }],
        },
        null,
        "nlhe",
        { label: "a game with no id" },
      ],
    });

    expect(caps.available).toBe(true);
    expect(caps.games).toHaveLength(1);
    const g = caps.games[0];
    expect(g).toMatchObject({ id: "shortdeck", label: "shortdeck", enabled: false });
    expect(g.reason).toBe("Not licensed here yet.");
    expect(whyDisabled(g)).toBe(
      "Not licensed here yet. Still to change: the solver worker and licensing."
    );
    expect(g.players.map((p) => p.id)).toEqual(["2"]);
    // "yes" is not true: a verdict that is not an explicit true is not an offer.
    expect(g.startingStreets[0]).toMatchObject({ id: "bomb_pot", enabled: false });
  });

  test("anything unreadable is an unavailable solver, never a throw", () => {
    for (const raw of [null, undefined, "nope", 42, [], { games: "not a list" }]) {
      const caps = readCapabilities(raw);
      expect(caps.available).toBe(false);
      expect(caps.unavailableReason).toBeTruthy();
      expect(Array.isArray(caps.games)).toBe(true);
    }
    // available has to be an explicit true.
    expect(readCapabilities({ available: "true", games: [] }).available).toBe(false);
    expect(readCapabilities({ available: false, unavailableReason: "Worker is down." }).unavailableReason).toBe(
      "Worker is down."
    );
  });

  test("a newer response schema is not guessed at", () => {
    const caps = readCapabilities({ ...capabilitiesFixture, schema: 2 });
    expect(caps.available).toBe(false);
    expect(caps.unavailableReason).toContain("Reload");
  });
});

/* ──────────────────────────────── the spot ──────────────────────────────── */

test.describe("seats", () => {
  test("nobody picks a position: every heads-up tree is the big blind against the button", () => {
    // The labels the API, the library and the workers key a heads-up tree
    // on. The form names the players by number instead (playerNames below).
    expect(DEFAULT_SEATS).toEqual({ oop: "BB", ip: "BTN" });
    expect(POSTFLOP_ORDER.indexOf(DEFAULT_SEATS.oop)).toBeLessThan(POSTFLOP_ORDER.indexOf(DEFAULT_SEATS.ip));
    expect(seatsValid({ oop: "BB", ip: "BTN" })).toBe(true);
    expect(seatsValid({ oop: "BTN", ip: "BB" })).toBe(false);
    expect(seatsValid({ oop: "BB", ip: "BB" })).toBe(false);
  });
});

test.describe("the upload", () => {
  test("the default spot is exactly the committed fixture the engine was run on", () => {
    const upload = defaultUpload();
    const json = JSON.stringify(upload.body, null, 1) + "\n";
    if (process.env.WRITE_SOLVER_FIXTURE === "1") {
      fs.writeFileSync(UPLOAD_FIXTURE, json);
      return;
    }
    expect(json).toBe(fs.readFileSync(UPLOAD_FIXTURE, "utf8").replace(/\r\n/g, "\n"));
  });

  test("it is a standalone upload: the API derives where the board goes", () => {
    const { body, engineTree } = defaultUpload();
    expect(body.kind).toBe("standalone");
    expect(body.label).toBe(DEFAULT_LABEL);
    // Deliberately empty: for this kind the API ignores them and reads the tree.
    expect(body).toMatchObject({ folder: "", line: [], actingPos: "", alivePositions: [], isICM: false });
    // The page never picks the solver, and sends no seats or hand id.
    expect(body).not.toHaveProperty("solver");
    expect(body).not.toHaveProperty("seats");
    expect(body).not.toHaveProperty("handHistoryId");
    expect(body.engineTree).toBe(engineTree);
  });

  test("the Pio text and the engine tree describe the same spot", () => {
    const { body, engineTree } = defaultUpload();
    const line = (key: string) =>
      body.text.split("\n").find((l) => l.startsWith(`#${key}#`))!.slice(key.length + 2);

    expect(line("Board")).toBe(engineTree.board);
    expect(engineTree.board).toBe("Ks 7d 2c");
    expect(Number(line("Pot"))).toBe(engineTree.pot);
    expect(engineTree.pot).toBe(550);
    expect(engineTree.chip_scale).toBe(100);
    expect(engineTree.game).toBe("nlhe");

    // Two players, OOP first, labelled with the positions the page chose.
    expect(engineTree.players.map((p) => p.seat)).toEqual(["BB", "BTN"]);
    for (const p of engineTree.players) expect(p.stack).toBe(Number(line("EffectiveStacks")));
    expect(engineTree.players[0].range).toBe(line("Range0"));
    expect(engineTree.players[1].range).toBe(line("Range1"));
    expect(line("Range0").length).toBeGreaterThan(100);

    // Every street has sizing, and only keys the API whitelists and the
    // engine reads (IP never carries a donk).
    expect(Object.keys(engineTree.bet_sizing).sort()).toEqual(["flop", "river", "turn"]);
    for (const street of Object.values(engineTree.bet_sizing)) {
      expect(Object.keys(street!.ip).sort()).toEqual(["add_allin", "bets", "no_3bet", "raises"]);
      expect(Object.keys(street!.oop).sort()).toEqual(["add_allin", "bets", "donks", "no_3bet", "raises"]);
    }
  });

  test("a spot that is not one is refused before anything is sent", () => {
    const params = defaultStandaloneParams();
    expect(() =>
      buildStandaloneUpload({ params, boardCards: DEFAULT_FLOP, seats: { oop: "BTN", ip: "BB" }, label: "x" })
    ).toThrow(/does not act before/);
    expect(() =>
      buildStandaloneUpload({ params, boardCards: ["Ks", "7d"], seats: DEFAULT_SEATS, label: "x" })
    ).toThrow(/three to five different board cards/);
    expect(() =>
      buildStandaloneUpload({ params, boardCards: ["Ks", "Ks", "2c"], seats: DEFAULT_SEATS, label: "x" })
    ).toThrow(/three to five different board cards/);
    expect(() =>
      buildStandaloneUpload({
        params,
        boardCards: ["Ks", "7d", "2c", "9h", "4s", "3d"],
        seats: DEFAULT_SEATS,
        label: "x",
      })
    ).toThrow(/three to five different board cards/);
    expect(() =>
      buildStandaloneUpload({
        params: { ...params, potChips: 550.5 },
        boardCards: DEFAULT_FLOP,
        seats: DEFAULT_SEATS,
        label: "x",
      })
    ).toThrow(/whole chips/);
  });

  test("the board says the street: a fourth card is a turn tree, a fifth a river", () => {
    expect([0, 2, 3, 4, 5].map(startStreetFor)).toEqual(["flop", "flop", "flop", "turn", "river"]);

    const params = defaultStandaloneParams();
    const upload = (boardCards: string[]) =>
      buildStandaloneUpload({ params, boardCards, seats: DEFAULT_SEATS, label: "x" });
    const flop = upload(DEFAULT_FLOP);
    const turn = upload([...DEFAULT_FLOP, "9h"]);
    const river = upload([...DEFAULT_FLOP, "9h", "4s"]);

    // The whole board, in both descriptions of the spot.
    expect(turn.engineTree.board).toBe("Ks 7d 2c 9h");
    expect(turn.body.text).toContain("#Board#Ks 7d 2c 9h");
    expect(river.engineTree.board).toBe("Ks 7d 2c 9h 4s");
    expect(river.body.text).toContain("#Board#Ks 7d 2c 9h 4s");
    // Sizing for the street the tree starts on and those after it, no other.
    expect(Object.keys(flop.engineTree.bet_sizing).sort()).toEqual(["flop", "river", "turn"]);
    expect(Object.keys(turn.engineTree.bet_sizing).sort()).toEqual(["river", "turn"]);
    expect(Object.keys(river.engineTree.bet_sizing)).toEqual(["river"]);
    // Nothing else about the spot moves with the board.
    expect(turn.engineTree.players).toEqual(flop.engineTree.players);
    expect(turn.engineTree.pot).toBe(flop.engineTree.pot);
  });

  test("the default tree on a turn and on a river is exactly the fixtures the other layers read", () => {
    // The page's defaults with a fourth and a fifth board card: the spots the
    // backend suite posts, and the worker's suite solves with the real engine.
    const params = defaultStandaloneParams();
    const cases: [string, string[], string][] = [
      [TURN_UPLOAD_FIXTURE, [...DEFAULT_FLOP, "5h"], "BTN vs BB, turn"],
      [RIVER_UPLOAD_FIXTURE, [...DEFAULT_FLOP, "5h", "9s"], "BTN vs BB, river"],
    ];
    for (const [file, boardCards, label] of cases) {
      const upload = buildStandaloneUpload({ params, boardCards, seats: DEFAULT_SEATS, label });
      const json = JSON.stringify(upload.body, null, 1) + "\n";
      if (process.env.WRITE_SOLVER_FIXTURE === "1") {
        fs.writeFileSync(file, json);
        continue;
      }
      expect(json).toBe(fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n"));
    }
  });

  test("the name is tidied the way the API tidies it", () => {
    expect(cleanLabel("  3bet   pot,\tdeep \n ")).toBe("3bet pot, deep");
    expect(cleanLabel("x".repeat(200))).toHaveLength(60);
    expect(cleanLabel("   ")).toBe("");
  });
});

/* ───────────────────────────── a PLO river ─────────────────────────────── */

test.describe("a Pot-Limit Omaha river", () => {
  /** The spot the PLO upload fixture is: the form's defaults on a dry board. */
  const PLO_BOARD = "Ah Kd 7c 4s 2d";
  const PLO_LABEL = "BTN vs BB, river";
  const draft = (extra: Partial<PloDraft> = {}): PloDraft => ({
    ...defaultPloDraft(),
    board: PLO_BOARD,
    label: PLO_LABEL,
    ...extra,
  });

  test("the default draft is one board away from a solve", () => {
    expect(ploDraftBlocker(defaultPloDraft())).toBe("Pick the five board cards.");
    expect(ploDraftBlocker(draft())).toBeNull();
  });

  test("the default spot is exactly the committed fixture the other layers read", () => {
    const json = JSON.stringify(buildPloUpload(draft()).body, null, 1) + "\n";
    if (process.env.WRITE_SOLVER_FIXTURE === "1") {
      fs.writeFileSync(PLO_UPLOAD_FIXTURE, json);
      return;
    }
    expect(json).toBe(fs.readFileSync(PLO_UPLOAD_FIXTURE, "utf8").replace(/\r\n/g, "\n"));
  });

  test("it is a standalone upload with no Pio text: the engine tree is the whole spot", () => {
    const { body, engineTree } = buildPloUpload(draft());
    expect(body.kind).toBe("standalone");
    expect(body.label).toBe(PLO_LABEL);
    // PioSOLVER has no Omaha.
    expect(body.text).toBe("");
    expect(body).toMatchObject({ folder: "", line: [], actingPos: "", alivePositions: [], isICM: false });
    expect(body).not.toHaveProperty("solver");
    expect(body.engineTree).toBe(engineTree);

    expect(engineTree).toEqual({
      schema: 1,
      game: "plo",
      board: PLO_BOARD,
      pot: 2000,
      chip_scale: 100,
      players: [
        { seat: "BB", stack: 8000, range: "*" },
        { seat: "BTN", stack: 8000, range: "*" },
      ],
      bet_sizing: {
        river: {
          oop: { bets: [50, 100], raises: [100] },
          ip: { bets: [50, 100], raises: [100] },
          allin_threshold: 0.6,
          // One raise after a bet. The engine counts the bet too.
          max_raises: 2,
        },
      },
      preflop_aggressor: "none",
    });
  });

  test("raises are counted the way the form says them, and sent the way the engine counts", () => {
    // The engine's max_raises includes the opening bet: its 1 is a bet nobody
    // can raise. Sending the form's number as it stands would drop a raise.
    expect(engineMaxRaises(0)).toBe(1);
    expect(engineMaxRaises(1)).toBe(2);
    expect(engineMaxRaises(3)).toBe(4);
    expect(engineMaxRaises(99)).toBe(4);
    expect(engineMaxRaises(-1)).toBe(1);
    expect(buildPloUpload(draft({ maxRaises: 0 })).engineTree.bet_sizing.river.max_raises).toBe(1);
  });

  test("what was typed is what is sent: seats, ranges, money and sizes", () => {
    const { engineTree } = buildPloUpload(
      draft({
        seats: { oop: "SB", ip: "CO" },
        board: "ahKD7c 4s,2d",
        pot: "12.5",
        stack: "93.75",
        oopRange: "  AA:xxyy, KK!AA:0.5 ",
        ipRange: "AcAdQcQd,KsKc7d7h",
        oop: { bet: "33, 75", raise: "" },
        ip: { bet: "100", raise: "50 100" },
        maxRaises: 3,
      })
    );
    expect(engineTree.board).toBe(PLO_BOARD);
    expect(engineTree.pot).toBe(1250);
    expect(engineTree.players).toEqual([
      { seat: "SB", stack: 9375, range: "AA:xxyy, KK!AA:0.5" },
      { seat: "CO", stack: 9375, range: "AcAdQcQd,KsKc7d7h" },
    ]);
    // An empty raise box is a seat that never raises, not an error.
    expect(engineTree.bet_sizing.river.oop).toEqual({ bets: [33, 75], raises: [] });
    expect(engineTree.bet_sizing.river.ip).toEqual({ bets: [100], raises: [50, 100] });
    expect(engineTree.bet_sizing.river.max_raises).toBe(4);
  });

  test("each thing in the way is named, in the order someone would fix it", () => {
    expect(ploDraftBlocker(draft({ board: "Ah Kd 7c 4s" }))).toBe("Pick the five board cards.");
    expect(ploDraftBlocker(draft({ board: "Ah Kd 7c 4s Ah" }))).toBe("Pick the five board cards.");
    expect(ploDraftBlocker(draft({ board: "Ah Kd 7c 4s 2d 9c" }))).toBe("Pick the five board cards.");
    expect(ploDraftBlocker(draft({ oopRange: "  " }))).toBe("BB needs a range.");
    expect(ploDraftBlocker(draft({ ipRange: "[KK-TT]" }))).toBe(
      "BTN range has a character the PLO range syntax does not use."
    );
    expect(ploDraftBlocker(draft({ pot: "0" }))).toBe("The pot has to be more than zero.");
    expect(ploDraftBlocker(draft({ pot: "abc" }))).toBe("The pot has to be more than zero.");
    expect(ploDraftBlocker(draft({ stack: "" }))).toBe("The stacks have to be more than zero.");
    expect(ploDraftBlocker(draft({ oop: { bet: "50 150", raise: "100" } }))).toMatch(/pot-limit allows no bigger bet/);
    expect(ploDraftBlocker(draft({ ip: { bet: "50", raise: "a" } }))).toMatch(/percent of the pot/);
    // No bet size is a tree, not a mistake: that player checks or calls.
    expect(ploDraftBlocker(draft({ ip: { bet: "", raise: "100" } }))).toBeNull();
    expect(buildPloUpload(draft({ ip: { bet: "", raise: "100" } })).engineTree.bet_sizing.river.ip.bets).toEqual([]);
    // And the seats are called what the page calls them, when it says.
    expect(ploDraftBlocker(draft({ ipRange: "" }), ["Player 1", "Player 0"])).toBe("Player 0 needs a range.");

    // The upload is the check that cannot be skipped.
    expect(() => buildPloUpload(draft({ board: "" }))).toThrow(/five board cards/);
    expect(() => buildPloUpload(draft({ seats: { oop: "BTN", ip: "BB" } }))).toThrow(/does not act before/);
  });

  test("sizes are percents of the pot up to 100; a range is held to the syntax's alphabet", () => {
    expect(ploSizes("50 100")).toEqual([50, 100]);
    expect(ploSizes("33.3,66")).toEqual([33.3, 66]);
    expect(ploSizes("")).toEqual([]);
    expect(ploSizes("0")).toBeNull();
    expect(ploSizes("101")).toBeNull();
    expect(ploSizes("a")).toBeNull();
    expect(ploSizes("-5")).toBeNull();
    expect(ploSizes("1 2 3 4 5 6 7 8")).toHaveLength(8);
    expect(ploSizes("1 2 3 4 5 6 7 8 9")).toBeNull();

    expect(ploRangeProblem("*")).toBeNull();
    expect(ploRangeProblem("AA:xxyy, KK!AA:0.5, AhKhQdJd")).toBeNull();
    expect(ploRangeProblem("$0g")).toMatch(/character/);
    expect(ploRangeProblem("(AA,KK)")).toMatch(/character/);
    expect(ploRangeProblem("A".repeat(PLO_MAX_RANGE_CHARS + 1))).toMatch(/too long/);
    expect(ploBoardCards("ah kd7C")).toEqual(["Ah", "Kd", "7c"]);
  });

  test("a saved draft is read back field by field, and junk is a fresh one", () => {
    const saved = draft({ seats: { oop: "SB", ip: "BTN" }, maxRaises: 2, oop: { bet: "75", raise: "" } });
    expect(readPloDraft(JSON.parse(JSON.stringify(saved)))).toEqual(saved);

    expect(readPloDraft(null)).toEqual(defaultPloDraft());
    expect(readPloDraft("nope")).toEqual(defaultPloDraft());
    // A draft from an older or stranger build: what is readable is kept.
    const partial = readPloDraft({ board: PLO_BOARD, pot: 5, seats: { oop: "BTN", ip: "BB" }, maxRaises: 9, oop: { bet: "25" } });
    expect(partial.board).toBe(PLO_BOARD);
    expect(partial.pot).toBe("20");
    expect(partial.seats).toEqual({ oop: "BB", ip: "BTN" });
    expect(partial.maxRaises).toBe(1);
    expect(partial.oop).toEqual({ bet: "25", raise: "100" });
    // It was written before the form had a turn: it is a river, with the
    // turn's defaults waiting.
    expect(partial.street).toBe("river");
    expect(partial.turn).toEqual(defaultPloDraft().turn);
  });
});

/* ───────────────────────────── a PLO turn ──────────────────────────────── */

test.describe("a Pot-Limit Omaha turn", () => {
  /** The spot the PLO turn upload fixture is: the form's turn defaults. */
  const TURN_BOARD = "Ah Kd 7c 4s";
  const TURN_LABEL = "BTN vs BB, turn";
  const draft = (extra: Partial<PloDraft> = {}): PloDraft => ({
    ...defaultPloDraft(),
    street: "turn",
    board: TURN_BOARD,
    label: TURN_LABEL,
    ...extra,
  });

  test("a turn is four board cards, and the streets it plays are its own and the river", () => {
    expect(ploBoardCount("turn")).toBe(4);
    expect(ploBoardCount("river")).toBe(5);
    expect(ploStreetsFrom("turn")).toEqual(["turn", "river"]);
    expect(ploStreetsFrom("river")).toEqual(["river"]);
    expect(asPloStreet("turn")).toBe("turn");
    expect(asPloStreet("preflop")).toBeNull();
    expect(asPloStreet(null)).toBeNull();

    expect(ploDraftBlocker(draft())).toBeNull();
    const four = "Pick the four board cards: the flop and the turn.";
    expect(ploDraftBlocker(draft({ board: "" }))).toBe(four);
    expect(ploDraftBlocker(draft({ board: "Ah Kd 7c" }))).toBe(four);
    expect(ploDraftBlocker(draft({ board: "Ah Kd 7c 4s 2d" }))).toBe(four);
    expect(ploDraftBlocker(draft({ board: "Ah Kd 7c Ah" }))).toBe(four);
  });

  test("the default turn is exactly the committed fixture the other layers read", () => {
    const json = JSON.stringify(buildPloUpload(draft()).body, null, 1) + "\n";
    if (process.env.WRITE_SOLVER_FIXTURE === "1") {
      fs.writeFileSync(PLO_TURN_UPLOAD_FIXTURE, json);
      return;
    }
    expect(json).toBe(fs.readFileSync(PLO_TURN_UPLOAD_FIXTURE, "utf8").replace(/\r\n/g, "\n"));
  });

  test("the tree sizes the turn and the river, in the order they are played", () => {
    const { body, engineTree } = buildPloUpload(draft());
    expect(body).toMatchObject({ kind: "standalone", label: TURN_LABEL, text: "" });
    expect(engineTree).toEqual({
      schema: 1,
      game: "plo",
      board: TURN_BOARD,
      pot: 2000,
      chip_scale: 100,
      players: [
        { seat: "BB", stack: 8000, range: "*" },
        { seat: "BTN", stack: 8000, range: "*" },
      ],
      bet_sizing: {
        // One size and one raise: a turn holds a river for each of 48 cards.
        turn: {
          oop: { bets: [75], raises: [100] },
          ip: { bets: [75], raises: [100] },
          allin_threshold: 0.6,
          max_raises: 2,
        },
        river: {
          oop: { bets: [50, 100], raises: [100] },
          ip: { bets: [50, 100], raises: [100] },
          allin_threshold: 0.6,
          max_raises: 2,
        },
      },
      preflop_aggressor: "none",
    });
    expect(Object.keys(engineTree.bet_sizing)).toEqual(["turn", "river"]);

    // A river tree has no turn block at all, whatever the draft holds for one:
    // the API holds an upload to exactly the streets its board plays.
    const river = buildPloUpload({ ...draft(), street: "river", board: "Ah Kd 7c 4s 2d" }).engineTree;
    expect(Object.keys(river.bet_sizing)).toEqual(["river"]);
  });

  test("each street keeps its own sizes, and each is checked", () => {
    const typed = withPloStreetSizes(draft(), "turn", {
      oop: { bet: "33 66", raise: "" },
      ip: { bet: "100", raise: "50" },
      maxRaises: 0,
    });
    // The river's are untouched by an edit to the turn's.
    expect(ploStreetSizes(typed, "river")).toEqual(ploStreetSizes(draft(), "river"));
    const { bet_sizing } = buildPloUpload(typed).engineTree;
    expect(bet_sizing.turn).toEqual({
      oop: { bets: [33, 66], raises: [] },
      ip: { bets: [100], raises: [50] },
      allin_threshold: 0.6,
      max_raises: 1,
    });
    expect(bet_sizing.river.max_raises).toBe(2);
    const river = withPloStreetSizes(draft(), "river", { ...ploStreetSizes(draft(), "river"), maxRaises: 3 });
    expect(river.maxRaises).toBe(3);
    expect(river.turn).toEqual(draft().turn);

    const turn = (sizes: Partial<PloDraft["turn"]>) => draft({ turn: { ...draft().turn, ...sizes } });
    expect(ploDraftBlocker(turn({ oop: { bet: "150", raise: "" } }))).toMatch(/pot-limit allows no bigger bet/);
    // A street nobody bets on is a street of checks, and it is sent as one.
    expect(ploDraftBlocker(turn({ ip: { bet: "", raise: "100" } }))).toBeNull();
    const checked = buildPloUpload(turn({ oop: { bet: "", raise: "" }, ip: { bet: "", raise: "" } })).engineTree;
    expect(checked.bet_sizing.turn!.oop.bets).toEqual([]);
    expect(checked.bet_sizing.turn!.ip.bets).toEqual([]);
    expect(checked.bet_sizing.river.oop.bets.length).toBeGreaterThan(0);
    // A turn's sizes are not read, or checked, for a tree that starts on the river.
    expect(
      ploDraftBlocker({ ...turn({ oop: { bet: "junk", raise: "" } }), street: "river", board: "Ah Kd 7c 4s 2d" })
    ).toBeNull();
  });

  test("the board says the street: three cards a flop, four a turn, five a river", () => {
    expect(ploStreetOfBoard("Ah Kd 7c")).toBe("flop");
    expect(ploStreetOfBoard(TURN_BOARD)).toBe("turn");
    expect(ploStreetOfBoard("Ah Kd 7c 4s 2d")).toBe("river");
    // A board still being picked is a flop that is short of cards.
    expect(ploStreetOfBoard("")).toBe("flop");
    expect(ploStreetOfBoard("Ah Kd")).toBe("flop");

    // A card added or taken off moves the draft's street, and nothing else.
    const river = withBoardStreet({ ...draft(), board: "Ah Kd 7c 4s 2d" });
    expect(river).toEqual({ ...draft(), street: "river", board: "Ah Kd 7c 4s 2d" });
    expect(ploDraftBlocker(river)).toBeNull();
    const back = withBoardStreet({ ...river, board: TURN_BOARD });
    expect(back).toEqual(draft());
    expect(ploDraftBlocker(back)).toBeNull();
    // The street it is already on is the same draft.
    const same = draft();
    expect(withBoardStreet(same)).toBe(same);
  });

  test("a saved turn draft is read back whole, and a street the form has not got is a river", () => {
    const saved = draft({ turn: { oop: { bet: "50", raise: "" }, ip: { bet: "66 100", raise: "100" }, maxRaises: 2 } });
    expect(readPloDraft(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    expect(readPloDraft({ street: "preflop" }).street).toBe("river");
    expect(readPloDraft({ street: 4, turn: "x" }).turn).toEqual(defaultPloDraft().turn);
    expect(readPloDraft({ turn: { maxRaises: 9, oop: { bet: "40" } } }).turn).toEqual({
      oop: { bet: "40", raise: "100" },
      ip: { bet: "75", raise: "100" },
      maxRaises: 1,
    });
  });
});

test.describe("a Pot-Limit Omaha flop", () => {
  /** The spot the PLO flop upload fixture is: the form's flop defaults on the
   *  board its solve time was measured on. */
  const FLOP_BOARD = "Kh 9h 4c";
  const FLOP_LABEL = "BTN vs BB, flop";
  const draft = (extra: Partial<PloDraft> = {}): PloDraft => ({
    ...defaultPloDraft(),
    street: "flop",
    board: FLOP_BOARD,
    label: FLOP_LABEL,
    ...extra,
  });

  test("a flop is three board cards and plays every street", () => {
    expect(ploBoardCount("flop")).toBe(3);
    expect(ploStreetsFrom("flop")).toEqual(["flop", "turn", "river"]);
    expect(asPloStreet("flop")).toBe("flop");
    expect(ploDraftBlocker(draft())).toBeNull();
    const three = "Pick the three flop cards.";
    expect(ploDraftBlocker(draft({ board: "" }))).toBe(three);
    expect(ploDraftBlocker(draft({ board: "Kh 9h 4c 2d" }))).toBe(three);
    expect(ploDraftBlocker(draft({ board: "Kh 9h Kh" }))).toBe(three);
  });

  test("the default flop is exactly the committed fixture the other layers read", () => {
    const json = JSON.stringify(buildPloUpload(draft()).body, null, 1) + "\n";
    if (process.env.WRITE_SOLVER_FIXTURE === "1") {
      fs.writeFileSync(PLO_FLOP_UPLOAD_FIXTURE, json);
      return;
    }
    expect(json).toBe(fs.readFileSync(PLO_FLOP_UPLOAD_FIXTURE, "utf8").replace(/\r\n/g, "\n"));
  });

  test("the tree sizes all three streets, and OOP leads only after the flop", () => {
    const { body, engineTree } = buildPloUpload(draft());
    expect(body).toMatchObject({ kind: "standalone", label: FLOP_LABEL, text: "" });
    expect(engineTree).toEqual({
      schema: 1,
      game: "plo",
      board: FLOP_BOARD,
      pot: 2000,
      chip_scale: 100,
      players: [
        { seat: "BB", stack: 8000, range: "*" },
        { seat: "BTN", stack: 8000, range: "*" },
      ],
      // The measured spot's tree: two sizes a street, a pot raise, and OOP
      // able to lead the turn and the river into the last bettor.
      bet_sizing: {
        flop: {
          oop: { bets: [33, 75], raises: [100] },
          ip: { bets: [33, 75], raises: [100] },
          allin_threshold: 0.6,
          max_raises: 2,
        },
        turn: {
          oop: { bets: [50, 100], donks: [50, 100], raises: [100] },
          ip: { bets: [50, 100], raises: [100] },
          allin_threshold: 0.6,
          max_raises: 2,
        },
        river: {
          oop: { bets: [50, 100], donks: [50, 100], raises: [100] },
          ip: { bets: [50, 100], raises: [100] },
          allin_threshold: 0.6,
          max_raises: 2,
        },
      },
      preflop_aggressor: "none",
    });
    // In the order the streets are played, and in the engine's key order.
    expect(Object.keys(engineTree.bet_sizing)).toEqual(["flop", "turn", "river"]);
    expect(Object.keys(engineTree.bet_sizing.turn!.oop)).toEqual(["bets", "donks", "raises"]);

    expect(ploOffersLead("flop", "flop")).toBe(false);
    expect(ploOffersLead("flop", "turn")).toBe(true);
    expect(ploOffersLead("turn", "river")).toBe(false);
    expect(ploOffersLead("river", "river")).toBe(false);
  });

  test("an empty lead box is no lead at all, and a bad one is refused", () => {
    const sizes = ploStreetSizes(draft(), "turn");
    const noLead = withPloStreetSizes(draft(), "turn", { ...sizes, oop: { ...sizes.oop, donk: "" } });
    const tree = buildPloUpload(noLead).engineTree;
    expect(tree.bet_sizing.turn!.oop).toEqual({ bets: [50, 100], raises: [100] });
    expect(tree.bet_sizing.river.oop.donks).toEqual([50, 100]);

    const bad = withPloStreetSizes(draft(), "river", {
      ...ploStreetSizes(draft(), "river"),
      oop: { bet: "50", raise: "", donk: "150" },
    });
    expect(ploDraftBlocker(bad)).toMatch(/pot-limit allows no bigger bet/);
  });

  test("a flop's sizing is its own: editing it leaves the turn and river trees alone", () => {
    const edited = withPloStreetSizes(draft(), "turn", {
      oop: { bet: "66", raise: "", donk: "33" },
      ip: { bet: "66", raise: "" },
      maxRaises: 0,
    });
    expect(edited.turn).toEqual(defaultPloDraft().turn);
    expect(edited.oop).toEqual(defaultPloDraft().oop);
    expect(ploStreetSizes(edited, "turn").oop.donk).toBe("33");
    // A turn tree reads its own turn sizes, never the flop tree's.
    expect(ploStreetSizes({ ...edited, street: "turn" }, "turn")).toEqual(defaultPloDraft().turn);
    // Neither the turn tree nor the river tree sends a lead, whatever the draft holds.
    const turnTree = buildPloUpload({ ...edited, street: "turn", board: "Kh 9h 4c 2d" }).engineTree;
    expect(turnTree.bet_sizing.river.oop).toEqual({ bets: [50, 100], raises: [100] });
  });

  test("three board cards are a flop tree, with the flop's own sizes", () => {
    const river = { ...draft(), street: "river" as const, board: "Kh 9h 4c 2d 7s" };
    const flop = withBoardStreet({ ...river, board: FLOP_BOARD });
    expect(flop.street).toBe("flop");
    expect(ploDraftBlocker(flop)).toBeNull();
    expect(buildPloUpload(flop).engineTree.bet_sizing.flop).toEqual(buildPloUpload(draft()).engineTree.bet_sizing.flop);
    // A street a draft names without its cards is still said, wherever a
    // draft comes from that does not follow its board (a recorded hand's).
    expect(ploDraftBlocker({ ...draft(), street: "turn" })).toBe("Pick the four board cards: the flop and the turn.");
  });

  test("a saved flop draft is read back whole, and an older draft takes the flop defaults", () => {
    const saved = withPloStreetSizes(draft(), "river", {
      oop: { bet: "75", raise: "", donk: "" },
      ip: { bet: "100", raise: "100" },
      maxRaises: 2,
    });
    expect(readPloDraft(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    expect(readPloDraft({ street: "turn" }).flopTree).toEqual(defaultPloDraft().flopTree);
    expect(readPloDraft({ flopTree: { turn: { oop: { donk: 5 } } } }).flopTree.turn.oop.donk).toBe("50 100");
  });
});

/* ──────────────────────────────── job rows ──────────────────────────────── */

test.describe("job rows", () => {
  const job = (status: string, extra: Record<string, unknown> = {}) =>
    ({
      status,
      queuePosition: null,
      resultStacks: "97BB_97BTN",
      resultNodeName: "101500_sa=0123456789abcdef_line=Root_pos=BTN_icm=0",
      board: "Ks7d2c",
      ...extra,
    }) as never;

  test("each stage reads as what is happening", () => {
    expect(jobStageText(job("Queued"))).toBe("Queued");
    expect(jobStageText(job("Queued", { queuePosition: 3 }))).toBe("Queued, #3 in line");
    expect(jobStageText(job("Solving"))).toBe("Solving");
    expect(jobStageText(job("Extracting"))).toBe("Preparing turns");
    expect(jobStageText(job("Done"))).toBe("Solved");
    expect(jobStageText(job("Failed"))).toBe("Failed");
    // A stage this build has not heard of is shown as the API named it.
    expect(jobStageText(job("Verifying"))).toBe("Verifying");
  });

  test("open, and viewable once the flop is published", () => {
    for (const s of ["Queued", "Claimed", "Solving", "Extracting", "Uploading"]) {
      expect(isOpenJob(job(s))).toBe(true);
    }
    expect(isOpenJob(job("Done"))).toBe(false);
    expect(isOpenJob(job("Failed"))).toBe(false);

    expect(isViewable(job("Solving"))).toBe(false);
    expect(isViewable(job("Extracting"))).toBe(false);
    expect(isViewable(job("Uploading"))).toBe(true);
    expect(isViewable(job("Done"))).toBe(true);
    expect(isViewable(job("Failed"))).toBe(false);
    expect(isViewable(job("Done", { resultNodeName: null }))).toBe(false);
  });

  test("the link is the Solutions deep link for the job's own coordinates", () => {
    expect(jobSolutionUrl(job("Done"))).toBe(
      "/solutions/nlh?open=97BB_97BTN%7C101500_sa%3D0123456789abcdef_line%3DRoot_pos%3DBTN_icm%3D0%7CKs7d2c"
    );
  });

  test("a PLO job is read on /solutions/plo, once every decision is published", () => {
    const plo = (status: string) =>
      job(status, { id: "3f2c1d7e-8a4b-4c6d-9e0f-1a2b3c4d5e6f", game: "plo", board: "AhKd7c4s2d" });

    // Nothing to open until it is Done: there is no flop-first stage to show.
    expect(isViewable(plo("Extracting"))).toBe(false);
    expect(isViewable(plo("Uploading"))).toBe(false);
    expect(isViewable(plo("Done"))).toBe(true);
    expect(isViewable(plo("Failed"))).toBe(false);
    expect(isOpenJob(plo("Uploading"))).toBe(true);

    // The solve's id on /solutions/plo is the job's.
    expect(jobSolutionUrl(plo("Done"))).toBe("/solutions/plo?solve=3f2c1d7e-8a4b-4c6d-9e0f-1a2b3c4d5e6f");
    // A river has no turns to prepare.
    expect(jobStageText(plo("Extracting"))).toBe("Reading the decisions");
    expect(jobStageText(plo("Solving"))).toBe("Solving");

    // How long: the API's measurement of PLO solves once it has one, and
    // nothing before that - the fallback figure was measured on hold'em flops.
    expect(gameSolveTimeHint("plo", "htsolver", null)).toBeNull();
    expect(gameSolveTimeHint("plo", "htsolver", 45)).toBe("recent solves took about a minute");
    expect(gameSolveTimeHint("nlhe", "htsolver", null)).toBe("usually 2-12 min");
    expect(gameSolveTimeHint(undefined, "htsolver", 240)).toBe("recent solves took about 4 min");

    // A row from an API older than PLO has no game, and is a hold'em board.
    expect(jobSolutionUrl(job("Done", { id: "x" }))).toContain("/solutions/nlh?open=");
    expect(jobStageText(job("Extracting", { game: "nlhe" }))).toBe("Preparing turns");
  });

  test("elapsed time is minutes and seconds from a start, or nothing", () => {
    const start = "2026-11-30T12:00:00Z";
    expect(elapsedText(start, Date.parse("2026-11-30T12:04:07Z"))).toBe("4:07");
    expect(elapsedText(start, Date.parse("2026-11-30T11:59:00Z"))).toBe("0:00");
    expect(elapsedText(null, Date.now())).toBeNull();
    expect(elapsedText("not a date", Date.now())).toBeNull();
  });
});
