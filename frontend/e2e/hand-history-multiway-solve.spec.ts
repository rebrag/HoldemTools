import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stubSolverApi, type ApiStub } from "./fixtures/api";
import capabilitiesFixture from "./fixtures/solver-capabilities.json" with { type: "json" };
import {
  buildMultiwayHandUpload,
  defaultMultiwaySizes,
  multiwayDraftBlocker,
  multiwayDraftFromHand,
  multiwayEngineMaxRaises,
  multiwaySeatsValid,
  multiwaySizesFromHand,
} from "../src/lib/solver/multiwayHandSolve";

/**
 * A recorded hold'em hand that went to the flop three-handed is offered a
 * multiway solve.
 *
 * Heads-up hands keep the tree panel they always had. With three or more
 * players at the flop there is no PioSOLVER tree to build, so the offer is the
 * running system's to make: the recorder asks GET /api/solver/capabilities and
 * offers only on an enabled `handHistory` option for hold'em at that seat
 * count. The modal is the same tree panel with a range card and a stack per
 * seat, in big blinds, and bet sizes for two groups: the seat that acts first
 * and everybody else, which is how the engine reads a tree's sizing.
 *
 * fixtures/handhistory-multiway-upload.json is the upload the recorder emits
 * for the hand played here. The backend suite posts that very file
 * (MultiwaySolveTests) and the worker's suite composes the sampled solve from
 * its tree and runs the real engine's dry-run over it (test_multiway), so the
 * three layers agree about one set of bytes. Regenerate with
 * WRITE_SOLVER_FIXTURE=1 after a deliberate change.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_FIXTURE = path.join(here, "fixtures", "handhistory-multiway-upload.json");

const HAND_ID = 41;
const JOB_ID = "7c2e9a40-5b1d-4e8f-a3c6-9d0b1e2f3a4c";

/** Three-handed $2/$5 hold'em, the flop already on the felt. Seat 0 is the
 *  button, seat 1 the small blind, seat 2 the big blind (the short stack). */
