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
// Regenerate both with WRITE_SOLVER_FIXTURE=1 after a deliberate change. The
// page tests below hold the page to exactly those bytes.
import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stubSolverApi, type ApiStub, type SolverFixture } from "./fixtures/api";
import capabilities from "./fixtures/solver-capabilities.json" with { type: "json" };
import { forSeatCount, readCapabilities } from "../src/lib/solver/capabilities";
import { getDefaultRange } from "../src/lib/solver/defaultRanges";
import { multiwayDraftBlocker } from "../src/lib/solver/multiwayHandSolve";
import { seatChoicesAt, seatsForCount, withSeatAt } from "../src/lib/solver/multiwaySeats";
import {
  SOLVER_SEATS,
  buildMultiwayStandaloneUpload,
  defaultMultiwayStandaloneDraft,
  defaultMultiwayTree,
  defaultPloMultiwayDraft,
  multiwaySeatRole,
  readMultiwayStandaloneDraft,
  readPloMultiwayDraft,
  withMultiwaySeatAt,
  withMultiwaySeatCount,
  withPloMultiwaySeatAt,
  withPloMultiwaySeatCount,
  withPloPresetsOf,
} from "../src/lib/solver/multiwayStandalone";
import { ploProxyRange } from "../src/lib/solver/ploHandSolve";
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

const nlheUpload = () => buildMultiwayStandaloneUpload({ ...defaultMultiwayTree(), board: NLHE_BOARD }, NLHE_LABEL);
const ploUpload = () => buildPloUpload({ ...defaultPloMultiwayDraft(), board: PLO_BOARD, label: PLO_LABEL });

