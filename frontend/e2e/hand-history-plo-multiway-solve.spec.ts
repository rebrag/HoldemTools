import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stubSolverApi, type ApiStub } from "./fixtures/api";
import capabilitiesFixture from "./fixtures/solver-capabilities.json" with { type: "json" };
import presetCatalogue from "./fixtures/range-presets.json" with { type: "json" };
import {
  buildPloHandUpload,
  ploMultiwayDraftFromHand,
  ploMultiwayFlopSizes,
} from "../src/lib/solver/ploHandSolve";
import { ploDraftBlocker, ploSeatsOf, withPloSeat } from "../src/lib/solver/ploStandalone";

/**
 * A recorded Pot-Limit Omaha hand that went to the flop three-handed is
 * offered a solve.
 *
 * It is the heads-up PLO hand's solve with what a third seat changes. The
 * offer is the running system's to make: the recorder asks GET
 * /api/solver/capabilities and offers only on an enabled `handHistory` option
 * for Pot-Limit Omaha at THAT seat count, which is its own verdict (a worker
 * can carry heads-up Omaha and not three seats, and the API closes three seats
 * with its multiway switch). The modal is the same PLO form with a range and a
 * stack per seat, in big blinds, and bet sizes for two groups: the seat that
 * acts first and everybody else, which is how the engine reads a tree's sizing.
 *
 * fixtures/handhistory-plo-multiway-upload.json is the upload the recorder
 * emits for the hand played here. The backend suite posts that very file
 * (PloMultiwaySolveTests) and the worker's suite composes the sampled solve
 * from its tree and runs the real engine's dry-run over it (test_plo_multiway),
 * so the three layers agree about one set of bytes. Regenerate with
 * WRITE_SOLVER_FIXTURE=1 after a deliberate change.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_FIXTURE = path.join(here, "fixtures", "handhistory-plo-multiway-upload.json");

const HAND_ID = 41;
const JOB_ID = "2a9d4f6c-8e1b-4c3d-b5a7-6f0e1d2c3b4a";

/** Three-handed $2/$5 Pot-Limit Omaha, the flop already on the felt. Seat 0 is
 *  the button, seat 1 the small blind, seat 2 the big blind (the short stack). */
const setup = () => {
  const seat = (stack: string) => ({ occupied: true, name: "", stack, holeCards: [null, null, null, null] });
  return {
    tableSize: 3,
    game: "PLO",
    smallBlind: "2",
    bigBlind: "5",
    ante: "0",
    straddles: [],
    thirdBlind: "",
    autoThirdBlind: "",
    numBoards: 1,
    comment: "",
    buttonSeat: 0,
    heroSeat: 0,
    seats: [seat("500"), seat("500"), seat("400")],
    board: ["Kh", "9h", "4c", null, null],
    board2: [null, null, null, null, null],
  };
};

const controls = (page: Page) => page.locator('[data-testid="hh-controls"]');

/** The button opens to 15 and both blinds call: 45 in the middle, three
 *  players. On the flop the blinds check, the button bets 30 (two thirds of
 *  the pot) and takes it down. `callers` 1 is the same hand heads-up. */
const playTheHand = async (page: Page, callers: 1 | 2 = 2) => {
  const panel = controls(page);
  await page.getByRole("button", { name: /Start/ }).click();
  await panel.getByLabel("Raise to").fill("15");
  await panel.getByRole("button", { name: /^Raise/ }).click();
  if (callers === 2) await panel.getByRole("button", { name: /^Call/ }).click();
  else await panel.getByRole("button", { name: "Fold", exact: true }).click();
  await panel.getByRole("button", { name: /^Call/ }).click();
  // The flop.
  for (let i = 0; i < callers; i += 1) await panel.getByRole("button", { name: "Check", exact: true }).click();
  await panel.getByLabel("Bet amount").fill("30");
  await panel.getByRole("button", { name: /^Bet/ }).click();
  for (let i = 0; i < callers; i += 1) await panel.getByRole("button", { name: "Fold", exact: true }).click();
};