const setup = () => {
  const seat = (stack: string) => ({ occupied: true, name: "", stack, holeCards: [null, null] });
  return {
    tableSize: 3,
    game: "Holdem",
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
    board: ["Ks", "7d", "2c", null, null],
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
const capsWith = (edit: (caps: Caps) => void) => {
  const caps: Caps = structuredClone(capabilitiesFixture);
  edit(caps);
  return caps;
};

const open = async (
  page: Page,
  solver: Parameters<typeof stubSolverApi>[1] extends infer O ? (O extends { solver?: infer S } ? S : never) : never
): Promise<ApiStub> => {
  await page.addInitScript((state) => {
    window.localStorage.setItem("ht_dev_signed_in", "true");
    if (!window.sessionStorage.getItem("seeded")) {
      window.sessionStorage.setItem("seeded", "1");
      window.localStorage.setItem("ht_handhistory_draft_v1", JSON.stringify(state));
    }
  }, setup());
  const api = await stubSolverApi(page, { solver, savedHandId: HAND_ID });
  await page.goto("/hand-history/create");
  await expect(page.getByRole("button", { name: /quick setup/i })).toBeVisible();
  return api;
};

const QUEUED = {
  body: { ok: true, jobId: JOB_ID, solver: "htsolver", typicalSeconds: 2100, kind: "handHistory", game: "nlhe" },
};

let api: ApiStub | undefined;

test.afterEach(() => {
  if (api) expect(api.unhandled).toEqual([]);
  api = undefined;
});

test("a hand that went to the flop three-handed is offered a multiway solve, on its own flop, pot and stacks", async ({
  page,
  isMobile,
}) => {
  api = await open(page, { capabilities: capabilitiesFixture, upload: QUEUED });
  await playTheHand(page);

  // The prompt says how many players and how long, from the worker's settings.
  await expect(offer(page)).toBeVisible();
  await expect(offer(page)).toHaveAttribute("data-game", "nlhe");
  await expect(offer(page)).toHaveAttribute("data-players", "3");
  await expect(offer(page)).toContainText("3-way");
  await expect(offer(page)).toContainText("up to 45 minutes");
  await page.getByRole("button", { name: "Yes, solve it" }).click();

  // The tree panel, with a seat per player in the order they act.
  const modal = page.getByRole("dialog", { name: "Multiway flop solve" });
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId("multiway-hand-solve")).toContainText("3 players");
  await expect(modal.getByTestId("multiway-hand-solve")).toContainText("SB, BB, BTN");
  for (const seat of ["SB", "BB", "BTN"]) {
    await expect(modal.getByTitle(`${seat} starting range - click to edit`)).toBeVisible();
  }
  // No swap between two ranges: the row is the table's order.
  await expect(modal.getByRole("button", { name: "Swap OOP and IP starting ranges" })).toHaveCount(0);

  // 45 in the pot at $5 a big blind, and each player's own stack behind.
  await expect(modal.getByLabel("Pot (bb)")).toHaveValue("9");
  await expect(modal.getByLabel("SB stack behind, in big blinds")).toHaveValue("97");
  await expect(modal.getByLabel("BB stack behind, in big blinds")).toHaveValue("77");
  await expect(modal.getByLabel("BTN stack behind, in big blinds")).toHaveValue("97");
  // One stack for the table would be wrong here, so there is no such field.
  await expect(modal.getByLabel("Stacks (bb)")).toHaveCount(0);

  // Sizes are for the seat that acts first and for everybody else, and say so.
  await expect(modal).toContainText("First to act (SB)");
  await expect(modal).toContainText("Everybody else (BB, BTN)");
  await expect(modal.getByTestId("multiway-hand-note")).toContainText("two groups");
  await expect(modal.getByTestId("multiway-hand-raises")).toHaveValue("1");
  // What the worker does with a multiway flop, in its words.
  await expect(modal).toContainText("at most 1.5 billion");
  await expect(modal.getByTestId("multiway-hand-blocker")).toHaveCount(0);

  await modal.getByTestId("multiway-hand-confirm").click();
  // What the upload did is a toast, so it is still up once the form has closed.
  await expect(page.getByTestId("toast").filter({ hasText: "Solve queued" })).toContainText("hand list");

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
      bet_sizing: Record<string, { oop?: unknown; ip?: unknown; max_raises?: number }>;
    };
  };
  expect(body.kind).toBe("handHistory");
  expect(body.handHistoryId).toBe(HAND_ID);
  expect(body.bigBlind).toBe(5);
  expect(body.text).toBe("");
  expect(body).not.toHaveProperty("seats");
  expect(body).not.toHaveProperty("label");
  expect(body).not.toHaveProperty("solver");
  expect(body.engineTree.game).toBe("nlhe");
  expect(body.engineTree.board).toBe("Ks 7d 2c");
  expect(body.engineTree.chip_scale).toBe(100);
  expect(body.engineTree.pot).toBe(900);
  expect(body.engineTree.players.map((p) => [p.seat, p.stack])).toEqual([
    ["SB", 9700],
    ["BB", 7700],
    ["BTN", 9700],
  ]);
  for (const player of body.engineTree.players) expect(player.range.length).toBeGreaterThan(0);
  // Every street has sizes for both groups, and the form's "one raise after a
  // bet" is the engine's two aggressive actions a street.
  for (const street of ["flop", "turn", "river"]) {
    expect(body.engineTree.bet_sizing[street]).toHaveProperty("oop");
    expect(body.engineTree.bet_sizing[street]).toHaveProperty("ip");
    expect(body.engineTree.bet_sizing[street].max_raises).toBe(2);
  }

  const json = JSON.stringify(body, null, 1) + "\n";
  if (process.env.WRITE_SOLVER_FIXTURE === "1") {
    if (!isMobile) fs.writeFileSync(UPLOAD_FIXTURE, json);
  } else {
    expect(json).toBe(fs.readFileSync(UPLOAD_FIXTURE, "utf8").replace(/\r\n/g, "\n"));
  }

  // Then on to the hand list, as after any saved hand.
  await expect(page).toHaveURL(/\/hand-history$/, { timeout: 10_000 });
});

