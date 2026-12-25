import { test, expect, type Page } from "@playwright/test";
import { stubSolverApi, type ApiStub } from "./fixtures/api";
import { openSolutionLibrary } from "./fixtures/solutionBox";
import turnFixture from "./fixtures/postflop-turn-root.json" with { type: "json" };
import riverFixture from "./fixtures/postflop-river-root.json" with { type: "json" };
import { cardsOutAt, streetDealtAt } from "../src/lib/solver/postflopNode";
import { jobSolutionUrl, jobStageText } from "../src/lib/solver/standaloneSolve";

/**
 * A hold'em board solved from /solver may start on the turn or the river. It
 * is a Solution Library board like any other - the same manifest, the same
 * street bundles - whose root street is not the flop, so the viewer has to
 * count its streets from the board the tree started on: a turn board deals
 * ONE card, a river board none, and the first card of the line strip names
 * the street the tree starts on with every card that was already out.
 *
 * The two fixtures are real: a small turn and a small river solved by the
 * engine and published by the htsolver worker's own code
 * (watcher/tests/test_later_streets.py writes them, and holds a fresh solve
 * to their layout). The turn's manifest lists all 144 rivers as published;
 * the fixture carries the bundles of two.
 */

type Board = {
  stacks: string;
  node_name: string;
  board: string;
  index_entry: Record<string, unknown>;
  manifest: { board: string; streets: Record<string, { street: string; extracted: boolean }> };
  streets: Record<string, unknown>;
};

const turn = turnFixture as unknown as Board;
const river = riverFixture as unknown as Board;

const TURN_LABEL = "BTN vs BB, turn";
const RIVER_LABEL = "BTN vs BB, river";

/** The library index as the API hands it to the board's owner: the worker's
 *  entry, plus the name and the source the overlay attaches from the job. */
const indexOf = (b: Board, label: string) => ({
  schema: 3,
  entries: [{ ...b.index_entry, source: "standalone", label, solve_job_id: "job-1" }],
});

let api: ApiStub;

const open = async (page: Page, b: Board, label: string) => {
  await page.addInitScript(() => {
    window.localStorage.setItem("tourSeen", "1");
    window.localStorage.setItem("singleRangeView", "1");
    window.localStorage.setItem("ht_dev_signed_in", "true");
  });
  api = await stubSolverApi(page, {
    postflop: { index: indexOf(b, label), manifest: b.manifest, streets: b.streets, stacks: b.stacks },
  });
  await page.goto("/solutions/nlh");
  await openSolutionLibrary(page);
  await page.getByTestId("library-custom-solve").getByText(label).click();
  await expect(page.getByTestId("solve-label")).toHaveText(label);
};

test.afterEach(() => {
  if (api) expect(api.unhandled).toEqual([]);
});

/** The cards drawn on the strip's root card, in order. */
const rootCards = (page: Page, street: string) =>
  page.getByTitle(`Back to the ${street} decision`).locator('[role="img"]');

/** The first card of the strip is inside the window, whole: a board of five
 *  is the widest thing that card ever holds. */
const expectRootCardOnScreen = async (page: Page, street: string) => {
  const box = (await page.getByTitle(`Back to the ${street} decision`).boundingBox())!;
  const width = page.viewportSize()!.width;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
};