const offer = (page: Page) => page.getByTestId("solve-offer");

type Caps = Omit<typeof capabilitiesFixture, "handHistory"> & { handHistory?: unknown };
type HandGames = { games: { id: string; players: { id: string; enabled: boolean }[] }[] };

/** The capabilities response with Omaha's verdict for some seat counts replaced. */
const capsWithPloSeats = (ids: string[], verdict: Record<string, unknown>): Caps => {
  const caps: Caps = structuredClone(capabilitiesFixture);
  const plo = (caps.handHistory as HandGames).games.find((g) => g.id === "plo")!;
  plo.players = plo.players.map((p) => (ids.includes(p.id) ? { ...p, ...verdict } : p));
  return caps;
};

const open = async (
  page: Page,
  solver: Parameters<typeof stubSolverApi>[1] extends infer O ? (O extends { solver?: infer S } ? S : never) : never,
  rangePresets?: unknown
): Promise<ApiStub> => {
  await page.addInitScript((state) => {
    window.localStorage.setItem("ht_dev_signed_in", "true");
    if (!window.sessionStorage.getItem("seeded")) {
      window.sessionStorage.setItem("seeded", "1");
      window.localStorage.setItem("ht_handhistory_draft_v1", JSON.stringify(state));
    }
  }, setup());
  const api = await stubSolverApi(page, { solver, savedHandId: HAND_ID, rangePresets });
  await page.goto("/hand-history/create");
  await expect(page.getByRole("button", { name: /quick setup/i })).toBeVisible();
  return api;
};

const QUEUED = {
  body: { ok: true, jobId: JOB_ID, solver: "htsolver", typicalSeconds: null, kind: "handHistory", game: "plo" },
};

let api: ApiStub | undefined;

test.afterEach(() => {
  if (api) expect(api.unhandled).toEqual([]);
  api = undefined;
});