test("a stack can be corrected in the form, and a tree nobody can bet in is held back", async ({ page }) => {
  api = await open(page, { capabilities: capabilitiesFixture, upload: QUEUED });
  await playTheHand(page);
  await page.getByRole("button", { name: "Yes, solve it" }).click();
  const modal = page.getByRole("dialog", { name: "Multiway flop solve" });

  await modal.getByLabel("BB stack behind, in big blinds").fill("");
  await expect(modal.getByTestId("multiway-hand-blocker")).toBeVisible();
  await expect(modal.getByTestId("multiway-hand-confirm")).toBeDisabled();

  await modal.getByLabel("BB stack behind, in big blinds").fill("40");
  await modal.getByTestId("multiway-hand-raises").selectOption("0");
  await expect(modal.getByTestId("multiway-hand-blocker")).toHaveCount(0);
  await modal.getByTestId("multiway-hand-confirm").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Solve queued" })).toBeVisible();

  const tree = (api.gameTrees[0] as { engineTree: { players: { stack: number }[]; bet_sizing: { flop: { max_raises: number } } } })
    .engineTree;
  expect(tree.players.map((p) => p.stack)).toEqual([9700, 4000, 9700]);
  // No raise after a bet is one aggressive action a street.
  expect(tree.bet_sizing.flop.max_raises).toBe(1);
});

test("declining it saves the hand and moves on", async ({ page }) => {
  api = await open(page, { capabilities: capabilitiesFixture, upload: QUEUED });
  await playTheHand(page);

  await expect(offer(page)).toBeVisible();
  await page.getByRole("button", { name: "No thanks" }).click();
  await expect(page).toHaveURL(/\/hand-history$/);
  expect(api.savedHands).toHaveLength(1);
  expect(api.gameTrees).toHaveLength(0);
});

test("the API's refusal is shown in its own words, and the form stays open", async ({ page }) => {
  const refusal = "Multiway hold'em solves are not open to every account yet.";
  api = await open(page, {
    capabilities: capabilitiesFixture,
    upload: { status: 403, body: { error: refusal, code: "multiway_off" } },
  });
  await playTheHand(page);
  await page.getByRole("button", { name: "Yes, solve it" }).click();

  const modal = page.getByRole("dialog", { name: "Multiway flop solve" });
  await modal.getByTestId("multiway-hand-confirm").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Could not queue the solve" })).toContainText(refusal);
  await expect(modal.getByTestId("multiway-hand-confirm")).toBeEnabled();

  await modal.getByRole("button", { name: "Cancel" }).click();
  await expect(page).toHaveURL(/\/hand-history$/);
  expect(api.savedHands).toHaveLength(1);
});