test.describe("a board that starts on the turn", () => {
  test.beforeEach(async ({ page }) => {
    await open(page, turn, TURN_LABEL);
  });

  test("the strip starts at the TURN with its four cards, and the turn is the first decision", async ({ page }) => {
    const root = page.getByTitle("Back to the turn decision");
    await expect(root).toBeVisible();
    await expect(root).toContainText("TURN");
    await expect(rootCards(page, "turn")).toHaveCount(4);
    await expect(page.getByTitle("Back to the flop decision")).toHaveCount(0);
    await expect(page.getByText("FLOP", { exact: true })).toHaveCount(0);
    await expectRootCardOnScreen(page, "turn");

    // The seat that acts first is to act, with a check and the tree's one bet.
    await expect(page.getByTitle("BB: Check", { exact: true })).toBeVisible();
    await expect(page.locator('[title^="BB: Bet"]')).toHaveCount(1);
  });

  test("a street that closes deals ONE card, the river, which is already published", async ({ page }) => {
    await page.getByTitle("BB: Check", { exact: true }).click();
    await page.getByTitle("BTN: Check", { exact: true }).click();

    // Not "Pick the turn card": four cards were out when the tree started.
    await expect(page.getByRole("heading", { name: "Pick the river card" })).toBeVisible();
    await page.getByRole("button", { name: "9s", exact: true }).click();

    const dealt = page.getByTitle("Jump to the 9s deal");
    await expect(dealt).toBeVisible();
    await expect(dealt).toContainText("RIVER");
    // The river is played from the bundle the worker published at solve time:
    // nothing is asked of the worker.
    await expect(page.getByTitle("BB: Check", { exact: true })).toBeVisible();
    expect(api.nodeRequests).toEqual([]);

    // Checked down, the hand is shown down; no second card is ever asked for.
    await page.getByTitle("BB: Check", { exact: true }).click();
    await page.getByTitle("BTN: Check", { exact: true }).click();
    await expect(page.getByText("Hand ends here - showdown.")).toBeVisible();
    await expect(page.getByRole("heading", { name: /Pick the .* card/ })).toHaveCount(0);
  });

  test("a bet and a call reach the river too", async ({ page }) => {
    await page.locator('[title^="BB: Bet"]').click();
    await page.getByTitle("BTN: Call", { exact: true }).click();
    await expect(page.getByRole("heading", { name: "Pick the river card" })).toBeVisible();
    await page.getByRole("button", { name: "Ah", exact: true }).click();

    await expect(page.getByTitle("Jump to the Ah deal")).toContainText("RIVER");
    await expect(page.getByTitle("Jump to BTN's Call")).toBeVisible();
    await expect(page.getByTitle("BB: Check", { exact: true })).toBeVisible();
    expect(api.nodeRequests).toEqual([]);
  });

  test("a fold on the turn ends the hand there", async ({ page }) => {
    await page.locator('[title^="BB: Bet"]').click();
    await page.getByTitle("BTN: Fold", { exact: true }).click();
    await expect(page.getByText("Hand ends here - fold.")).toBeVisible();
  });
});

test.describe("a turn too big to publish whole", () => {
  test("the river that is dealt is asked of the worker, by the board the tree started on", async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem("tourSeen", "1");
      window.localStorage.setItem("singleRangeView", "1");
      window.localStorage.setItem("ht_dev_signed_in", "true");
    });
    // What the worker publishes for a turn over its line: the turn street
    // alone. The manifest lists no river until one is asked for.
    const postflop = {
      index: indexOf(turn, TURN_LABEL),
      manifest: { ...turn.manifest, streets: { "r.0": turn.manifest.streets["r.0"] } } as Board["manifest"],
      streets: { "r.0": turn.streets["r.0"] } as Record<string, unknown>,
      stacks: turn.stacks,
    };
    api = await stubSolverApi(page, { postflop });
    await page.goto("/solutions/nlh");
    await openSolutionLibrary(page);
    await page.getByTestId("library-custom-solve").getByText(TURN_LABEL).click();
    await expect(page.getByTitle("Back to the turn decision")).toBeVisible();

    await page.getByTitle("BB: Check", { exact: true }).click();
    await page.getByTitle("BTN: Check", { exact: true }).click();
    await expect(page.getByRole("heading", { name: "Pick the river card" })).toBeVisible();
    await page.getByRole("button", { name: "9s", exact: true }).click();

    // One request, for that street, keyed on the four cards the board is
    // published under: it is what the API routes on and the worker finds the
    // artifact by.
    await expect.poll(() => api.nodeRequests.length).toBe(1);
    expect(api.nodeRequests[0]).toEqual({
      stacks: turn.stacks,
      node: turn.node_name,
      board: "Ks7d2c5h",
      nodeId: "r:0:c:c:9s",
    });
    await expect(page.getByText(/Dealing the 9s/)).toBeVisible();

    // The worker publishes the street; the viewer's next look at the manifest
    // finds it and plays the river.
    postflop.manifest = turn.manifest;
    postflop.streets = turn.streets;
    await expect(page.getByTitle("Jump to the 9s deal")).toContainText("RIVER", { timeout: 15_000 });
    await expect(page.getByTitle("BB: Check", { exact: true })).toBeVisible();
    expect(api.nodeRequests).toHaveLength(1);
  });
});