test("a PLO hand that went to the flop three-handed is offered a solve, with a range and a stack a seat", async ({
  page,
  isMobile,
}) => {
  api = await open(page, { capabilities: capabilitiesFixture, upload: QUEUED });
  await playTheHand(page);

  // The prompt names the game, how many players and how long.
  await expect(offer(page)).toBeVisible();
  await expect(offer(page)).toHaveAttribute("data-game", "plo");
  await expect(offer(page)).toHaveAttribute("data-players", "3");
  await expect(offer(page)).toContainText("Pot-Limit Omaha");
  await expect(offer(page)).toContainText("3-way");
  await expect(offer(page)).toContainText("up to 45 minutes");
  await page.getByRole("button", { name: "Yes, solve it" }).click();

  // The PLO form, with everyone who saw the flop in the order they act.
  const modal = page.getByRole("dialog", { name: "Pot-Limit Omaha flop solve" });
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId("plo-hand-seats")).toContainText("SB, BB, BTN");
  await expect(modal.getByTestId("plo-hand-seats")).toContainText("the 3 players who saw the flop");
  await expect(modal.getByTestId("plo-board-locked")).toBeVisible();

  // 45 in the pot at $5 a big blind, and each player's own stack behind: one
  // stack for the table would be wrong here, so there is no such box.
  await expect(modal.getByTestId("plo-pot")).toHaveValue("9");
  await expect(modal.getByTestId("plo-stack")).toHaveCount(0);
  await expect(modal.getByLabel("SB stack (bb)")).toHaveValue("97");
  await expect(modal.getByLabel("BB stack (bb)")).toHaveValue("77");
  await expect(modal.getByLabel("BTN stack (bb)")).toHaveValue("97");

  // A range a seat. The raiser's stand-in is wider than the callers'.
  const raiser = await modal.getByTestId("plo-range-ip").inputValue();
  const first = await modal.getByTestId("plo-range-oop").inputValue();
  const middle = await modal.getByTestId("plo-range-mid-0").inputValue();
  expect(raiser).toContain("AA,KK,QQ,JJ,TT,99,88,77");
  expect(first).toBe(middle);
  expect(first).not.toBe(raiser);
  await expect(modal.getByTestId("plo-hand-ranges-note")).toContainText("rough stand-ins");
  // No swap between two ranges: the row is the table's order.
  await expect(modal.getByRole("button", { name: "Swap OOP and IP ranges" })).toHaveCount(0);

  // Sizes are for the seat that acts first and for everybody else, and say so.
  // The tree starts small: one size a street, and a raise on the flop only.
  await expect(modal).toContainText("First to act (SB)");
  await expect(modal).toContainText("Everyone else");
  await expect(modal.getByTestId("plo-multiway-note")).toContainText("two groups");
  await expect(modal.getByTestId("plo-flop-note")).toHaveCount(0);
  await expect(modal.getByTestId("plo-flop-oop-bet")).toHaveValue("50");
  // The button's bet (two thirds of the pot) is everybody else's flop size.
  await expect(modal.getByTestId("plo-flop-ip-bet")).toHaveValue("67");
  await expect(modal.getByTestId("plo-turn-oop-donk")).toHaveValue("66");
  await expect(modal.getByTestId("plo-flop-max-raises")).toHaveValue("1");
  await expect(modal.getByTestId("plo-turn-max-raises")).toHaveValue("0");
  await expect(modal.getByTestId("plo-max-raises")).toHaveValue("0");
  // What the worker does with a flop of three, in its words: not a heads-up
  // flop's billion deals.
  await expect(modal).toContainText("at most 1.5 billion");
  await expect(modal.getByTestId("plo-hand-blocker")).toHaveCount(0);

  await modal.getByTestId("plo-hand-confirm").click();
  // What the upload did is a toast, so it is still up once the form has closed.
  await expect(page.getByTestId("toast").filter({ hasText: "Solve queued" })).toContainText("It can take up to 45 min");

  // One upload: a recorded hand's, linked to the hand that was just saved,
  // with no Pio text, no names and no hole cards.
  expect(api.savedHands).toHaveLength(1);
  expect(api.gameTrees).toHaveLength(1);
  const body = api.gameTrees[0] as Record<string, unknown> & {
    engineTree: {
      game: string;
      board: string;
      pot: number;
      chip_scale: number;
      players: { seat: string; stack: number; range: string }[];
      bet_sizing: Record<string, { oop: { bets: number[]; donks?: number[] }; ip: { bets: number[] }; max_raises: number }>;
    };
  };
  expect(body.kind).toBe("handHistory");
  expect(body.handHistoryId).toBe(HAND_ID);
  expect(body.bigBlind).toBe(5);
  expect(body.text).toBe("");
  expect(body).not.toHaveProperty("seats");
  expect(body).not.toHaveProperty("label");
  expect(body).not.toHaveProperty("solver");
  expect(body.engineTree.game).toBe("plo");
  expect(body.engineTree.board).toBe("Kh 9h 4c");
  expect(body.engineTree.chip_scale).toBe(100);
  expect(body.engineTree.pot).toBe(900);
  expect(body.engineTree.players.map((p) => [p.seat, p.stack])).toEqual([
    ["SB", 9700],
    ["BB", 7700],
    ["BTN", 9700],
  ]);
  for (const player of body.engineTree.players) expect(Object.keys(player).sort()).toEqual(["range", "seat", "stack"]);
  // "One raise after a flop bet" is the engine's two aggressive actions; no
  // raise after a turn or river bet is its one.
  expect(body.engineTree.bet_sizing.flop.max_raises).toBe(2);
  expect(body.engineTree.bet_sizing.turn.max_raises).toBe(1);
  expect(body.engineTree.bet_sizing.river.max_raises).toBe(1);
  expect(body.engineTree.bet_sizing.flop.ip.bets).toEqual([67]);
  expect(body.engineTree.bet_sizing.turn.oop.donks).toEqual([66]);

  const json = JSON.stringify(body, null, 1) + "\n";
  if (process.env.WRITE_SOLVER_FIXTURE === "1") {
    if (!isMobile) fs.writeFileSync(UPLOAD_FIXTURE, json);
  } else {
    expect(json).toBe(fs.readFileSync(UPLOAD_FIXTURE, "utf8").replace(/\r\n/g, "\n"));
  }

  // Then on to the hand list, as after any saved hand.
  await expect(page).toHaveURL(/\/hand-history$/, { timeout: 10_000 });
});

