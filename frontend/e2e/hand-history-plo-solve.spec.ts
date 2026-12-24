import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stubSolverApi, type ApiStub } from "./fixtures/api";
import capabilitiesFixture from "./fixtures/solver-capabilities.json" with { type: "json" };
import presetCatalogue from "./fixtures/range-presets.json" with { type: "json" };

/**
 * A recorded hand is offered a solve in its own game.
 *
 * A hand that was heads-up to the flop used to be offered the hold'em tree
 * panel whatever was dealt, so a Pot-Limit Omaha hand got hold'em charts and a
 * hold'em solve. Now the offer follows the hand's game: hold'em is the panel it
 * always was, Pot-Limit Omaha is the /solver PLO flop form on the hand's own
 * flop, pot and stacks, and a game with no solver yet (five-card Omaha) is
 * offered nothing.
 *
 * Whether a PLO hand CAN be solved is the running system's answer, not this
 * build's: the recorder asks GET /api/solver/capabilities and offers only on
 * an enabled `handHistory` option for the game and the players at the flop.
 * An API from before that key, a worker that is down, or a game closed to the
 * account all read as "offer nothing", and the hand saves as it always did.
 *
 * fixtures/handhistory-plo-upload.json is the upload the recorder emits for
 * the hand played here. The backend suite posts that very file
 * (PloHandSolveTests) and the worker's suite composes a sampled solve from its
 * tree and runs the real engine's dry-run over it (test_plo_flop), so the three
 * layers agree about one set of bytes. Regenerate with WRITE_SOLVER_FIXTURE=1
 * after a deliberate change.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_FIXTURE = path.join(here, "fixtures", "handhistory-plo-upload.json");

const HAND_ID = 41;
const JOB_ID = "5d0e7c1a-2b3f-4a6d-8c9e-0f1a2b3c4d5e";

/** Three-handed $2/$5, the flop already on the felt. Seat 0 is the button, so
 *  seat 1 is the small blind and seat 2 the big blind. No hole cards: a live
 *  hand is usually recorded without the villain's, and often without hero's. */