test.describe("a board that starts on the river", () => {
  test.beforeEach(async ({ page }) => {
    await open(page, river, RIVER_LABEL);
  });

  test("the strip starts at the RIVER with its five cards", async ({ page }) => {
    const root = page.getByTitle("Back to the river decision");
    await expect(root).toBeVisible();
    await expect(root).toContainText("RIVER");
    await expect(rootCards(page, "river")).toHaveCount(5);
    await expect(page.getByText("FLOP", { exact: true })).toHaveCount(0);
    await expect(page.getByText("TURN", { exact: true })).toHaveCount(0);
    await expectRootCardOnScreen(page, "river");
    await expect(page.getByTitle("BB: Check", { exact: true })).toBeVisible();
  });

  test("every line ends the hand: nothing is dealt and nothing is asked of the worker", async ({ page }) => {
    await page.getByTitle("BB: Check", { exact: true }).click();
    await page.getByTitle("BTN: Check", { exact: true }).click();
    await expect(page.getByText("Hand ends here - showdown.")).toBeVisible();
    await expect(page.getByRole("heading", { name: /Pick the .* card/ })).toHaveCount(0);

    // Back at the root, a bet that is called is a showdown as well, and a
    // fold is a fold.
    await page.getByTitle("Back to the river decision").click();
    await page.locator('[title^="BB: Bet"]').click();
    await page.getByTitle("BTN: Call", { exact: true }).click();
    await expect(page.getByText("Hand ends here - showdown.")).toBeVisible();

    await page.getByTitle("Back to the river decision").click();
    await page.locator('[title^="BB: Bet"]').click();
    await page.getByTitle("BTN: Fold", { exact: true }).click();
    await expect(page.getByText("Hand ends here - fold.")).toBeVisible();
    expect(api.nodeRequests).toEqual([]);
  });
});

test.describe("the link a finished job on /solver opens", () => {
  for (const [name, b, label, street] of [
    ["turn", turn, TURN_LABEL, "turn"],
    ["river", river, RIVER_LABEL, "river"],
  ] as const) {
    test(`opens the ${name} board`, async ({ page }) => {
      await page.addInitScript(() => {
        window.localStorage.setItem("tourSeen", "1");
        window.localStorage.setItem("singleRangeView", "1");
        window.localStorage.setItem("ht_dev_signed_in", "true");
      });
      api = await stubSolverApi(page, {
        postflop: { index: indexOf(b, label), manifest: b.manifest, streets: b.streets, stacks: b.stacks },
      });
      // What /solver's "Open" is for a finished job: the job row's own
      // coordinates, whose board is the whole board the tree started on.
      const url = jobSolutionUrl({
        game: "nlhe",
        seats: 2,
        id: "job-1",
        resultStacks: b.stacks,
        resultNodeName: b.node_name,
        board: b.board,
      } as Parameters<typeof jobSolutionUrl>[0]);
      expect(url).toContain("/solutions/nlh?open=");
      await page.goto(url!);
      await expect(page.getByTestId("solve-label")).toHaveText(label);
      await expect(page.getByTitle(`Back to the ${street} decision`)).toBeVisible();
      await expect(rootCards(page, street)).toHaveCount(b.board.length / 2);
    });
  }
});

test.describe("the rules behind it", () => {
  test("a street is counted from the board the tree started on", () => {
    // A flop board: the first deal is the turn, the second the river.
    expect(streetDealtAt("Ks7d2c", "r:0:c:c")).toBe("turn");
    expect(streetDealtAt("Ks7d2c", "r:0:c:c:5h:c:c")).toBe("river");
    // A turn board deals once, and that card is the river.
    expect(streetDealtAt("Ks7d2c5h", "r:0:c:c")).toBe("river");
    expect(cardsOutAt("Ks7d2c5h", "r:0:c:c:9s:c")).toBe(5);
    expect(cardsOutAt("Ks7d2c5h9s", "r:0:c")).toBe(5);
    expect(cardsOutAt("Ks7d2c", "r:0:b363:c")).toBe(3);
  });

  test("a job's row says what the worker is preparing for its street", () => {
    const row = (board: string | null) =>
      jobStageText({ status: "Extracting", queuePosition: null, game: "nlhe", seats: 2, board });
    expect(row("Ks7d2c")).toBe("Preparing turns");
    expect(row("Ks7d2c5h")).toBe("Preparing rivers");
    expect(row("Ks7d2c5h9s")).toBe("Preparing the river");
    // A row from before boards were kept is a flop, as every board once was.
    expect(row(null)).toBe("Preparing turns");
  });
});