test("with range presets, every seat starts on the one that fits how its player came in", async ({ page }) => {
  api = await open(page, { capabilities: capabilitiesFixture, upload: QUEUED }, presetCatalogue);
  await playTheHand(page);
  await page.getByRole("button", { name: "Yes, solve it" }).click();
  const modal = page.getByRole("dialog", { name: "Pot-Limit Omaha flop solve" });

  // The button raised first in and both blinds called: a raise tagged for the
  // button, a cold call for the small blind and a defend for the big blind.
  await expect(modal.getByTestId("plo-preset-ip")).toHaveValue("preset00000002");
  await expect(modal.getByTestId("plo-preset-oop")).toHaveValue("preset00000003");
  await expect(modal.getByTestId("plo-preset-mid-0")).toHaveValue("preset00000004");
  const note = modal.getByTestId("plo-hand-presets-note");
  await expect(note).toContainText("The ranges are preflop-solver presets");
  await expect(note).toContainText("SB Call RFI");
  await expect(note).toContainText("BB Loose call RFI");
  await expect(note).toContainText("BTN Raise 23%");
  await expect(modal.getByTestId("plo-hand-ranges-note")).toHaveCount(0);

  // The seat in the middle can be typed like the other two, and goes back to
  // the preset picked for it.
  await modal.getByTestId("plo-range-mode-mid-0-typed").click();
  await expect(modal.getByTestId("plo-range-mid-0")).toHaveValue(/^AA,KK,QQ/);
  await modal.getByTestId("plo-range-mode-mid-0-preset").click();
  await expect(modal.getByTestId("plo-preset-mid-0")).toHaveValue("preset00000004");

  await modal.getByTestId("plo-hand-confirm").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Solve queued" })).toBeVisible();
  const body = api.gameTrees[0] as { engineTree: { players: Record<string, unknown>[] } };
  expect(body.engineTree.players).toEqual([
    { seat: "SB", stack: 9700, preset: "preset00000003" },
    { seat: "BB", stack: 7700, preset: "preset00000004" },
    { seat: "BTN", stack: 9700, preset: "preset00000002" },
  ]);
});

test("a stack can be corrected in the form, and a seat with nothing behind is held back", async ({ page }) => {
  api = await open(page, { capabilities: capabilitiesFixture, upload: QUEUED });
  await playTheHand(page);
  await page.getByRole("button", { name: "Yes, solve it" }).click();
  const modal = page.getByRole("dialog", { name: "Pot-Limit Omaha flop solve" });

  await modal.getByLabel("BB stack (bb)").fill("");
  await expect(modal.getByTestId("plo-hand-blocker")).toContainText("BB's stack");
  await expect(modal.getByTestId("plo-hand-confirm")).toBeDisabled();

  await modal.getByLabel("BB stack (bb)").fill("40");
  await expect(modal.getByTestId("plo-hand-blocker")).toHaveCount(0);
  await modal.getByTestId("plo-hand-confirm").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Solve queued" })).toBeVisible();
  const tree = (api.gameTrees[0] as { engineTree: { players: { stack: number }[] } }).engineTree;
  expect(tree.players.map((p) => p.stack)).toEqual([9700, 4000, 9700]);
});

test("the API's refusal is shown in its own words, and the form stays open", async ({ page }) => {
  const refusal = "Multiway solves are not open to every account yet.";
  api = await open(page, {
    capabilities: capabilitiesFixture,
    upload: { status: 403, body: { error: refusal, code: "multiway_off" } },
  });
  await playTheHand(page);
  await page.getByRole("button", { name: "Yes, solve it" }).click();

  const modal = page.getByRole("dialog", { name: "Pot-Limit Omaha flop solve" });
  await modal.getByTestId("plo-hand-confirm").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Could not queue the solve" })).toContainText(refusal);
  await expect(modal.getByTestId("plo-hand-confirm")).toBeEnabled();

  await modal.getByRole("button", { name: "Cancel" }).click();
  await expect(page).toHaveURL(/\/hand-history$/);
  expect(api.savedHands).toHaveLength(1);
});