const pinned = (file: string, body: unknown) => {
  const json = JSON.stringify(body, null, 1) + "\n";
  if (process.env.WRITE_SOLVER_FIXTURE === "1") {
    fs.writeFileSync(file, json);
    return;
  }
  expect(json).toBe(fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n"));
};

/* ─────────────────────────────── the seats ─────────────────────────────── */

test.describe("seats picked by hand", () => {
  test("a table grows by the likeliest seat and shrinks by the least likely, in acting order", () => {
    expect(seatsForCount([], 3, SOLVER_SEATS)).toEqual(["SB", "BB", "BTN"]);
    expect(seatsForCount(["SB", "BB", "BTN"], 4, SOLVER_SEATS)).toEqual(["SB", "BB", "CO", "BTN"]);
    expect(seatsForCount(["SB", "BB", "CO", "BTN"], 3, SOLVER_SEATS)).toEqual(["SB", "BB", "BTN"]);
    // A seat that is there stays: BB / CO / BTN gains the small blind, not a second look at the defaults.
    expect(seatsForCount(["BB", "CO", "BTN"], 4, SOLVER_SEATS)).toEqual(["SB", "BB", "CO", "BTN"]);
    // Never more than there are positions.
    expect(seatsForCount([], 12, SOLVER_SEATS)).toEqual([...SOLVER_SEATS]);
  });

  test("a seat is offered every position that leaves room for the seats around it", () => {
    expect(seatChoicesAt(3, 0, SOLVER_SEATS)).toEqual(["SB", "BB", "UTG", "UTG1", "LJ", "HJ"]);
    expect(seatChoicesAt(3, 1, SOLVER_SEATS)).toEqual(["BB", "UTG", "UTG1", "LJ", "HJ", "CO"]);
    expect(seatChoicesAt(3, 2, SOLVER_SEATS)).toEqual(["UTG", "UTG1", "LJ", "HJ", "CO", "BTN"]);
  });

  test("moving a seat keeps the order: the seat it runs into is pushed along", () => {
    expect(withSeatAt(["SB", "BB", "BTN"], 0, "BB", SOLVER_SEATS)).toEqual(["BB", "UTG", "BTN"]);
    expect(withSeatAt(["SB", "BB", "BTN"], 2, "CO", SOLVER_SEATS)).toEqual(["SB", "BB", "CO"]);
    expect(withSeatAt(["BB", "CO", "BTN"], 2, "CO", SOLVER_SEATS)).toEqual(["BB", "HJ", "CO"]);
    // Not one of the seat's choices: nothing moves.
    expect(withSeatAt(["SB", "BB", "BTN"], 2, "BB", SOLVER_SEATS)).toEqual(["SB", "BB", "BTN"]);
    expect(withSeatAt(["SB", "BB", "BTN"], 1, "XX", SOLVER_SEATS)).toEqual(["SB", "BB", "BTN"]);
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

  test("a seat that moves takes its starting range along only while nobody has edited it", () => {
    const tree = defaultMultiwayTree();
    const moved = withMultiwaySeatAt(tree, 2, "CO");
    expect(moved.seats.map((s) => s.position)).toEqual(["SB", "BB", "CO"]);
    expect(serializeRange(moved.seats[2].range)).toBe(serializeRange(getDefaultRange("CO", "open")));
    expect(moved.seats[0].range).toEqual(tree.seats[0].range);

    const edited = { ...tree, seats: tree.seats.map((s, i) => (i === 2 ? { ...s, range: { AA: 1 } } : s)) };
    expect(withMultiwaySeatAt(edited, 2, "CO").seats[2].range).toEqual({ AA: 1 });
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
      tree: withMultiwaySeatAt({ ...defaultMultiwayTree(), board: NLHE_BOARD, raisesAfterBet: "0" }, 0, "BB"),
    };
    expect(readMultiwayStandaloneDraft(JSON.parse(JSON.stringify(draft)))).toEqual(draft);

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

  test("a seat moves or is added without touching anybody's range", () => {
    const draft = { ...defaultPloMultiwayDraft(), oopRange: "AA", oopPreset: "abcdefgh12" };
    const moved = withPloMultiwaySeatAt(draft, 0, "BB");
    expect(ploSeatsOf(moved).map((s) => s.seat)).toEqual(["BB", "UTG", "BTN"]);
    expect(ploSeatsOf(moved)[0]).toMatchObject({ range: "AA", preset: "abcdefgh12" });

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
    const draft = withPloMultiwaySeatAt({ ...defaultPloMultiwayDraft(), board: PLO_BOARD, label: PLO_LABEL }, 0, "BB");
    expect(readPloMultiwayDraft(JSON.parse(JSON.stringify(draft)))).toEqual(draft);

    const fresh = defaultPloMultiwayDraft();
    expect(readPloMultiwayDraft(null)).toEqual(fresh);
    // A heads-up draft is not one of these.
    expect(readPloMultiwayDraft({ ...draft, mid: [] })).toEqual(fresh);
    // Seats out of order: the small blind cannot act after the big blind.
    expect(readPloMultiwayDraft({ ...draft, mid: [{ seat: "SB", range: "*" }] })).toEqual(fresh);
    expect(readPloMultiwayDraft({ ...draft, mid: [{ seat: "__proto__", range: "*" }] })).toEqual(fresh);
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
const seat = (page: Page, i: number) => page.getByTestId(`solver-seat-${i}`);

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
    await expect(page.getByTestId("solver-seats")).toHaveCount(0);
    await option(page, "players", "3").click();
    await expect(option(page, "players", "3")).toHaveAttribute("aria-pressed", "true");
    await expect(option(page, "streets", "flop")).toHaveAttribute("aria-pressed", "true");

    // Three seats in the order they act, each its own select.
    await expect(page.getByTestId("solver-seats").locator("select")).toHaveCount(3);
    await expect(seat(page, 0)).toHaveValue("SB");
    await expect(seat(page, 1)).toHaveValue("BB");
    await expect(seat(page, 2)).toHaveValue("BTN");

    // A stack a seat and the raise count, above the shared panel's own fields.
    const stacks = page.getByTestId("solver-multiway-stacks");
    await expect(stacks.locator("input")).toHaveCount(3);
    await expect(stacks.getByLabel("SB stack behind, in big blinds")).toHaveValue("97");
    await expect(page.getByTestId("solver-multiway-raises")).toHaveValue("1");
    await expect(page.getByTestId("solver-multiway-note")).toContainText("two groups");
    await expect(page.getByTestId("solver-multiway-note")).toContainText("SB, who acts first");

    await expect(page.getByTestId("solver-blocker")).toHaveText("Enter the three flop cards.");
    await expect(page.getByTestId("solver-submit")).toBeDisabled();
    await page.getByTestId("solver-name").fill(NLHE_LABEL);
    await page.getByLabel("Board").fill(NLHE_BOARD);
    await expect(page.getByTestId("solver-blocker")).toHaveCount(0);

    // With nothing in the way, how it is solved is the worker's own sentence
    // for a tree of three: deals under a time budget, never the heads-up
    // accuracy target.
    await expect(page.getByText("as many sampled deals as its tree calls for")).toBeVisible();
    await expect(page.getByText("% of the pot or after")).toHaveCount(0);

    jobs = [job("Solving")];
    await page.getByTestId("solver-submit").click();
    await expect(page.getByTestId("solver-notice")).toContainText("a decision at a time");
    // No time is promised for a solve nobody has measured.
    await expect(page.getByTestId("solver-notice")).not.toContainText("min");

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

  test("moving a seat keeps the order and gives the seat its own starting range", async ({ page }) => {
    const api = await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS }, upload: uploadOk() });
    await option(page, "players", "3").click();

    // The first seat cannot be the button: two seats have to act after it.
    await expect(seat(page, 0).locator("option")).toHaveText(["SB", "BB", "UTG", "UTG1", "LJ", "HJ"]);
    await seat(page, 0).selectOption("BB");
    await expect(seat(page, 0)).toHaveValue("BB");
    await expect(seat(page, 1)).toHaveValue("UTG");
    await expect(seat(page, 2)).toHaveValue("BTN");
    await expect(page.getByTestId("solver-multiway-note")).toContainText("BB, who acts first");
    await seat(page, 1).selectOption("CO");

    await page.getByLabel("Board").fill(NLHE_BOARD);
    await page.getByTestId("solver-multiway-stacks").getByLabel("BB stack behind, in big blinds").fill("40");
    await page.getByTestId("solver-submit").click();
    await expect(page.getByTestId("solver-notice")).toBeVisible();

    const sent = api.gameTrees[0] as { engineTree: { players: { seat: string; stack: number; range: string }[] } };
    expect(sent.engineTree.players.map((p) => [p.seat, p.stack])).toEqual([
      ["BB", 4000],
      ["CO", 9700],
      ["BTN", 9700],
    ]);
    // Three ranges, each the seat's own.
    expect(new Set(sent.engineTree.players.map((p) => p.range)).size).toBe(3);
  });

  test("the choice and both drafts survive a reload, and two players is the form it always was", async ({ page }) => {
    await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } });
    await option(page, "players", "3").click();
    await page.getByTestId("solver-name").fill(NLHE_LABEL);
    await page.getByLabel("Board").fill(NLHE_BOARD);
    await seat(page, 2).selectOption("CO");

    await page.reload();
    await expect(option(page, "players", "3")).toHaveAttribute("aria-pressed", "true");
    await expect(seat(page, 2)).toHaveValue("CO");
    await expect(page.getByTestId("solver-name")).toHaveValue(NLHE_LABEL);
    await expect(page.getByTestId("solver-blocker")).toHaveCount(0);

    // Heads-up is another draft: no name, no flop, two positions.
    await option(page, "players", "2").click();
    await expect(page.getByTestId("solver-seats")).toHaveCount(0);
    await expect(page.getByTestId("solver-multiway-stacks")).toHaveCount(0);
    await expect(page.getByTestId("solver-name")).toHaveValue("");
    await expect(page.getByLabel("Out of position")).toBeVisible();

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
    // Heads-up it opens on the river.
    await expect(option(page, "streets", "river")).toHaveAttribute("aria-pressed", "true");

    await option(page, "players", "3").click();
    await expect(option(page, "players", "3")).toHaveAttribute("aria-pressed", "true");
    // Three players start on the flop; the other streets are drawn, off.
    await expect(option(page, "streets", "flop")).toHaveAttribute("aria-pressed", "true");
    await expect(option(page, "streets", "turn")).toHaveAttribute("data-enabled", "false");
    await option(page, "streets", "river").click({ force: true });
    await expect(page.getByTestId("solver-streets-reason")).toContainText("A tree of 3 players starts on the flop.");
    await expect(option(page, "streets", "flop")).toHaveAttribute("aria-pressed", "true");

    await expect(page.getByTestId("plo-form")).toBeVisible();
    await expect(page.getByTestId("solver-seats").locator("select")).toHaveCount(3);
    await expect(page.getByTestId("plo-seat-stacks").locator("input")).toHaveCount(3);
    await expect(page.getByTestId("plo-stack-0")).toHaveValue("97");
    await expect(page.getByTestId("plo-multiway-note")).toBeVisible();
    await expect(page.getByTestId("plo-sizing-flop")).toBeVisible();
    await expect(page.getByTestId("plo-sizing-river")).toBeVisible();

    await expect(page.getByTestId("solver-blocker")).toHaveText("Pick the three flop cards.");
    await page.getByTestId("solver-name").fill(PLO_LABEL);
    await page.getByLabel("Board").fill(PLO_BOARD);
    await expect(page.getByTestId("solver-blocker")).toHaveCount(0);
    await expect(page.getByText("as many sampled deals as its tree calls for")).toBeVisible();
    await page.getByTestId("solver-submit").click();
    await expect(page.getByTestId("solver-notice")).toContainText("opens on the PLO page");

    expect(api.gameTrees).toHaveLength(1);
    expect(JSON.stringify(api.gameTrees[0], null, 1) + "\n").toBe(
      fs.readFileSync(PLO_FIXTURE, "utf8").replace(/\r\n/g, "\n"),
    );

    // Back to two players: the heads-up draft, on the street it was left on.
    await option(page, "players", "2").click();
    await expect(page.getByTestId("solver-seats")).toHaveCount(0);
    await expect(option(page, "streets", "river")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("plo-seat-stacks")).toHaveCount(0);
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
    await expect(page.getByTestId("solver-seats")).toHaveCount(0);
    await expect(page.getByLabel("Out of position")).toBeVisible();
    await option(page, "players", "3").click({ force: true });
    await expect(page.getByTestId("solver-players-reason")).toContainText(WORKER);
  });
});
