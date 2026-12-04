// Pure-function tests for the two React-free halves of /solver:
// lib/solver/capabilities.ts (reading what the solver can run) and
// lib/solver/standaloneSolve.ts (the spot, the upload, the job rows).
// No browser; same harness as engine-tree.spec.ts.
//
// Two files tie this page to the rest of the system, and both are real output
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
import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import capabilitiesFixture from "./fixtures/solver-capabilities.json" with { type: "json" };
import {
  PAGE_BUILDS,
  forPage,
  layerList,
  readCapabilities,
  solveSettingsText,
  whyDisabled,
} from "../src/lib/solver/capabilities";
import {
  DEFAULT_SEATS,
  OOP_CHOICES,
  buildStandaloneUpload,
  cleanLabel,
  defaultStandaloneParams,
  elapsedText,
  ipChoicesFor,
  isOpenJob,
  isViewable,
  jobSolutionUrl,
  jobStageText,
  seatsValid,
} from "../src/lib/solver/standaloneSolve";
import { POSTFLOP_ORDER } from "../src/lib/solver/treeConfig";

/* These run once, not per browser project. */
test.skip(({ isMobile }) => !!isMobile, "pure logic - desktop project only");

const here = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_FIXTURE = path.join(here, "fixtures", "solver-default-upload.json");

/** The spot the upload fixture is: the page's defaults on a dry king-high flop. */
const DEFAULT_FLOP = ["Ks", "7d", "2c"];
const DEFAULT_LABEL = "BTN vs BB, single-raised pot";
const defaultUpload = () =>
  buildStandaloneUpload({
    params: defaultStandaloneParams(),
    flopCards: DEFAULT_FLOP,
    seats: DEFAULT_SEATS,
    label: DEFAULT_LABEL,
  });

/* ───────────────────────────── capabilities ───────────────────────────── */

test.describe("reading the API's capabilities response", () => {
  const caps = readCapabilities(capabilitiesFixture);
  const game = (id: string) => caps.games.find((g) => g.id === id)!;

  test("today: heads-up, flop-rooted No-Limit Hold'em and nothing else", () => {
    expect(caps.available).toBe(true);
    expect(caps.unavailableReason).toBeNull();
    expect(caps.solver).toBe("htsolver");
    expect(caps.engine).toEqual({ version: "0.1.0", build: "fixture" });

    const nlhe = game("nlhe");
    expect(nlhe).toMatchObject({ label: "No-Limit Hold'em", enabled: true, restrictedBy: [] });
    expect(nlhe.players.filter((p) => p.enabled).map((p) => p.id)).toEqual(["2"]);
    expect(nlhe.startingStreets.filter((s) => s.enabled).map((s) => s.id)).toEqual(["flop"]);
    // Every seat count the engine knows is still drawn, so the page can say why not.
    expect(nlhe.players.map((p) => p.id)).toEqual(["2", "3", "4", "5", "6", "7", "8", "9"]);
  });

  test("everything ruled out says which layers rule it out, and why", () => {
    const plo = game("plo");
    expect(plo.enabled).toBe(false);
    // The engine solves a heads-up PLO river; the queue around it does not carry one.
    expect(plo.restrictedBy).toEqual(["worker", "api"]);
    expect(whyDisabled(plo)).toBe(
      "This queue's worker builds and publishes No-Limit Hold'em trees only. " +
        "Still to change: the solver worker and the site."
    );
    expect(plo.players.map((p) => p.id)).toEqual(["2"]);
    expect(plo.startingStreets.map((s) => s.id)).toEqual(["river"]);
    expect(plo.startingStreets[0].restrictedBy).toEqual(["worker", "api"]);

    // The engine already solves three seats; the pipeline and the upload do not carry them.
    const three = game("nlhe").players.find((p) => p.id === "3")!;
    expect(three.restrictedBy).toEqual(["worker", "api"]);
    expect(whyDisabled(three)).toContain("keyed OOP / IP");
    expect(whyDisabled(three)).toContain("Still to change: the solver worker and the site.");
  });

  test("the page adds its own limit: it only draws what it can build", () => {
    // Say the whole system could run three seats tomorrow. This build of the
    // page still draws two range cards, so the option has to stay off here.
    const enabledThree = { ...game("nlhe").players[1], enabled: true, restrictedBy: [], reasons: [], reason: null };
    const offered = forPage(enabledThree, PAGE_BUILDS.players);
    expect(offered.enabled).toBe(false);
    expect(offered.restrictedBy).toEqual(["page"]);
    expect(whyDisabled(offered)).toBe("This version of the page cannot build it yet.");

    // What it can build passes through untouched, and so does anything already off.
    expect(forPage(game("nlhe").players[0], PAGE_BUILDS.players)).toBe(game("nlhe").players[0]);
    expect(forPage(game("plo"), PAGE_BUILDS.games)).toBe(game("plo"));
  });

  test("the worker's own settings are printed, never invented", () => {
    expect(solveSettingsText(caps)).toBe(
      "A solve stops at 0.2% of the pot or after 30 min, whichever comes first."
    );
    expect(solveSettingsText({ ...caps, solve: null })).toBeNull();
    expect(solveSettingsText({ ...caps, solve: { targetExploitablePct: null, timeoutSeconds: 600 } })).toBe(
      "A solve stops after 10 min, whichever comes first."
    );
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
  test("OOP is any position with someone behind it, IP is anyone behind OOP", () => {
    expect(OOP_CHOICES).toEqual(POSTFLOP_ORDER.slice(0, -1));
    expect(ipChoicesFor("BB")).toEqual(["UTG", "UTG1", "LJ", "HJ", "CO", "BTN"]);
    expect(ipChoicesFor("CO")).toEqual(["BTN"]);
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
      buildStandaloneUpload({ params, flopCards: DEFAULT_FLOP, seats: { oop: "BTN", ip: "BB" }, label: "x" })
    ).toThrow(/does not act before/);
    expect(() =>
      buildStandaloneUpload({ params, flopCards: ["Ks", "7d"], seats: DEFAULT_SEATS, label: "x" })
    ).toThrow(/three different flop cards/);
    expect(() =>
      buildStandaloneUpload({ params, flopCards: ["Ks", "Ks", "2c"], seats: DEFAULT_SEATS, label: "x" })
    ).toThrow(/three different flop cards/);
    expect(() =>
      buildStandaloneUpload({
        params: { ...params, potChips: 550.5 },
        flopCards: DEFAULT_FLOP,
        seats: DEFAULT_SEATS,
        label: "x",
      })
    ).toThrow(/whole chips/);
  });

  test("the name is tidied the way the API tidies it", () => {
    expect(cleanLabel("  3bet   pot,\tdeep \n ")).toBe("3bet pot, deep");
    expect(cleanLabel("x".repeat(200))).toHaveLength(60);
    expect(cleanLabel("   ")).toBe("");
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
      "/solutions?open=97BB_97BTN%7C101500_sa%3D0123456789abcdef_line%3DRoot_pos%3DBTN_icm%3D0%7CKs7d2c"
    );
  });

  test("elapsed time is minutes and seconds from a start, or nothing", () => {
    const start = "2026-11-30T12:00:00Z";
    expect(elapsedText(start, Date.parse("2026-11-30T12:04:07Z"))).toBe("4:07");
    expect(elapsedText(start, Date.parse("2026-11-30T11:59:00Z"))).toBe("0:00");
    expect(elapsedText(null, Date.now())).toBeNull();
    expect(elapsedText("not a date", Date.now())).toBeNull();
  });
});