test.describe("three seats are their own verdict", () => {
  const off = (layer: string, reason: string) => ({
    enabled: false,
    restrictedBy: [layer],
    reasons: [{ layer, reason }],
    reason,
  });

  test("a worker that carries Omaha heads-up only: a three-way hand is offered nothing", async ({ page }) => {
    const caps = capsWithPloSeats(["3"], off("worker", "This queue carries a Pot-Limit Omaha tree heads-up."));
    api = await open(page, { capabilities: caps, upload: QUEUED });
    await playTheHand(page);

    await expect(page).toHaveURL(/\/hand-history$/);
    await expect(offer(page)).toBeHidden();
    expect(api.savedHands).toHaveLength(1);
    expect(api.gameTrees).toHaveLength(0);
  });

  test("and the same hand heads-up is still offered its solve", async ({ page }) => {
    const caps = capsWithPloSeats(["3"], off("api", "Multiway solves are not open to every account yet."));
    api = await open(page, { capabilities: caps, upload: QUEUED });
    await playTheHand(page, 1);

    await expect(offer(page)).toBeVisible();
    await expect(offer(page)).toContainText("heads-up to the flop");
    await page.getByRole("button", { name: "Yes, solve it" }).click();
    const modal = page.getByRole("dialog", { name: "Pot-Limit Omaha flop solve" });
    // The heads-up form: one stack, two seats named OOP and IP.
    await expect(modal.getByTestId("plo-hand-solve")).toContainText("BB (OOP) against BTN (IP)");
    await expect(modal.getByTestId("plo-stack")).toBeVisible();
    await expect(modal.getByTestId("plo-multiway-note")).toHaveCount(0);
  });

  test("heads-up closed and three open: the three-way hand is offered", async ({ page }) => {
    const caps = capsWithPloSeats(["2"], off("api", "Closed for this test."));
    api = await open(page, { capabilities: caps, upload: QUEUED });
    await playTheHand(page);
    await expect(offer(page)).toBeVisible();
    await expect(offer(page)).toContainText("3-way");
  });
});

test("a hand's three-way PLO solve opens on the PLO page, not the hold'em multiway one", async ({ page, isMobile }) => {
  await page.addInitScript(() => window.localStorage.setItem("ht_dev_signed_in", "true"));
  const text = "PLO $2/$5 - three to the flop";
  api = await stubSolverApi(page, {
    handHistories: [{ id: HAND_ID, rawText: text }],
    handSolves: [{ handHistoryId: HAND_ID, jobId: JOB_ID, game: "plo", seats: 3, status: "Done" }],
  });
  await page.goto("/hand-history");

  const link = page.locator("li", { hasText: text }).getByRole("link", { name: "View solution" });
  await expect(link).toHaveAttribute("href", `/solutions/plo?solve=${JOB_ID}`);
  if (!isMobile) await expect(link).toHaveAttribute("target", "_blank");
});