const setup = (game: "Holdem" | "PLO" | "PLO5") => {
  const cards = game === "PLO" ? 4 : game === "PLO5" ? 5 : 2;
  const seat = (stack: string) => ({
    occupied: true,
    name: "",
    stack,
    holeCards: Array.from({ length: cards }, () => null),
  });
  return {
    tableSize: 3,
    game,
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

/** The button opens to 15, the small blind folds, the big blind calls; the big
 *  blind checks the flop, the button bets half the pot and takes it down.
 *  32 in the middle at the flop, 385 behind for the shorter stack. */
const playTheHand = async (page: Page) => {
  const panel = controls(page);
  await page.getByRole("button", { name: /Start/ }).click();
  await panel.getByLabel("Raise to").fill("15");
  await panel.getByRole("button", { name: /^Raise/ }).click();
  await panel.getByRole("button", { name: "Fold", exact: true }).click();
  await panel.getByRole("button", { name: /^Call/ }).click();
  // The flop.
  await panel.getByRole("button", { name: "Check", exact: true }).click();
  await panel.getByLabel("Bet amount").fill("16");
  await panel.getByRole("button", { name: /^Bet/ }).click();
  await panel.getByRole("button", { name: "Fold", exact: true }).click();
};

const offer = (page: Page) => page.getByTestId("solve-offer");

/** The response as something to edit: an older API's has no `handHistory`. */
type Caps = Omit<typeof capabilitiesFixture, "handHistory"> & { handHistory?: unknown };

/** The capabilities response with the recorded-hand answer for PLO replaced. */
const capsWithHand = (edit: (caps: Caps) => void) => {
  const caps: Caps = structuredClone(capabilitiesFixture);
  edit(caps);
  return caps;
};

const open = async (
  page: Page,
  game: "Holdem" | "PLO" | "PLO5",
  solver: Parameters<typeof stubSolverApi>[1] extends infer O ? (O extends { solver?: infer S } ? S : never) : never,
  /** The catalogue of range presets; without it the API lists none. */
  rangePresets?: unknown
): Promise<ApiStub> => {
  await page.addInitScript((state) => {
    window.localStorage.setItem("ht_dev_signed_in", "true");
    // Only on the way in: once the hand is saved the recorder clears its
    // draft, and nothing here should put it back.
    if (!window.sessionStorage.getItem("seeded")) {
      window.sessionStorage.setItem("seeded", "1");
      window.localStorage.setItem("ht_handhistory_draft_v1", JSON.stringify(state));
    }
  }, setup(game));
  const api = await stubSolverApi(page, { solver, savedHandId: HAND_ID, rangePresets });
  await page.goto("/hand-history/create");
  await expect(page.getByRole("button", { name: /quick setup/i })).toBeVisible();
  return api;
};

const QUEUED = {
  body: { ok: true, jobId: JOB_ID, solver: "htsolver", typicalSeconds: 1380, kind: "handHistory", game: "plo" },
};

let api: ApiStub | undefined;

test.afterEach(() => {
  if (api) expect(api.unhandled).toEqual([]);
  api = undefined;
});

test("a Pot-Limit Omaha hand is offered a PLO flop solve, on its own flop, pot and stacks", async ({
  page,
  isMobile,
}) => {
  api = await open(page, "PLO", { capabilities: capabilitiesFixture, upload: QUEUED });
  await playTheHand(page);

  // The prompt names the game and how long a PLO flop can take, from the
  // worker's own settings.
  await expect(offer(page)).toBeVisible();
  await expect(offer(page)).toHaveAttribute("data-game", "plo");
  await expect(offer(page)).toContainText("Pot-Limit Omaha");
  await expect(offer(page)).toContainText("up to 45 minutes");
  await page.getByRole("button", { name: "Yes, solve it" }).click();

  // Not the hold'em panel: the PLO form, on the hand's spot.
  const modal = page.getByRole("dialog", { name: "Pot-Limit Omaha flop solve" });
  await expect(modal).toBeVisible();
  await expect(page.getByText("Tree building parameters")).toHaveCount(0);
  await expect(modal.getByTestId("plo-hand-solve")).toContainText("BB (OOP) against BTN (IP)");

  // The flop is the hand's, and is not offered for changing.
  await expect(modal.getByTestId("plo-board-locked")).toBeVisible();
  await expect(modal.getByTestId("plo-board-text")).toHaveCount(0);
  await expect(modal.getByRole("button", { name: "Random" })).toHaveCount(0);
  await expect(modal.getByTestId("plo-board").getByRole("button")).toHaveCount(0);

  // 32 in the pot and 385 behind at $5 a big blind.
  await expect(modal.getByTestId("plo-pot")).toHaveValue("6.4");
  await expect(modal.getByTestId("plo-stack")).toHaveValue("77");
  // The bet the button made (half the pot) is in its flop sizes, in place of
  // the default nearest it rather than beside both.
  await expect(modal.getByTestId("plo-flop-ip-bet")).toHaveValue("50 75");
  await expect(modal.getByTestId("plo-flop-oop-bet")).toHaveValue("33 75");

  // Ranges are stand-ins by how each player came in, and the modal says so.
  await expect(modal.getByTestId("plo-hand-ranges-note")).toContainText("rough stand-ins");
  const raiser = await modal.getByTestId("plo-range-ip").inputValue();
  const caller = await modal.getByTestId("plo-range-oop").inputValue();
  expect(raiser).toContain("AA,KK,QQ,JJ,TT,99,88,77");
  expect(caller).not.toBe(raiser);
  expect(caller).not.toBe("*");
  // What the worker does with a PLO flop, in its words.
  await expect(modal).toContainText("at most 1 billion");

  await modal.getByTestId("plo-hand-confirm").click();
  // What the upload did is a toast, so it is still up once the form has closed.
  const queued = page.getByTestId("toast").filter({ hasText: "Solve queued" });
  await expect(queued).toContainText("Recent solves took about 23 min");
  await expect(queued).toContainText("PLO Solutions page");

  // One upload: a recorded hand's, linked to the hand that was just saved,
  // with no Pio text, no names and no hole cards.
  expect(api.savedHands).toHaveLength(1);
  expect(api.gameTrees).toHaveLength(1);
  const body = api.gameTrees[0] as Record<string, unknown> & {
    engineTree: { game: string; board: string; pot: number; players: { seat: string; stack: number }[] };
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
  expect(body.engineTree.pot).toBe(640);
  expect(body.engineTree.players.map((p) => [p.seat, p.stack])).toEqual([
    ["BB", 7700],
    ["BTN", 7700],
  ]);

  // The bytes the other two layers read.
  const json = JSON.stringify(body, null, 1) + "\n";
  if (process.env.WRITE_SOLVER_FIXTURE === "1") {
    if (!isMobile) fs.writeFileSync(UPLOAD_FIXTURE, json);
  } else {
    expect(json).toBe(fs.readFileSync(UPLOAD_FIXTURE, "utf8").replace(/\r\n/g, "\n"));
  }

  // Then on to the hand list, as after any saved hand.
  await expect(page).toHaveURL(/\/hand-history$/, { timeout: 10_000 });
});

test("with range presets, each seat starts on the one that fits how the player came in", async ({ page }) => {
  api = await open(page, "PLO", { capabilities: capabilitiesFixture, upload: QUEUED }, presetCatalogue);
  await playTheHand(page);
  await page.getByRole("button", { name: "Yes, solve it" }).click();
  const modal = page.getByRole("dialog", { name: "Pot-Limit Omaha flop solve" });

  // The button raised first in and the big blind called: the catalogue has a
  // raise tagged for the button and a call tagged for the big blind.
  await expect(modal.getByTestId("plo-preset-ip")).toHaveValue("preset00000002");
  await expect(modal.getByTestId("plo-preset-oop")).toHaveValue("preset00000004");
  const note = modal.getByTestId("plo-hand-presets-note");
  await expect(note).toContainText("preflop-solver presets");
  await expect(note).toContainText("BB Loose call RFI");
  await expect(note).toContainText("BTN Raise 23%");
  // Nothing on screen is a rough stand-in, so nothing says so.
  await expect(modal.getByTestId("plo-hand-ranges-note")).toHaveCount(0);

  // A seat can still be typed, and starts from the stand-in it would have had.
  await modal.getByTestId("plo-range-mode-oop-typed").click();
  await expect(modal.getByTestId("plo-range-oop")).toHaveValue(/^AA,KK,QQ/);
  // Going back to a preset goes back to the one picked for the seat, not the
  // first in the list.
  await modal.getByTestId("plo-range-mode-oop-preset").click();
  await expect(modal.getByTestId("plo-preset-oop")).toHaveValue("preset00000004");

  await modal.getByTestId("plo-hand-confirm").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Solve queued" })).toBeVisible();
  const body = api.gameTrees[0] as { kind: string; engineTree: { players: Record<string, unknown>[] } };
  expect(body.kind).toBe("handHistory");
  // Each seat names its preset; no megabyte of hands, and no typed range.
  expect(body.engineTree.players).toEqual([
    { seat: "BB", stack: 7700, preset: "preset00000004" },
    { seat: "BTN", stack: 7700, preset: "preset00000002" },
  ]);
});

test("a seat the catalogue has nothing for keeps its stand-in, and the modal says which", async ({ page }) => {
  // Only raises in the catalogue: nothing a caller's range could be.
  const raises = { ...presetCatalogue, presets: presetCatalogue.presets.filter((p) => p.role === "open") };
  api = await open(page, "PLO", { capabilities: capabilitiesFixture, upload: QUEUED }, raises);
  await playTheHand(page);
  await page.getByRole("button", { name: "Yes, solve it" }).click();
  const modal = page.getByRole("dialog", { name: "Pot-Limit Omaha flop solve" });

  await expect(modal.getByTestId("plo-preset-ip")).toHaveValue("preset00000002");
  await expect(modal.getByTestId("plo-range-oop")).toHaveValue(/^AA,KK,QQ/);
  await expect(modal.getByTestId("plo-hand-presets-note")).toContainText("One range is a preflop-solver preset");
  await expect(modal.getByTestId("plo-hand-ranges-note")).toContainText("The other range is a rough stand-in");
});

test("declining it saves the hand and moves on", async ({ page }) => {
  api = await open(page, "PLO", { capabilities: capabilitiesFixture, upload: QUEUED });
  await playTheHand(page);

  await expect(offer(page)).toBeVisible();
  await page.getByRole("button", { name: "No thanks" }).click();
  await expect(page).toHaveURL(/\/hand-history$/);
  expect(api.savedHands).toHaveLength(1);
  expect(api.gameTrees).toHaveLength(0);
});

test("the API's refusal is shown in its own words, and the form stays open", async ({ page }) => {
  const refusal = "You already have a solve queued or running. It has to finish before the next one.";
  api = await open(page, "PLO", {
    capabilities: capabilitiesFixture,
    upload: { status: 429, body: { error: refusal, code: "open_jobs" } },
  });
  await playTheHand(page);
  await page.getByRole("button", { name: "Yes, solve it" }).click();

  const modal = page.getByRole("dialog", { name: "Pot-Limit Omaha flop solve" });
  await modal.getByTestId("plo-hand-confirm").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Could not queue the solve" })).toContainText(refusal);
  await expect(modal.getByTestId("plo-hand-confirm")).toBeEnabled();

  // The hand itself was saved all the same; closing goes on to the list.
  await modal.getByRole("button", { name: "Cancel" }).click();
  await expect(page).toHaveURL(/\/hand-history$/);
  expect(api.savedHands).toHaveLength(1);
});

test("a five-card Omaha hand is offered nothing, and asks the solver nothing", async ({ page }) => {
  // No capabilities route at all: a request for one would be unhandled.
  api = await open(page, "PLO5", {});
  await playTheHand(page);

  await expect(page).toHaveURL(/\/hand-history$/);
  await expect(offer(page)).toBeHidden();
  expect(api.savedHands).toHaveLength(1);
  expect(api.gameTrees).toHaveLength(0);
});

test("a save that fails is a toast and a mark on the hand, and the next save goes through", async ({ page }) => {
  api = await open(page, "PLO5", {});
  // The first save is refused; everything after it reaches the stub.
  let refused = false;
  await page.route("**/api/handhistory", (route) => {
    if (route.request().method() !== "POST" || refused) return route.fallback();
    refused = true;
    return route.fulfill({ status: 500, body: "" });
  });
  await playTheHand(page);

  const failed = page.getByTestId("toast").filter({ hasText: "Could not save the hand" });
  await expect(failed).toContainText("The server returned an error (500).");
  // The toast goes away; that the hand is unsaved does not, so it is marked
  // beside its title, where it moves nothing.
  await expect(page.getByTestId("hand-not-saved")).toBeVisible();
  await expect(page).toHaveURL(/\/hand-history\/create$/);

  await page.getByRole("button", { name: "Save hand history" }).click();
  await expect(page.getByTestId("toast").filter({ hasText: "Hand saved" })).toBeVisible();
  await expect(failed).toHaveCount(0);
  await expect(page).toHaveURL(/\/hand-history$/);
  expect(api.savedHands).toHaveLength(1);
});

test("a hold'em hand is still offered the hold'em tree panel", async ({ page }) => {
  api = await open(page, "Holdem", {});
  await playTheHand(page);

  await expect(offer(page)).toBeVisible();
  await expect(offer(page)).toHaveAttribute("data-game", "nlhe");
  await expect(offer(page)).not.toContainText("Omaha");
  await page.getByRole("button", { name: "Yes, solve it" }).click();
  await expect(page.getByRole("dialog", { name: "Tree building parameters" })).toBeVisible();
  await expect(page.getByTestId("plo-form")).toHaveCount(0);
});

test.describe("when the running system cannot solve a PLO hand, none is offered", () => {
  const cases: [string, unknown][] = [
    [
      "an API from before recorded-hand solves",
      capsWithHand((caps) => {
        delete caps.handHistory;
      }),
    ],
    [
      "the game is closed to this account",
      capsWithHand((caps) => {
        const reason = "Pot-Limit Omaha solves are not open to every account yet.";
        const off = { enabled: false, restrictedBy: ["api"], reasons: [{ layer: "api", reason }], reason };
        const hand = (caps.handHistory as { games: { id: string; players: object[] }[] }).games.find(
          (g) => g.id === "plo"
        )!;
        Object.assign(hand, off);
        hand.players = hand.players.map((p) => ({ ...p, ...off }));
      }),
    ],
    [
      "no worker is reporting",
      // Even with the hand's answer left as it was: an unavailable solver
      // offers nothing.
      { ...capabilitiesFixture, available: false, unavailableReason: "No solver is running right now." },
    ],
  ];

  for (const [name, capabilities] of cases) {
    test(name, async ({ page }) => {
      api = await open(page, "PLO", { capabilities, upload: QUEUED });
      await playTheHand(page);

      await expect(page).toHaveURL(/\/hand-history$/);
      await expect(offer(page)).toBeHidden();
      expect(api.savedHands).toHaveLength(1);
      expect(api.gameTrees).toHaveLength(0);
    });
  }

  test("an API from before capabilities (a 404)", async ({ page }) => {
    api = await open(page, "PLO", {});
    await playTheHand(page);

    await expect(page).toHaveURL(/\/hand-history$/);
    await expect(offer(page)).toBeHidden();
    // The one request it made is the one an older API has no route for.
    expect(api.unhandled).toHaveLength(1);
    expect(api.unhandled[0]).toMatch(/\/api\/solver\/capabilities$/);
    api = undefined;
  });
});

test("a hand's PLO solve is linked from the hand list", async ({ page, isMobile }) => {
  await page.addInitScript(() => window.localStorage.setItem("ht_dev_signed_in", "true"));
  const text = "PLO $2/$5 - the button bets the flop";
  api = await stubSolverApi(page, {
    handHistories: [
      { id: HAND_ID, rawText: text },
      { id: HAND_ID + 1, rawText: "PLO $2/$5 - still being solved" },
    ],
    handSolves: [
      { handHistoryId: HAND_ID, jobId: JOB_ID, game: "plo", status: "Done" },
      { handHistoryId: HAND_ID + 1, jobId: "00000000-0000-4000-8000-000000000002", game: "plo", status: "Solving" },
    ],
  });
  await page.goto("/hand-history");

  const link = page.locator("li", { hasText: text }).getByRole("link", { name: "View solution" });
  await expect(link).toHaveAttribute("href", `/solutions/plo?solve=${JOB_ID}`);
  if (!isMobile) await expect(link).toHaveAttribute("target", "_blank");
  // A solve that has not finished has nothing to open yet.
  await expect(
    page.locator("li", { hasText: "still being solved" }).getByRole("link", { name: "View solution" })
  ).toHaveCount(0);
});