test("the same hand heads-up keeps the hold'em tree panel, and asks the solver nothing", async ({ page }) => {
  // No capabilities route at all: a request for one would be unhandled.
  api = await open(page, {});
  await playTheHand(page, 1);

  await expect(offer(page)).toBeVisible();
  await expect(offer(page)).toContainText("heads-up to the flop");
  await page.getByRole("button", { name: "Yes, solve it" }).click();
  await expect(page.getByRole("dialog", { name: "Tree building parameters" })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Multiway flop solve" })).toHaveCount(0);
});

test.describe("when the running system cannot solve a three-way flop, none is offered", () => {
  const cases: [string, unknown][] = [
    [
      "an API from before recorded-hand solves",
      capsWith((caps) => {
        delete caps.handHistory;
      }),
    ],
    [
      "an API whose recorded hands are Omaha only",
      capsWith((caps) => {
        const hand = caps.handHistory as { games: { id: string }[] };
        hand.games = hand.games.filter((g) => g.id !== "nlhe");
      }),
    ],
    [
      "three players are closed to this account",
      capsWith((caps) => {
        const reason = "Multiway hold'em solves are not open to every account yet.";
        const off = { enabled: false, restrictedBy: ["api"], reasons: [{ layer: "api", reason }], reason };
        const hand = (caps.handHistory as { games: { id: string; players: { id: string }[] }[] }).games.find(
          (g) => g.id === "nlhe"
        )!;
        hand.players = hand.players.map((p) => (p.id === "3" ? { ...p, ...off } : p));
      }),
    ],
    [
      "no worker is reporting",
      { ...capabilitiesFixture, available: false, unavailableReason: "No solver is running right now." },
    ],
  ];

  for (const [name, capabilities] of cases) {
    test(name, async ({ page }) => {
      api = await open(page, { capabilities, upload: QUEUED });
      await playTheHand(page);

      await expect(page).toHaveURL(/\/hand-history$/);
      await expect(offer(page)).toBeHidden();
      expect(api.savedHands).toHaveLength(1);
      expect(api.gameTrees).toHaveLength(0);
    });
  }

  test("an API from before capabilities (a 404)", async ({ page }) => {
    api = await open(page, {});
    await playTheHand(page);

    await expect(page).toHaveURL(/\/hand-history$/);
    await expect(offer(page)).toBeHidden();
    expect(api.unhandled).toHaveLength(1);
    expect(api.unhandled[0]).toMatch(/\/api\/solver\/capabilities$/);
    api = undefined;
  });
});

test("a hand's multiway solve is linked from the hand list", async ({ page, isMobile }) => {
  await page.addInitScript(() => window.localStorage.setItem("ht_dev_signed_in", "true"));
  const text = "NLH $2/$5 - three to the flop";
  api = await stubSolverApi(page, {
    handHistories: [
      { id: HAND_ID, rawText: text },
      { id: HAND_ID + 1, rawText: "NLH $2/$5 - still being solved" },
    ],
    handSolves: [
      { handHistoryId: HAND_ID, jobId: JOB_ID, game: "nlhe", seats: 3, status: "Done" },
      {
        handHistoryId: HAND_ID + 1,
        jobId: "00000000-0000-4000-8000-000000000003",
        game: "nlhe",
        seats: 3,
        status: "Solving",
      },
    ],
  });
  await page.goto("/hand-history");

  const link = page.locator("li", { hasText: text }).getByRole("link", { name: "View solution" });
  await expect(link).toHaveAttribute("href", `/solutions/multiway?solve=${JOB_ID}`);
  if (!isMobile) await expect(link).toHaveAttribute("target", "_blank");
  await expect(
    page.locator("li", { hasText: "still being solved" }).getByRole("link", { name: "View solution" })
  ).toHaveCount(0);
});

/* ---------- the draft and the upload, as pure logic ---------- */

test.describe("the multiway draft (multiwayHandSolve.ts)", () => {
  const spot = (): Parameters<typeof multiwayDraftFromHand>[0] => ({
    seats: [
      { position: "SB", stackMoney: 485, range: { AA: 1, KK: 1 } },
      { position: "BB", stackMoney: 385, range: { QQ: 1, JJ: 0.5 } },
      { position: "BTN", stackMoney: 485, range: { AKs: 1 } },
    ],
    flopCards: ["Ks", "7d", "2c"],
    potMoney: 45,
    bigBlind: 5,
    observed: [],
  });

  test("seats are 3 to 9 positions in the order they act after the flop", () => {
    expect(multiwaySeatsValid(["SB", "BB", "BTN"])).toBe(true);
    expect(multiwaySeatsValid(["BB", "UTG", "CO", "BTN"])).toBe(true);
    expect(multiwaySeatsValid(["BB", "BTN"])).toBe(false);
    expect(multiwaySeatsValid(["BTN", "SB", "BB"])).toBe(false);
    expect(multiwaySeatsValid(["SB", "SB", "BTN"])).toBe(false);
    expect(multiwaySeatsValid(["SB", "BB", "XX"])).toBe(false);
  });

  test("the form's raises after a bet are the engine's aggressive actions less one", () => {
    expect(multiwayEngineMaxRaises(0)).toBe(1);
    expect(multiwayEngineMaxRaises(1)).toBe(2);
  });

  test("a size the hand used replaces the default, so the tree never grows", () => {
    const base = defaultMultiwaySizes();
    const used = multiwaySizesFromHand([
      { street: "flop", role: "ip", kind: "bet", pct: 66.7, allIn: false },
      { street: "turn", role: "oop", kind: "bet", pct: 40, allIn: false },
      { street: "river", role: "ip", kind: "raise", pct: 320, allIn: true },
    ]);
    expect(used.others.flop.bet).toBe("67");
    expect(used.first.flop.bet).toBe(base.first.flop.bet);
    // The first seat's lead follows its bet until the hand shows a lead of its own.
    expect(used.first.turn.bet).toBe("40");
    expect(used.first.turn.donk).toBe("40");
    expect(used.others.river.raise).toBe("a");
    // One size a box, as in the default.
    for (const seat of [used.first, used.others]) {
      for (const street of ["flop", "turn", "river"] as const) {
        expect(seat[street].bet.trim().split(/[ ,]+/)).toHaveLength(1);
        expect(seat[street].raise.trim().split(/[ ,]+/)).toHaveLength(1);
      }
    }
  });

  test("a draft from a hand is in big blinds and ready to send, and what blocks one is said", () => {
    const draft = multiwayDraftFromHand(spot());
    expect(draft.pot).toBe("9");
    expect(draft.seats.map((s) => s.stack)).toEqual(["97", "77", "97"]);
    expect(multiwayDraftBlocker(draft)).toBeNull();
    expect(multiwayDraftBlocker({ ...draft, pot: "0" })).toMatch(/pot/i);
    expect(multiwayDraftBlocker({ ...draft, board: "Ks 7d" })).toMatch(/flop/i);
    const oneStack = { ...draft, seats: draft.seats.map((s, i) => ({ ...s, stack: i === 0 ? "50" : "0" })) };
    expect(multiwayDraftBlocker(oneStack)).toMatch(/two players/i);
    const noRange = { ...draft, seats: draft.seats.map((s, i) => (i === 1 ? { ...s, range: {} } : s)) };
    expect(multiwayDraftBlocker(noRange)).toMatch(/BB has no hands/);
  });

  test("the upload is a recorded hand's: a tree, the hand's id and its big blind, nothing else of the hand", () => {
    const { body, engineTree } = buildMultiwayHandUpload(multiwayDraftFromHand(spot()), {
      handHistoryId: 7,
      bigBlind: 5,
    });
    expect(body.kind).toBe("handHistory");
    expect(body.text).toBe("");
    expect(body.handHistoryId).toBe(7);
    expect(body.bigBlind).toBe(5);
    expect(body.engineTree).toBe(engineTree);
    const tree = engineTree as unknown as { game: string; pot: number; players: { seat: string; stack: number }[] };
    expect(tree.game).toBe("nlhe");
    expect(tree.pot).toBe(900);
    expect(tree.players.map((p) => [p.seat, p.stack])).toEqual([
      ["SB", 9700],
      ["BB", 7700],
      ["BTN", 9700],
    ]);
  });

  test("four players at the flop open on the smaller tree: no raise, and the river checked down", () => {
    // A cutoff open called in three places; the hand went on to a river bet.
    const four: Parameters<typeof multiwayDraftFromHand>[0] = {
      ...spot(),
      seats: [
        { position: "SB", stackMoney: 485, range: { AA: 1, KK: 1 } },
        { position: "BB", stackMoney: 385, range: { QQ: 1, JJ: 0.5 } },
        { position: "CO", stackMoney: 485, range: { AKs: 1 } },
        { position: "BTN", stackMoney: 300, range: { TT: 1 } },
      ],
      potMoney: 60,
      observed: [
        { street: "flop", role: "ip", kind: "bet", pct: 33, allIn: false },
        { street: "river", role: "ip", kind: "bet", pct: 75, allIn: false },
      ],
    };
    const draft = multiwayDraftFromHand(four);
    expect(draft.pot).toBe("12");
    expect(draft.seats.map((s) => s.stack)).toEqual(["97", "77", "97", "60"]);
    expect(draft.raisesAfterBet).toBe("0");
    // The hand's flop size replaces the default; its river bet is not a box this tree has.
    expect(draft.others.flop.bet).toBe("33");
    expect(draft.others.turn.bet).toBe("66");
    expect(draft.first.turn.donk).toBe("66");
    expect([draft.first.river.bet, draft.others.river.bet, draft.first.river.donk]).toEqual(["", "", ""]);
    expect(multiwayDraftBlocker(draft)).toBeNull();

    const { engineTree } = buildMultiwayHandUpload(draft, { handHistoryId: 7, bigBlind: 5 });
    const tree = engineTree as unknown as {
      players: { seat: string }[];
      bet_sizing: Record<string, { oop: { bets: number[] }; ip: { bets: number[] }; max_raises: number }>;
    };
    expect(tree.players.map((p) => p.seat)).toEqual(["SB", "BB", "CO", "BTN"]);
    expect(tree.bet_sizing.flop.ip.bets).toEqual([33]);
    expect(tree.bet_sizing.river.oop.bets).toEqual([]);
    expect(tree.bet_sizing.river.ip.bets).toEqual([]);
    expect(tree.bet_sizing.flop.max_raises).toBe(1);

    // Three players are the tree they were: a raise after a bet, and a river.
    const three = multiwayDraftFromHand(spot());
    expect(three.raisesAfterBet).toBe("1");
    expect(three.others.river.bet).toBe("66");
  });
});