test.describe("the draft, without a browser", () => {
  const spot = {
    seats: [
      { position: "SB", stackMoney: 485, role: "flatCall" as const },
      { position: "BB", stackMoney: 385, role: "bbDefend" as const },
      { position: "CO", stackMoney: 600, role: "flatCall" as const },
      { position: "BTN", stackMoney: 485, role: "open" as const },
    ],
    flopCards: ["Kh", "9h", "4c"],
    potMoney: 60,
    bigBlind: 5,
    observed: [],
  };

  test("four seats: the first and the last are OOP and IP, the rest sit between, each with its stack", () => {
    const draft = ploMultiwayDraftFromHand(spot);
    expect(ploSeatsOf(draft).map((s) => [s.slot, s.seat, s.stack])).toEqual([
      ["oop", "SB", "97"],
      ["mid", "BB", "77"],
      ["mid", "CO", "120"],
      ["ip", "BTN", "97"],
    ]);
    // Four players open on the smaller tree: the three-way one with no raise and the river checked down.
    expect(draft.flopTree).toEqual(ploMultiwayFlopSizes(4));
    expect(draft.flopTree.flop).toEqual({ ...ploMultiwayFlopSizes().flop, maxRaises: 0 });
    expect(draft.flopTree.turn).toEqual(ploMultiwayFlopSizes().turn);
    expect(draft.flopTree.river.ip.bet).toBe("");
    expect(ploDraftBlocker(draft)).toBeNull();

    const { engineTree, body } = buildPloHandUpload(draft, { handHistoryId: 7, bigBlind: 5 });
    expect(body.kind).toBe("handHistory");
    expect(engineTree.players.map((p) => [p.seat, p.stack])).toEqual([
      ["SB", 9700],
      ["BB", 7700],
      ["CO", 12000],
      ["BTN", 9700],
    ]);
    // Two sizing keys however many seats: the first seat's, and everyone else's.
    expect(Object.keys(engineTree.bet_sizing.flop!)).toEqual(["oop", "ip", "allin_threshold", "max_raises"]);
    expect(engineTree.bet_sizing.river!.oop.bets).toEqual([]);
    expect(engineTree.bet_sizing.river!.ip.bets).toEqual([]);
    expect(engineTree.bet_sizing.flop!.max_raises).toBe(1);
  });

  test("a size the hand used replaces a default; with four players its river bet is not put back", () => {
    const observed = [
      { street: "flop" as const, role: "ip" as const, kind: "bet" as const, pct: 75, allIn: false },
      { street: "river" as const, role: "ip" as const, kind: "bet" as const, pct: 80, allIn: false },
    ];
    const four = ploMultiwayDraftFromHand({ ...spot, observed });
    expect(four.flopTree.flop.ip.bet).toBe("75");
    expect(four.flopTree.river).toEqual(ploMultiwayFlopSizes(4).river);

    // Three players keep their river, and the hand's size goes on it.
    const three = ploMultiwayDraftFromHand({ ...spot, seats: spot.seats.filter((s) => s.position !== "CO"), observed });
    expect(three.flopTree.river.ip.bet).toBe("80");
    expect(three.flopTree.flop.ip.bet).toBe("75");
  });

  test("a preset for a seat in the middle is named in the upload, and can be taken off again", () => {
    const draft = withPloSeat(ploMultiwayDraftFromHand(spot), { slot: "mid", index: 1 }, { preset: "preset00000003" });
    const players = buildPloHandUpload(draft, { handHistoryId: null, bigBlind: 5 }).engineTree.players;
    expect(players[2]).toEqual({ seat: "CO", stack: 12000, preset: "preset00000003" });
    expect(players[1]).toHaveProperty("range");

    const typed = withPloSeat(draft, { slot: "mid", index: 1 }, { preset: null });
    expect(buildPloHandUpload(typed, { handHistoryId: null, bigBlind: 5 }).engineTree.players[2]).toHaveProperty("range");
  });

  test("seats out of order, a seat too many and an empty stack are all held back", () => {
    const draft = ploMultiwayDraftFromHand(spot);
    expect(ploDraftBlocker({ ...draft, seats: { ...draft.seats, oop: draft.seats.ip } })).toContain("acting order");
    const seven = {
      ...draft,
      mid: ["BB", "UTG", "MP", "HJ", "CO"].map((seat) => ({ seat, range: "*" })),
      stacks: Array.from({ length: 7 }, () => "50"),
    };
    expect(ploDraftBlocker(seven)).toContain("three to 6");
    expect(ploDraftBlocker({ ...draft, stacks: ["97", "0", "120", "97"] })).toBe("BB's stack has to be more than zero.");
    // Three or more players are a flop tree and nothing else.
    expect(ploDraftBlocker({ ...draft, street: "turn", board: "Kh 9h 4c 2s" })).toContain("from the flop");
  });
});
