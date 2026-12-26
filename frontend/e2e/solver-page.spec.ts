import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stubSolverApi, type ApiStub, type PostflopFixture, type SolverFixture } from "./fixtures/api";
import capabilities from "./fixtures/solver-capabilities.json" with { type: "json" };
import turnBoard from "./fixtures/postflop-turn-root.json" with { type: "json" };
import riverBoard from "./fixtures/postflop-river-root.json" with { type: "json" };
import { engineRange } from "../src/lib/solver/engineTree";
import { defaultRangeFor } from "../src/lib/solver/standaloneSolve";

/**
 * /solver, against a stubbed API.
 *
 * The capabilities response the page is driven by here is the API's real one:
 * fixtures/solver-capabilities.json is produced by the backend's own test
 * (SolverCapabilitiesTests) from the worker's real report. So "the controls
 * come from the response" is tested against a response the API actually sends,
 * and the cases that go beyond today (an unknown game, an unavailable solver,
 * an API that predates the page) are that response, edited.
 */

const LIMITS = {
  unlimited: false,
  maxOpenJobs: 1,
  dailyCap: 10,
  openJobs: 0,
  usedToday: 2,
  nextSlotUtc: null,
  refusal: null,
  refusalCode: null,
};

const NODE = "101500_sa=0123456789abcdef_line=Root_pos=BTN_icm=0";
const job = (status: string, extra: Record<string, unknown> = {}) => ({
  id: "11111111-2222-3333-4444-555555555555",
  status,
  kind: "standalone",
  label: "BTN vs BB, single-raised pot",
  board: "Ks7d2c",
  folder: "97BB_97BTN",
  lineKey: "Root",
  actingPos: "BTN",
  isIcm: false,
  solver: "htsolver",
  queuePosition: status === "Queued" ? 1 : null,
  activeAhead: null,
  typicalSeconds: 240,
  error: null,
  attemptCount: 1,
  resultStacks: "97BB_97BTN",
  resultNodeName: NODE,
  createdAtUtc: new Date(Date.now() - 95_000).toISOString(),
  claimedAtUtc: status === "Queued" ? null : new Date(Date.now() - 65_000).toISOString(),
  completedAtUtc: status === "Done" ? new Date().toISOString() : null,
  lastHeartbeatUtc: null,
  progress: null,
  ...extra,
});

const PLO_JOB_ID = "3f2c1d7e-8a4b-4c6d-9e0f-1a2b3c4d5e6f";
const PLO_NODE = "102000_sa=fedcba9876543210_line=Root_pos=BTN_icm=0";
const ploJob = (status: string, extra: Record<string, unknown> = {}) =>
  job(status, {
    id: PLO_JOB_ID,
    game: "plo",
    label: "BTN vs BB, river",
    board: "AhKd7c4s2d",
    folder: "80BB_80BTN",
    resultStacks: "80BB_80BTN",
    resultNodeName: PLO_NODE,
    typicalSeconds: null,
    ...extra,
  });

const PLO_UPLOAD_OK = {
  body: {
    ok: true,
    path: `gametrees/2026/12/04/dev-user/folder=80BB_80BTN/${PLO_NODE}.json`,
    jobId: PLO_JOB_ID,
    deduped: false,
    solver: "htsolver",
    typicalSeconds: null,
    kind: "standalone",
    game: "plo",
    label: "BTN vs BB, river",
    resultStacks: "80BB_80BTN",
    resultNodeName: PLO_NODE,
    board: "AhKd7c4s2d",
  },
};

const PLO_TURN_JOB_ID = "7a1e5c90-2b3d-4f6a-8c7e-9d0b1a2c3e4f";
const ploTurnJob = (status: string, extra: Record<string, unknown> = {}) =>
  ploJob(status, { id: PLO_TURN_JOB_ID, label: "BTN vs BB, turn", board: "AhKd7c4s", ...extra });
const PLO_TURN_UPLOAD_OK = {
  body: { ...PLO_UPLOAD_OK.body, jobId: PLO_TURN_JOB_ID, label: "BTN vs BB, turn", board: "AhKd7c4s" },
};

const PLO_FLOP_JOB_ID = "5b0c2e1a-7d3f-4a9b-8c6e-0f1d2a3b4c5d";
const ploFlopJob = (status: string, extra: Record<string, unknown> = {}) =>
  ploJob(status, { id: PLO_FLOP_JOB_ID, label: "BTN vs BB, flop", board: "Kh9h4c", ...extra });
const PLO_FLOP_UPLOAD_OK = {
  body: { ...PLO_UPLOAD_OK.body, jobId: PLO_FLOP_JOB_ID, label: "BTN vs BB, flop", board: "Kh9h4c" },
};

/** The response while one layer has not caught up with the PLO turn: a worker
 *  that has not been updated still says river only (SolverCapabilitiesTests
 *  builds exactly this from such a worker's report). */
const TURN_BEHIND = "The worker publishes a river only.";
const ploTurnBehind = () => {
  const behind = structuredClone(capabilities) as { games: { id: string; startingStreets: Record<string, unknown>[] }[] };
  const turn = behind.games.find((g) => g.id === "plo")!.startingStreets.find((s) => s.id === "turn")!;
  Object.assign(turn, {
    enabled: false,
    restrictedBy: ["worker"],
    reasons: [{ layer: "worker", reason: TURN_BEHIND }],
    reason: TURN_BEHIND,
  });
  return behind;
};

/** The board's empty slots: the flop's, and past it the turn's and the
 *  river's, which are a choice of street rather than a gap. */
const emptySlots = (page: Page) => page.getByTestId("plo-board").locator("button[data-slot]");

/** What the API answers a non-admin while Solve:Plo:Enabled is off (PloSolves.OffReason). */
const PLO_OFF = "Pot-Limit Omaha solves are not open to every account yet.";
const ploClosed = () => {
  const closed = structuredClone(capabilities) as { games: Record<string, unknown>[] } & Record<string, unknown>;
  Object.assign(closed.games.find((g) => g.id === "plo")!, {
    enabled: false,
    restrictedBy: ["api"],
    reasons: [{ layer: "api", reason: PLO_OFF }],
    reason: PLO_OFF,
  });
  return closed;
};

const UPLOAD_OK = {
  body: {
    ok: true,
    path: `gametrees/2026/11/30/dev-user/folder=97BB_97BTN/${NODE}.json`,
    jobId: "11111111-2222-3333-4444-555555555555",
    deduped: false,
    solver: "htsolver",
    typicalSeconds: 240,
    kind: "standalone",
    label: "BTN vs BB, single-raised pot",
    resultStacks: "97BB_97BTN",
    resultNodeName: NODE,
    board: "Ks7d2c",
  },
};

async function open(page: Page, solver?: SolverFixture, signedIn = true): Promise<ApiStub> {
  await page.addInitScript((isSignedIn) => {
    // An init script also runs in the blank document a page starts on, where
    // storage is denied. Two specs here assert that the page raised no error,
    // so that throw must not be theirs to find.
    try {
      window.localStorage.setItem("tourSeen", "1");
      // playwright.config compiles the dev auth bypass in; this flips its store.
      window.localStorage.setItem("ht_dev_signed_in", isSignedIn ? "true" : "false");
    } catch {
      /* not the app's document yet */
    }
  }, signedIn);
  const api = await stubSolverApi(page, { solver });
  await page.goto("/solver");
  return api;
}

const group = (page: Page, id: string) => page.getByTestId(`solver-${id}`);
const option = (page: Page, groupId: string, id: string) =>
  group(page, groupId).locator(`[data-option="${id}"]`);

/** Tap an option that is off. It is aria-disabled, not disabled - still a
 *  focusable, tappable button, because tapping it is how a phone user reads
 *  why it is off - and Playwright will not click one unless told to. */
const tapDisabled = (page: Page, groupId: string, id: string) =>
  option(page, groupId, id).click({ force: true });

/** The street a heads-up PLO tree starts on, as the board says it. */
const boardStreet = (page: Page) => page.getByTestId("plo-board-street");
/** The one line that says who acts when; there is no seat to pick. */
const seatOrder = (page: Page) => page.getByTestId("solver-seat-order");

/** Give the default draft the one thing it lacks: a flop. */
const pickFlop = (page: Page, cards = "Ks 7d 2c") => page.getByLabel("Board").fill(cards);
/** What stands between a draft with no board and a solve, in every form of
 *  the page: both games, heads-up or more. */
const PICK_BOARD = "Pick the board: three cards start on the flop, four on the turn, five on the river.";
/** The two games' forms draw one board (components/BoardField.tsx), each
 *  under its own test ids. */
const BOARDS = [
  { game: "nlhe", id: "tree-board" },
  { game: "plo", id: "plo-board" },
] as const;
/** The response while the worker has not caught up with a hold'em turn or
 *  river: one that has not been updated still lists the flop alone, in its
 *  own words, and names no target for the other two (SolverCapabilitiesTests
 *  builds exactly this from such a worker's report). The API takes the tree,
 *  so the worker is the one layer named. */
const HOLDEM_FLOP_ONLY =
  "The worker publishes a flop with its turns and serves rivers on demand, so a tree has to start on the flop.";
const holdemWorkerBehind = () => {
  const behind = structuredClone(capabilities) as {
    games: { id: string; startingStreets: Record<string, unknown>[] }[];
    solve: { perGame: Record<string, { perStreet: Record<string, unknown> }> };
  };
  for (const street of behind.games.find((g) => g.id === "nlhe")!.startingStreets) {
    if (street.id === "flop") continue;
    Object.assign(street, {
      enabled: false,
      restrictedBy: ["worker"],
      reasons: [{ layer: "worker", reason: HOLDEM_FLOP_ONLY }],
      reason: HOLDEM_FLOP_ONLY,
    });
  }
  behind.solve.perGame.nlhe.perStreet = {};
  return behind;
};

/** A hold'em tree that starts after the flop, end to end in the mocked lane:
 *  the upload the page posts for it (the fixture the API's and the worker's
 *  suites read) and the board the worker publishes for such a tree (a real
 *  small solve, watcher/tests/test_later_streets.py), which is what the
 *  job's "Open" lands on. */
const here = path.dirname(fileURLToPath(import.meta.url));
type PublishedBoard = {
  stacks: string;
  node_name: string;
  board: string;
  index_entry: Record<string, unknown>;
  manifest: unknown;
  streets: Record<string, unknown>;
};
const LATER_STREETS = [
  {
    street: "turn",
    cards: "Ks 7d 2c 5h",
    label: "BTN vs BB, turn",
    upload: "solver-nlhe-turn-upload.json",
    published: turnBoard as unknown as PublishedBoard,
    target: "0.05% of the pot",
    preparing: "Preparing rivers",
    unusedSizes: 2,
  },
  {
    street: "river",
    cards: "Ks 7d 2c 5h 9s",
    label: "BTN vs BB, river",
    upload: "solver-nlhe-river-upload.json",
    published: riverBoard as unknown as PublishedBoard,
    target: "0.02% of the pot",
    preparing: "Preparing the river",
    unusedSizes: 4,
  },
] as const;
const publishedFixture = (b: PublishedBoard, label: string, jobId: string): PostflopFixture => ({
  // The library index as the API hands it to the board's owner: the worker's
  // entry with the name and the source the overlay attaches from the job row.
  index: { schema: 3, entries: [{ ...b.index_entry, source: "standalone", label, solve_job_id: jobId }] },
  manifest: b.manifest,
  streets: b.streets,
  stacks: b.stacks,
});

test.describe("controls come from the API's capabilities", () => {
  test("NLHE heads-up from the flop is on; what is ruled out is drawn, off, with its reason", async ({ page }) => {
    await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } });

    await expect(page.getByTestId("solver-status")).toHaveAttribute("data-available", "true");
    await expect(page.getByTestId("solver-status")).toContainText("Solver online");
    await expect(page.getByTestId("solver-status")).toContainText("htsolver 0.1.0");

    // Selected, because it is the one thing every layer supports.
    await expect(option(page, "games", "nlhe")).toHaveAttribute("aria-pressed", "true");
    await expect(option(page, "players", "2")).toHaveAttribute("aria-pressed", "true");
    // Each game is drawn as its hole cards: two for hold'em, four for Omaha.
    await expect(option(page, "games", "nlhe").locator("[data-game-icon]")).toHaveAttribute("data-cards", "2");
    await expect(option(page, "games", "plo").locator("[data-game-icon]")).toHaveAttribute("data-cards", "4");
    // The street is not a control (the board says it), and neither is a seat:
    // the players are numbered in the order they act.
    await expect(group(page, "streets")).toHaveCount(0);
    await expect(page.getByTestId("solver-pane-spot").locator("select")).toHaveCount(0);
    await expect(seatOrder(page)).toHaveText("Acting order: Player 1, Player 0 (the button).");
    await expect(page.getByText("Player 1 · out of position")).toBeVisible();
    await expect(page.getByText("Player 0 · in position")).toBeVisible();
    await expect(page.getByTitle("Player 1 starting range - click to edit")).toBeVisible();
    await expect(page.getByTitle("Player 0 starting range - click to edit")).toBeVisible();

    // PLO is offered too - every layer carries a heads-up river - but the
    // page opens on hold'em, and on hold'em's form.
    const plo = option(page, "games", "plo");
    await expect(plo).toHaveText("Pot-Limit Omaha");
    await expect(plo).toHaveAttribute("data-enabled", "true");
    await expect(plo).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId("plo-form")).toHaveCount(0);

    // Three seats are offered too (e2e/solver-multiway.spec.ts builds one);
    // the page opens heads-up. Four: the worker has not been measured at it.
    await expect(option(page, "players", "3")).toHaveAttribute("data-enabled", "true");
    await expect(option(page, "players", "3")).toHaveAttribute("aria-pressed", "false");
    await tapDisabled(page, "players", "4");
    await expect(page.getByTestId("solver-players-reason")).toContainText(
      "the seat count this worker has been measured at"
    );
    await expect(option(page, "players", "2")).toHaveAttribute("aria-pressed", "true");
    await expect(group(page, "players").locator("[data-option]")).toHaveCount(8);
  });

  test("a game closed to this account is drawn off, with the API's reason", async ({ page }) => {
    await open(page, { capabilities: ploClosed(), standalone: { jobs: [], limits: LIMITS } });

    const plo = option(page, "games", "plo");
    await expect(plo).toHaveAttribute("data-enabled", "false");
    await tapDisabled(page, "games", "plo");
    await expect(page.getByTestId("solver-games-reason")).toHaveText(`Pot-Limit Omaha: ${PLO_OFF}`);
    // It explains; it does not select, and hold'em is untouched.
    await expect(option(page, "games", "nlhe")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("plo-form")).toHaveCount(0);
    await pickFlop(page);
    await expect(page.getByTestId("solver-submit")).toBeEnabled();
  });

  test("an unknown future value is a disabled labelled option, never a crash", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));

    const future = structuredClone(capabilities) as { games: unknown[] } & Record<string, unknown>;
    future.aFieldFromNextYear = { nested: [1, 2, 3] };
    future.games.push(
      // A game nobody has told this build about, blocked by a layer it has never heard of.
      {
        id: "shortdeck",
        label: "Short Deck",
        enabled: false,
        restrictedBy: ["worker", "licensing"],
        reasons: [{ layer: "licensing", reason: "Not licensed here yet." }],
        reason: "Not licensed here yet.",
        players: [],
        startingStreets: [],
        somethingElse: true,
      },
      // The whole system supports it, but this build of the page cannot draw it.
      { id: "plo5", label: "5-Card PLO", enabled: true, restrictedBy: [], reasons: [], reason: null, players: [], startingStreets: [] },
      // And plain junk.
      null,
      { label: "no id" },
      "nlhe"
    );
    await open(page, { capabilities: future, standalone: { jobs: [], limits: LIMITS } });

    await expect(group(page, "games").locator("[data-option]")).toHaveCount(4);
    const shortdeck = option(page, "games", "shortdeck");
    await expect(shortdeck).toHaveText("Short Deck");
    await expect(shortdeck).toHaveAttribute("data-enabled", "false");
    await tapDisabled(page, "games", "shortdeck");
    await expect(page.getByTestId("solver-games-reason")).toHaveText(
      "Short Deck: Not licensed here yet. Still to change: the solver worker and licensing."
    );

    const plo5 = option(page, "games", "plo5");
    await expect(plo5).toHaveAttribute("data-enabled", "false");
    await tapDisabled(page, "games", "plo5");
    await expect(page.getByTestId("solver-games-reason")).toHaveText(
      "5-Card PLO: This version of the page cannot build it yet."
    );

    // The page is whole and NLHE is still solvable.
    await expect(option(page, "games", "nlhe")).toHaveAttribute("aria-pressed", "true");
    await pickFlop(page);
    await expect(page.getByTestId("solver-submit")).toBeEnabled();
    expect(errors).toEqual([]);
  });
});

test.describe("the board", () => {
  test("a board that cannot be read says so on the label's line, and moves nothing", async ({ page }) => {
    await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } });
    await expect(page.getByLabel("Board")).toBeVisible();

    const boxes = async () => {
      const out: Record<string, string> = {};
      for (const [name, locator] of [
        ["input", page.getByLabel("Board")],
        ["tree", page.getByTestId("solver-pane-tree")],
        ["solve", page.getByTestId("solver-pane-solve")],
      ] as const) {
        // In the document, not the viewport: filling the input scrolls a
        // phone's page to it, which moves every box and shifts none.
        out[name] = await locator.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return [r.x + window.scrollX, r.y + window.scrollY, r.width, r.height]
            .map(Math.round)
            .join(",");
        });
      }
      return out;
    };
    const before = await boxes();

    await page.getByLabel("Board").fill("Zz");
    const wrong = page.getByTestId("solver-pane-tree").getByRole("alert").filter({ hasText: "Unknown rank" });
    await expect(wrong).toBeVisible();
    expect(await boxes()).toEqual(before);

    // Corrected: the line is empty again, and still nothing has moved.
    await page.getByLabel("Board").fill("");
    await expect(wrong).toHaveCount(0);
    expect(await boxes()).toEqual(before);
  });

  test("hold'em: the board takes a turn and a river card, and the tree starts where the cards stop", async ({
    page,
  }) => {
    await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } });
    const board = page.getByTestId("tree-board");
    const street = page.getByTestId("tree-board-street");
    const unused = page.getByTestId("solver-pane-tree").getByText("unused", { exact: true });

    // A river's five slots, as the PLO form has: the two past the flop are a
    // choice of street, and each says which.
    await expect(board.locator("button[data-slot]")).toHaveCount(5);
    await expect(board.locator('[data-slot="turn"]')).toHaveCount(1);
    await expect(board.locator('[data-slot="river"]')).toHaveCount(1);
    await expect(page.getByTestId("tree-board-hint")).toHaveText(
      "Three cards start on the flop, four on the turn, five on the river."
    );
    await expect(street).toHaveCount(0);
    await expect(page.getByTestId("solver-blocker")).toHaveText(PICK_BOARD);

    // Three cards are the flop the solver starts hold'em on.
    await pickFlop(page);
    await expect(street).toHaveAttribute("data-street", "flop");
    await expect(unused).toHaveCount(0);
    await expect(page.getByTestId("solver-submit")).toBeEnabled();

    // A fourth is a turn tree: the flop's sizes are out of it, the solver
    // starts there too, and it is solved to the turn's own accuracy.
    const blocker = page.getByTestId("solver-blocker");
    const pane = page.getByTestId("solver-pane-solve");
    await expect(pane).toContainText("A solve stops at 0.2% of the pot");
    await pickFlop(page, "Ks 7d 2c 9h");
    await expect(street).toHaveAttribute("data-street", "turn");
    await expect(board.getByTitle(/^Remove /)).toHaveCount(4);
    await expect(unused).toHaveCount(2);
    await expect(blocker).toHaveCount(0);
    await expect(page.getByTestId("solver-submit")).toBeEnabled();
    await expect(pane).toContainText("A solve stops at 0.05% of the pot");

    // A fifth is a river, the same way.
    await pickFlop(page, "Ks 7d 2c 9h 4s");
    await expect(street).toHaveAttribute("data-street", "river");
    await expect(unused).toHaveCount(4);
    await expect(blocker).toHaveCount(0);
    await expect(page.getByTestId("solver-submit")).toBeEnabled();
    await expect(pane).toContainText("A solve stops at 0.02% of the pot");

    // More than a board, or the same card twice, is said before any street is.
    await pickFlop(page, "Ks 7d 2c 9h 4s 3d");
    await expect(blocker).toHaveText("A board is five cards at most.");
    await pickFlop(page, "Ks 7d 2c Ks");
    await expect(blocker).toHaveText("The board has the same card twice.");

    // Cards taken off take the street back with them, and the flop solves.
    await pickFlop(page, "Ks 7d 2c 9h 4s");
    await board.getByTitle("Remove 4s").click();
    await board.getByTitle("Remove 9h").click();
    await expect(page.getByLabel("Board")).toHaveValue("Ks 7d 2c");
    await expect(street).toHaveAttribute("data-street", "flop");
    await expect(page.getByTestId("solver-submit")).toBeEnabled();
  });

  test("hold'em against a worker from before the turn: the board still takes the card, and Solve names the worker", async ({
    page,
  }) => {
    // The page deploys on merge and the worker when it is updated, so this
    // pairing is real. The board is never held back to what can be solved:
    // four cards are a turn tree, and what stands in the way is said in the
    // words of the one layer that has to change.
    await open(page, { capabilities: holdemWorkerBehind(), standalone: { jobs: [], limits: LIMITS } });
    const street = page.getByTestId("tree-board-street");
    const blocker = page.getByTestId("solver-blocker");

    await pickFlop(page, "Ks 7d 2c 9h");
    await expect(street).toHaveAttribute("data-street", "turn");
    await expect(page.getByTestId("solver-submit")).toBeDisabled();
    await expect(blocker).toHaveText(`The solver cannot start on the turn yet. ${HOLDEM_FLOP_ONLY}`);
    // A target that worker never named is not printed for it.
    await expect(page.getByTestId("solver-pane-solve")).not.toContainText("0.05% of the pot");

    await pickFlop(page, "Ks 7d 2c 9h 4s");
    await expect(street).toHaveAttribute("data-street", "river");
    await expect(blocker).toHaveText(`The solver cannot start on the river yet. ${HOLDEM_FLOP_ONLY}`);

    // The flop is what that worker solves.
    await pickFlop(page);
    await expect(blocker).toHaveCount(0);
    await expect(page.getByTestId("solver-submit")).toBeEnabled();
  });

  for (const later of LATER_STREETS) {
    test(`hold'em: a ${later.street} tree is queued as the other layers read it, and its job opens the board`, async ({
      page,
    }) => {
      const { published } = later;
      const jobId = "22222222-3333-4444-5555-666666666666";
      const laterJob = (status: string, extra: Record<string, unknown> = {}) =>
        job(status, {
          id: jobId,
          label: later.label,
          board: published.board,
          resultStacks: published.stacks,
          resultNodeName: published.node_name,
          typicalSeconds: null,
          ...extra,
        });
      let jobs: unknown[] = [];
      await page.addInitScript(() => {
        try {
          window.localStorage.setItem("tourSeen", "1");
          window.localStorage.setItem("singleRangeView", "1");
          window.localStorage.setItem("ht_dev_signed_in", "true");
        } catch {
          /* not the app's document yet */
        }
      });
      const api = await stubSolverApi(page, {
        solver: {
          capabilities,
          standalone: () => ({ jobs, limits: LIMITS }),
          upload: {
            body: {
              ...UPLOAD_OK.body,
              jobId,
              typicalSeconds: null,
              label: later.label,
              resultStacks: published.stacks,
              resultNodeName: published.node_name,
              board: published.board,
            },
          },
        },
        postflop: publishedFixture(published, later.label, jobId),
      });
      await page.goto("/solver");

      await page.getByTestId("solver-name").fill(later.label);
      await pickFlop(page, later.cards);
      await expect(page.getByTestId("tree-board-street")).toHaveAttribute("data-street", later.street);
      await expect(page.getByTestId("solver-pane-tree").getByText("unused", { exact: true })).toHaveCount(
        later.unusedSizes
      );
      await expect(page.getByTestId("solver-blocker")).toHaveCount(0);
      await expect(page.getByTestId("solver-pane-solve")).toContainText(`A solve stops at ${later.target}`);

      jobs = [laterJob("Extracting")];
      await page.getByTestId("solver-submit").click();
      await expect(page.getByTestId("toast")).toContainText("Solve queued");

      // What was posted is, byte for byte, the fixture the API's suite posts
      // and the worker's suite runs through the real engine: the whole board
      // in both descriptions of the spot, and sizing for its streets alone.
      expect(api.gameTrees).toHaveLength(1);
      expect(JSON.stringify(api.gameTrees[0], null, 1) + "\n").toBe(
        fs.readFileSync(path.join(here, "fixtures", later.upload), "utf8").replace(/\r\n/g, "\n")
      );

      // The row says what the worker is doing for this street, and promises
      // no time: nothing of its length has been measured yet.
      const row = page.getByTestId("solver-job");
      await expect(row).toHaveCount(1);
      await expect(row).toContainText(later.label);
      await expect(row).toContainText(later.preparing);
      await expect(row).not.toContainText("recent solves took");
      await expect(page.getByTestId("solver-job-open")).toHaveCount(0);

      // Done: the row links to the board by the row's own coordinates, whose
      // board is every card the tree started with.
      jobs = [laterJob("Done")];
      const link = page.getByTestId("solver-job-open");
      await expect(link).toHaveAttribute(
        "href",
        `/solutions/nlh?open=${encodeURIComponent(`${published.stacks}|${published.node_name}|${published.board}`)}`
      );
      await link.click();

      // And the viewer opens it on the street it starts on, under its name.
      await expect(page).toHaveURL(/\/solutions\/nlh/);
      await expect(page.getByTestId("solve-label")).toHaveText(later.label);
      const root = page.getByTitle(`Back to the ${later.street} decision`);
      await expect(root).toContainText(later.street.toUpperCase());
      await expect(root.locator('[role="img"]')).toHaveCount(published.board.length / 2);
      await expect(page.getByTitle("BB: Check", { exact: true })).toBeVisible();
      expect(api.unhandled).toEqual([]);
    });
  }

  for (const { game, id } of BOARDS) {
    test(`${game}: the card picker stays when the board is full, and a sixth card cannot be picked`, async ({
      page,
    }) => {
      await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } });
      if (game !== "nlhe") await option(page, "games", game).click();
      const picker = page.getByTestId(`${id}-picker`);
      const card = (code: string) => picker.getByRole("button", { name: code, exact: true });
      const value = page.getByLabel("Board");

      // Showing from the start, with room for five.
      await expect(picker).toBeVisible();
      await expect(page.getByTestId(id).locator("button[data-slot]")).toHaveCount(5);
      for (const code of ["Ks", "7d", "2c", "9h"]) await card(code).click();
      await expect(value).toHaveValue("Ks 7d 2c 9h");
      await expect(picker).toHaveAttribute("data-full", "false");
      await expect(card("As")).not.toHaveAttribute("aria-disabled", "true");

      // The fifth card fills the board and the picker is still there...
      await card("4s").click();
      await expect(value).toHaveValue("Ks 7d 2c 9h 4s");
      await expect(page.getByTestId(`${id}-street`)).toHaveAttribute("data-street", "river");
      await expect(picker).toBeVisible();
      await expect(picker).toHaveAttribute("data-full", "true");
      await expect(page.getByRole("button", { name: "Hide picker" })).toBeVisible();

      // ...with nothing more to pick: a card that is not on the board is off,
      // and pressing it anyway changes nothing. (Forced, as a tap would be:
      // Playwright will not click an aria-disabled button otherwise.)
      await expect(card("As")).toHaveAttribute("aria-disabled", "true");
      await card("As").click({ force: true });
      await expect(value).toHaveValue("Ks 7d 2c 9h 4s");

      // A card that is on the board comes off where it was picked, which
      // makes room for another.
      await expect(card("4s")).toHaveAttribute("aria-pressed", "true");
      await card("4s").click();
      await expect(value).toHaveValue("Ks 7d 2c 9h");
      await expect(picker).toHaveAttribute("data-full", "false");
      await card("As").click();
      await expect(value).toHaveValue("Ks 7d 2c 9h As");
      await expect(picker).toBeVisible();

      // A full board opened again still has its picker: only the toggle hides it.
      await page.reload();
      await expect(value).toHaveValue("Ks 7d 2c 9h As");
      await expect(picker).toBeVisible();
      await expect(picker).toHaveAttribute("data-full", "true");
      await page.getByRole("button", { name: "Hide picker" }).click();
      await expect(picker).toHaveCount(0);
      await page.getByRole("button", { name: "Select", exact: true }).click();
      await expect(picker).toBeVisible();
    });
  }
});

test.describe("when the solver cannot take a job", () => {
  test("an unavailable solver blocks submission and says why", async ({ page }) => {
    const down = {
      ...capabilities,
      available: false,
      unavailableReason: "The solver worker was last heard from 12 minutes ago.",
      workers: 0,
      engine: null,
      solve: null,
    };
    await open(page, { capabilities: down, standalone: { jobs: [], limits: LIMITS }, upload: UPLOAD_OK });

    await expect(page.getByTestId("solver-status")).toHaveAttribute("data-available", "false");
    await expect(page.getByTestId("solver-status")).toContainText("Solver unavailable");
    await expect(page.getByTestId("solver-status")).toContainText("last heard from 12 minutes ago");

    // A complete tree still cannot be sent.
    await pickFlop(page);
    await expect(page.getByTestId("solver-submit")).toBeDisabled();
    await expect(page.getByTestId("solver-blocker")).toHaveText(
      "The solver worker was last heard from 12 minutes ago."
    );
  });

  test("an API from before this page (every route 404s) reads as unavailable, not as an error", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    // No solver fixture at all: capabilities and the job list both 404.
    const api = await open(page);

    await expect(page.getByTestId("solver-status")).toHaveAttribute("data-available", "false");
    await expect(page.getByTestId("solver-status")).toContainText("not switched on for this site yet");
    await pickFlop(page);
    await expect(page.getByTestId("solver-submit")).toBeDisabled();
    await expect(page.getByTestId("solver-no-jobs")).toBeVisible();
    // (The stubbed suite has no API base URL, so paths carry a prefix.)
    expect(api.unhandled.some((p) => p.endsWith("/api/solver/capabilities"))).toBe(true);
    expect(api.unhandled.some((p) => p.endsWith("/api/solvejobs/standalone"))).toBe(true);
    expect(errors).toEqual([]);
  });

  test("a limit the API reports is shown in its words, and blocks the button", async ({ page }) => {
    const refusal = "You already have a solve in progress. It has to finish before you can start another.";
    await open(page, {
      capabilities,
      standalone: {
        jobs: [job("Solving")],
        limits: { ...LIMITS, openJobs: 1, refusal, refusalCode: "open_limit" },
      },
    });
    await pickFlop(page);
    await expect(page.getByTestId("solver-blocker")).toHaveText(refusal);
    await expect(page.getByTestId("solver-submit")).toBeDisabled();
    await expect(page.getByTestId("solver-limits")).toHaveText(
      "One solve at a time, 2 of 10 used in the last 24 hours."
    );
  });

  test("a refusal at upload is shown in the API's words too", async ({ page }) => {
    // The page's own view was stale: the API is the check, and it says no.
    const error = "You have started 10 solves in the last 24 hours, which is the daily limit.";
    await open(page, {
      capabilities,
      standalone: { jobs: [], limits: LIMITS },
      upload: { status: 429, body: { error, code: "daily_cap" } },
    });
    await pickFlop(page);
    await page.getByTestId("solver-submit").click();
    // One toast, and it is the refusal: nothing says "queued".
    await expect(page.getByTestId("toast")).toHaveAttribute("data-tone", "error");
    await expect(page.getByTestId("toast")).toContainText("Could not queue the solve");
    await expect(page.getByTestId("toast")).toContainText(error);
  });

  test("a tree the API rejects says what it rejected", async ({ page }) => {
    await open(page, {
      capabilities,
      standalone: { jobs: [], limits: LIMITS },
      upload: { status: 400, body: "Invalid engineTree: engineTree.pot must be an integer in [1, 1000000000]." },
    });
    await pickFlop(page);
    await page.getByTestId("solver-submit").click();
    await expect(page.getByTestId("toast")).toHaveAttribute("data-tone", "error");
    await expect(page.getByTestId("toast")).toContainText("engineTree.pot must be an integer");
  });
});

test.describe("queueing a solve", () => {
  test("the upload is a standalone tree, and the job shows its stage, time and measured accuracy", async ({ page }) => {
    let jobs: unknown[] = [];
    let limits: Record<string, unknown> = LIMITS;
    const api = await open(page, {
      capabilities,
      standalone: () => ({ jobs, limits }),
      upload: UPLOAD_OK,
    });

    // The default draft needs only a board; nothing is solvable before it.
    await expect(page.getByTestId("solver-submit")).toBeDisabled();
    await expect(page.getByTestId("solver-blocker")).toHaveText(PICK_BOARD);
    await page.getByTestId("solver-name").fill("BTN vs BB, single-raised pot");
    await pickFlop(page);
    await expect(page.getByTestId("solver-blocker")).toHaveCount(0);
    await expect(page.getByTestId("solver-limits")).toContainText("2 of 10 used");

    // Once the API has the job, its list has it too.
    jobs = [
      job("Solving", { progress: { iteration: 150, exploitablePct: 0.45, targetPct: 0.2 } }),
    ];
    limits = { ...LIMITS, openJobs: 1, usedToday: 3, refusal: "You already have a solve in progress. It has to finish before you can start another.", refusalCode: "open_limit" };
    await page.getByTestId("solver-submit").click();

    // What happened is a toast, not a box over the Solve button.
    await expect(page.getByTestId("toast")).toHaveAttribute("data-tone", "success");
    await expect(page.getByTestId("toast")).toContainText("Solve queued");
    await expect(page.getByTestId("toast")).toContainText("recent solves took about 4 min");

    // What was sent: a standalone tree, named, with the solver left to the API.
    expect(api.gameTrees).toHaveLength(1);
    const sent = api.gameTrees[0] as Record<string, unknown> & {
      engineTree: { board: string; game: string; players: { seat: string; stack: number }[] };
      text: string;
    };
    expect(sent.kind).toBe("standalone");
    expect(sent.label).toBe("BTN vs BB, single-raised pot");
    expect(sent).not.toHaveProperty("solver");
    expect(sent.engineTree.game).toBe("nlhe");
    expect(sent.engineTree.board).toBe("Ks 7d 2c");
    expect(sent.engineTree.players.map((p) => p.seat)).toEqual(["BB", "BTN"]);
    expect(sent.engineTree.players.map((p) => p.stack)).toEqual([9750, 9750]);
    expect(sent.text).toContain("#Board#Ks 7d 2c");
    expect(sent.text).toContain("#Pot#550");

    // The row: stage, elapsed time, the measured hint, and the solver's own
    // measurement of this solve. No bar and no time-to-finish anywhere.
    const row = page.getByTestId("solver-job");
    await expect(row).toHaveCount(1);
    await expect(row).toHaveAttribute("data-status", "Solving");
    await expect(row).toContainText("BTN vs BB, single-raised pot");
    await expect(row).toContainText("Solving");
    await expect(row).toContainText(/\d+:\d\d elapsed/);
    await expect(row).toContainText("recent solves took about 4 min");
    await expect(page.getByTestId("solver-job-progress")).toContainText("0.45%");
    await expect(page.getByTestId("solver-job-progress")).toContainText("0.2%");
    await expect(page.locator("progress, [role=progressbar]")).toHaveCount(0);
    await expect(page.getByTestId("solver-job-open")).toHaveCount(0);

    // One open solve is the limit, so the button is off while it runs.
    await expect(page.getByTestId("solver-submit")).toBeDisabled();

    // It finishes: the poll picks that up, and the row links into Solutions.
    jobs = [job("Done")];
    limits = { ...LIMITS, usedToday: 3 };
    const link = page.getByTestId("solver-job-open");
    await expect(link).toBeVisible();
    await expect(row).toHaveAttribute("data-status", "Done");
    await expect(row).toContainText("Solved");
    await expect(link).toHaveAttribute(
      "href",
      `/solutions/nlh?open=${encodeURIComponent(`97BB_97BTN|${NODE}|Ks7d2c`)}`
    );
    await expect(page.getByTestId("solver-submit")).toBeEnabled();
  });

  test("a failed solve says what failed, and a queued one where it stands", async ({ page }) => {
    await open(page, {
      capabilities,
      standalone: {
        jobs: [
          job("Queued", { id: "a", queuePosition: 3, label: "Deep 3bet pot" }),
          job("Failed", { id: "b", label: "Too big", error: "the engine refused this tree: tree needs 31.2 GB, memory_limit_gb is 24" }),
        ],
        limits: LIMITS,
      },
    });
    const rows = page.getByTestId("solver-job");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("Queued, #3 in line");
    await expect(rows.nth(0)).toContainText(/\d+:\d\d waiting/);
    await expect(rows.nth(1)).toContainText("Failed");
    await expect(rows.nth(1)).toContainText("tree needs 31.2 GB");
  });
});

test.describe("a Pot-Limit Omaha river", () => {
  test("picking the game swaps in the PLO form, and the board says which street the tree starts on", async ({ page }) => {
    await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } });
    await option(page, "games", "plo").click();

    await expect(option(page, "games", "plo")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("plo-form")).toBeVisible();
    // No street to pick: the board has a river's five slots, and however
    // many of them are filled is the street the tree starts on.
    await expect(group(page, "streets")).toHaveCount(0);
    await expect(emptySlots(page)).toHaveCount(5);
    await expect(page.getByTestId("plo-board-hint")).toHaveText(
      "Three cards start on the flop, four on the turn, five on the river."
    );
    await expect(page.getByTestId("plo-board").locator('[data-slot="turn"]')).toHaveCount(1);
    await expect(page.getByTestId("plo-board").locator('[data-slot="river"]')).toHaveCount(1);
    // Heads-up until three players are picked; four to six are drawn, off,
    // with the worker named.
    await expect(group(page, "players").locator("[data-option]")).toHaveCount(5);
    await expect(option(page, "players", "2")).toHaveAttribute("aria-pressed", "true");
    await expect(option(page, "players", "3")).toHaveAttribute("data-enabled", "true");
    await expect(option(page, "players", "4")).toHaveAttribute("data-enabled", "false");
    await tapDisabled(page, "players", "4");
    await expect(page.getByTestId("solver-players-reason")).toContainText("has been measured at");

    // Every hand for both seats until someone types otherwise; only the board is missing.
    await expect(page.getByTestId("plo-range-oop")).toHaveValue("*");
    await expect(page.getByTestId("plo-range-ip")).toHaveValue("*");
    await expect(page.getByTestId("solver-blocker")).toHaveText(
      "Pick the board: three cards start on the flop, four on the turn, five on the river."
    );
    await expect(page.getByTestId("solver-submit")).toBeDisabled();

    // Three cards are a flop tree, with a size block for every street...
    await page.getByLabel("Board").fill("Kh 9h 4c");
    await expect(boardStreet(page)).toHaveAttribute("data-street", "flop");
    await expect(page.getByTestId("plo-sizing-flop")).toBeVisible();
    await expect(page.getByTestId("solver-submit")).toBeEnabled();
    // ...a fourth makes it a turn tree...
    await page.getByLabel("Board").fill("Kh 9h 4c 2d");
    await expect(boardStreet(page)).toHaveAttribute("data-street", "turn");
    await expect(page.getByTestId("plo-sizing-flop")).toHaveCount(0);
    await expect(page.getByTestId("plo-sizing-turn")).toBeVisible();
    await expect(page.getByTestId("solver-submit")).toBeEnabled();
    // ...and a fifth a river, which sizes the river alone.
    await page.getByLabel("Board").fill("Kh 9h 4c 2d 7s");
    await expect(boardStreet(page)).toHaveAttribute("data-street", "river");
    await expect(page.getByTestId("plo-sizing-river")).toBeVisible();
    await expect(page.getByTestId("plo-sizing-turn")).toHaveCount(0);
    await expect(page.getByTestId("solver-submit")).toBeEnabled();
    // A card taken off the board takes the street back with it.
    await page.getByTestId("plo-board").getByTitle("Remove 7s").click();
    await expect(boardStreet(page)).toHaveAttribute("data-street", "turn");
    await expect(page.getByLabel("Board")).toHaveValue("Kh 9h 4c 2d");

    // And back: hold'em's form and its own draft, which has no board yet.
    await option(page, "games", "nlhe").click();
    await expect(page.getByTestId("plo-form")).toHaveCount(0);
    await expect(page.getByLabel("Board")).toHaveValue("");
    await expect(page.getByTestId("solver-blocker")).toHaveText(PICK_BOARD);
  });

  test("the board is picked card by card, and what is wrong with a box is said", async ({ page }) => {
    await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } });
    await option(page, "games", "plo").click();

    // Typed, like the flop is.
    await page.getByLabel("Board").fill("Ah Kd");
    await expect(page.getByTestId("solver-blocker")).toContainText("Pick the board");
    await page.getByLabel("Board").fill("Ah Kd 7c 4s");
    await expect(page.getByTestId("plo-board").getByTitle(/^Remove /)).toHaveCount(4);
    await page.getByLabel("Board").fill("Ah Kd 7c 4s 2d");
    await expect(page.getByTestId("plo-board").getByTitle(/^Remove /)).toHaveCount(5);
    await expect(page.getByTestId("solver-submit")).toBeEnabled();

    // A range the syntax cannot be: the box is marked and the line says whose.
    await page.getByTestId("plo-range-ip").fill("[KK-TT]");
    await expect(page.getByTestId("plo-range-ip")).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByTestId("solver-blocker")).toHaveText(
      "Player 0 range has a character the PLO range syntax does not use."
    );
    await page.getByTestId("plo-range-ip").fill("AA, KK:xxyy");
    await expect(page.getByTestId("solver-blocker")).toHaveCount(0);

    // Pot-limit: nothing over the pot.
    await page.getByTestId("plo-oop-bet").fill("50 150");
    await expect(page.getByTestId("plo-oop-bet")).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByTestId("solver-blocker")).toContainText("pot-limit allows no bigger bet");
    await expect(page.getByTestId("solver-submit")).toBeDisabled();
  });

  test("the upload is a PLO river with no Pio text, and the solved job opens on /solutions/plo", async ({ page }) => {
    let jobs: unknown[] = [];
    const api = await open(page, {
      capabilities,
      standalone: () => ({ jobs, limits: LIMITS }),
      upload: PLO_UPLOAD_OK,
    });
    await option(page, "games", "plo").click();
    await page.getByTestId("solver-name").fill("BTN vs BB, river");
    await page.getByLabel("Board").fill("Ah Kd 7c 4s 2d");
    await page.getByTestId("plo-range-oop").fill("AA:xxyy, KK!AA:0.5");
    await page.getByTestId("plo-ip-raise").fill("");
    await page.getByTestId("plo-max-raises").selectOption("2");

    jobs = [ploJob("Extracting")];
    await page.getByTestId("solver-submit").click();
    // No PLO solve has been measured yet, so no time is promised.
    await expect(page.getByTestId("toast")).toContainText(
      "It will be listed under Your solves, and opens on the PLO page when it is done."
    );

    expect(api.gameTrees).toHaveLength(1);
    const sent = api.gameTrees[0] as Record<string, unknown>;
    expect(sent.kind).toBe("standalone");
    expect(sent.label).toBe("BTN vs BB, river");
    expect(sent.text).toBe("");
    expect(sent).not.toHaveProperty("solver");
    expect(sent.engineTree).toEqual({
      schema: 1,
      game: "plo",
      board: "Ah Kd 7c 4s 2d",
      pot: 2000,
      chip_scale: 100,
      players: [
        { seat: "BB", stack: 8000, range: "AA:xxyy, KK!AA:0.5" },
        { seat: "BTN", stack: 8000, range: "*" },
      ],
      bet_sizing: {
        river: {
          oop: { bets: [50, 100], raises: [100] },
          ip: { bets: [50, 100], raises: [] },
          allin_threshold: 0.6,
          // Two raises after a bet, as the engine counts them: the bet is one.
          max_raises: 3,
        },
      },
      preflop_aggressor: "none",
    });

    // The row: five cards, the game, and a stage that fits a river. Nothing to
    // open until every decision is published.
    const row = page.getByTestId("solver-job");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("BTN vs BB, river");
    await expect(row).toContainText("PLO");
    await expect(row).toContainText("Reading the decisions");
    await expect(row).not.toContainText("usually");
    await expect(page.getByTestId("solver-job-open")).toHaveCount(0);

    jobs = [ploJob("Done")];
    const link = page.getByTestId("solver-job-open");
    await expect(link).toBeVisible();
    await expect(link).toHaveAttribute("href", `/solutions/plo?solve=${PLO_JOB_ID}`);
  });

  test("a refusal at upload (the game is not open to this account) is shown in the API's words", async ({ page }) => {
    // The capabilities said yes a minute ago; the upload is the check.
    await open(page, {
      capabilities,
      standalone: { jobs: [], limits: LIMITS },
      upload: { status: 403, body: { error: PLO_OFF, code: "plo_off" } },
    });
    await option(page, "games", "plo").click();
    await page.getByLabel("Board").fill("Ah Kd 7c 4s 2d");
    await page.getByTestId("solver-submit").click();
    await expect(page.getByTestId("toast")).toHaveAttribute("data-tone", "error");
    await expect(page.getByTestId("toast")).toContainText(PLO_OFF);
  });

  test("the game and both drafts survive a reload, and a game that goes away falls back", async ({ page }) => {
    await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } });
    await pickFlop(page, "Ah Kd 9c");
    await option(page, "games", "plo").click();
    await page.getByTestId("solver-name").fill("Bluff-catch river");
    await page.getByLabel("Board").fill("Qs Jh 8d 5c 3s");
    await page.getByTestId("plo-range-oop").fill("AA, KK");
    await expect(page.getByTestId("solver-submit")).toBeEnabled();

    await page.reload();
    await expect(option(page, "games", "plo")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("solver-name")).toHaveValue("Bluff-catch river");
    await expect(page.getByLabel("Board")).toHaveValue("Qs Jh 8d 5c 3s");
    await expect(page.getByTestId("plo-range-oop")).toHaveValue("AA, KK");
    await expect(boardStreet(page)).toHaveAttribute("data-street", "river");

    // The hold'em draft was never touched by any of that.
    await option(page, "games", "nlhe").click();
    await expect(page.getByLabel("Board")).toHaveValue("Ah Kd 9c");
    await expect(page.getByTestId("solver-name")).toHaveValue("");
  });

  test("a solve stops where the worker says a PLO river does, not where a hold'em flop does", async ({ page }) => {
    await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } });
    await pickFlop(page);
    await expect(page.getByText("A solve stops at 0.2% of the pot or after 30 min, whichever comes first.")).toBeVisible();
    await option(page, "games", "plo").click();
    await page.getByLabel("Board").fill("Ah Kd 7c 4s 2d");
    await expect(page.getByText("A solve stops at 0.02% of the pot or after 30 min, whichever comes first.")).toBeVisible();
  });

  test("a remembered game that is switched off opens on one that is not", async ({ page }) => {
    await page.addInitScript(() => {
      try {
        window.localStorage.setItem("ht.solver.game.v1", "plo");
      } catch {
        /* not the app's document yet */
      }
    });
    await open(page, { capabilities: ploClosed(), standalone: { jobs: [], limits: LIMITS } });
    await expect(option(page, "games", "nlhe")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("plo-form")).toHaveCount(0);
    await expect(page.getByTestId("solver-blocker")).toHaveText(PICK_BOARD);
  });
});

test.describe("a Pot-Limit Omaha flop", () => {
  test("three board cards are a flop: every street is sized, and OOP may lead after it", async ({ page }) => {
    await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } });
    await option(page, "games", "plo").click();
    await page.getByLabel("Board").fill("Kh 9h 4c");

    await expect(boardStreet(page)).toHaveAttribute("data-street", "flop");
    await expect(boardStreet(page)).toContainText("starts on the flop");
    // The turn and the river are still there to add.
    await expect(emptySlots(page)).toHaveCount(2);
    await expect(page.getByTestId("plo-sizing-flop")).toBeVisible();
    await expect(page.getByTestId("plo-sizing-turn")).toBeVisible();
    await expect(page.getByTestId("plo-sizing-river")).toBeVisible();
    // The measured spot's sizes: two a street, a pot raise, and leads after the flop.
    await expect(page.getByTestId("plo-flop-oop-bet")).toHaveValue("33 75");
    await expect(page.getByTestId("plo-flop-ip-bet")).toHaveValue("33 75");
    await expect(page.getByTestId("plo-flop-oop-donk")).toHaveCount(0);
    await expect(page.getByTestId("plo-turn-oop-bet")).toHaveValue("50 100");
    await expect(page.getByTestId("plo-turn-oop-donk")).toHaveValue("50 100");
    await expect(page.getByTestId("plo-oop-donk")).toHaveValue("50 100");
    await expect(page.getByTestId("plo-turn-ip-donk")).toHaveCount(0);
    await expect(page.getByTestId("plo-flop-note")).toContainText("half an hour");
    // What of the solve is ready when is the worker's own answer: its most
    // played turns right after the flop, every other street when its card is
    // dealt. No wait is promised for those: none has been measured.
    await page.getByTestId("plo-flop-note").getByRole("button").click();
    await expect(page.getByText("Its turns are worked out next", { exact: false })).toBeVisible();
    await expect(page.getByText("every river, is worked out the first time you deal its card", { exact: false })).toBeVisible();
    await expect(page.getByText("ten seconds", { exact: false })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByText("Its turns are worked out next", { exact: false })).toHaveCount(0);

    await expect(page.getByTestId("solver-submit")).toBeEnabled();
    // A flop is not solved to an accuracy, and the page does not say it is.
    await expect(
      page.getByText("at most 1 billion, or 45 min, whichever comes first", { exact: false })
    ).toBeVisible();
    await expect(page.getByText("A solve stops at", { exact: false })).toHaveCount(0);

    // A lead box is held to the same sizes as any other.
    await page.getByTestId("plo-turn-oop-donk").fill("150");
    await expect(page.getByTestId("plo-turn-oop-donk")).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByTestId("solver-blocker")).toContainText("pot-limit allows no bigger bet");
    await page.getByTestId("plo-turn-oop-donk").fill("");
    await expect(page.getByTestId("solver-submit")).toBeEnabled();

    // No bet size is not a mistake either: a player with none checks or calls.
    await page.getByTestId("plo-flop-oop-bet").fill("");
    await page.getByTestId("plo-flop-ip-bet").fill("");
    await expect(page.getByTestId("solver-blocker")).toHaveCount(0);
    await expect(page.getByTestId("solver-submit")).toBeEnabled();

    // A turn card makes it the turn tree: its own sizes, no leads, and the flop's kept for later.
    await page.getByLabel("Board").fill("Kh 9h 4c 2d");
    await expect(boardStreet(page)).toHaveAttribute("data-street", "turn");
    await expect(page.getByTestId("plo-turn-oop-bet")).toHaveValue("75");
    await expect(page.getByTestId("plo-turn-oop-donk")).toHaveCount(0);
    await page.getByTestId("plo-board").getByTitle("Remove 2d").click();
    await expect(page.getByLabel("Board")).toHaveValue("Kh 9h 4c");
    await expect(page.getByTestId("plo-turn-oop-donk")).toHaveValue("");
    await expect(page.getByTestId("plo-flop-oop-bet")).toHaveValue("");
  });

  test("the upload is a PLO flop: three cards, every street sized, leads where typed", async ({ page }) => {
    let jobs: unknown[] = [];
    const api = await open(page, {
      capabilities,
      standalone: () => ({ jobs, limits: LIMITS }),
      upload: PLO_FLOP_UPLOAD_OK,
    });
    await option(page, "games", "plo").click();
    await page.getByTestId("solver-name").fill("BTN vs BB, flop");
    await page.getByLabel("Board").fill("Kh 9h 4c");
    await page.getByTestId("plo-oop-donk").fill("");

    jobs = [ploFlopJob("Solving")];
    await page.getByTestId("solver-submit").click();
    await expect(page.getByTestId("toast")).toContainText(
      "It will be listed under Your solves, and opens on the PLO page when it is done."
    );

    expect(api.gameTrees).toHaveLength(1);
    const sent = api.gameTrees[0] as {
      engineTree: { board: string; bet_sizing: Record<string, { oop: Record<string, unknown> }> };
    } & Record<string, unknown>;
    expect(sent.kind).toBe("standalone");
    expect(sent.text).toBe("");
    expect(sent.engineTree.board).toBe("Kh 9h 4c");
    expect(Object.keys(sent.engineTree.bet_sizing)).toEqual(["flop", "turn", "river"]);
    expect(sent.engineTree.bet_sizing.flop.oop).toEqual({ bets: [33, 75], raises: [100] });
    expect(sent.engineTree.bet_sizing.turn.oop).toEqual({ bets: [50, 100], donks: [50, 100], raises: [100] });
    // The river's lead box was emptied: OOP checks to the turn's bettor there.
    expect(sent.engineTree.bet_sizing.river.oop).toEqual({ bets: [50, 100], raises: [100] });

    const row = page.getByTestId("solver-job");
    await expect(row).toContainText("BTN vs BB, flop");
    await expect(row).toContainText("PLO");
    jobs = [ploFlopJob("Done")];
    await expect(page.getByTestId("solver-job-open")).toHaveAttribute("href", `/solutions/plo?solve=${PLO_FLOP_JOB_ID}`);
  });
});

test.describe("a Pot-Limit Omaha turn", () => {
  test("four board cards are a turn, and both of its streets are sized", async ({ page }) => {
    await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } });
    await option(page, "games", "plo").click();
    await page.getByLabel("Board").fill("Ah Kd 7c 4s");

    await expect(boardStreet(page)).toHaveAttribute("data-street", "turn");
    await expect(emptySlots(page)).toHaveCount(1);
    await expect(page.getByTestId("plo-sizing-flop")).toHaveCount(0);
    // One size on the turn, because every size there is paid for on 48 rivers;
    // the river keeps the sizes a river tree has.
    await expect(page.getByTestId("plo-turn-oop-bet")).toHaveValue("75");
    await expect(page.getByTestId("plo-turn-ip-raise")).toHaveValue("100");
    await expect(page.getByTestId("plo-turn-max-raises")).toHaveValue("1");
    await expect(page.getByTestId("plo-oop-bet")).toHaveValue("50 100");
    await expect(page.getByTestId("plo-max-raises")).toHaveValue("1");
    await expect(page.getByTestId("plo-turn-note")).toContainText("48");

    await expect(page.getByTestId("solver-submit")).toBeEnabled();
    // A turn is solved less far than a river, and the page prints the worker's figure for it.
    await expect(page.getByText("A solve stops at 0.1% of the pot or after 30 min, whichever comes first.")).toBeVisible();

    // Each street's boxes are checked, and an empty one is not a mistake:
    // with no bet size that player checks, or calls.
    await page.getByTestId("plo-turn-ip-bet").fill("");
    await expect(page.getByTestId("solver-blocker")).toHaveCount(0);
    await expect(page.getByTestId("solver-submit")).toBeEnabled();
    await page.getByTestId("plo-turn-ip-bet").fill("120");
    await expect(page.getByTestId("plo-turn-ip-bet")).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByTestId("solver-blocker")).toContainText("pot-limit allows no bigger bet");
    await page.getByTestId("plo-turn-ip-bet").fill("66");
    await expect(page.getByTestId("solver-submit")).toBeEnabled();

    // On to the river: a fifth card, and no turn sizes.
    await page.getByLabel("Board").fill("Ah Kd 7c 4s 2d");
    await expect(boardStreet(page)).toHaveAttribute("data-street", "river");
    await expect(emptySlots(page)).toHaveCount(0);
    await expect(page.getByTestId("plo-sizing-turn")).toHaveCount(0);
    await expect(page.getByTestId("solver-submit")).toBeEnabled();

    // And back: the river card comes off, and the turn's sizes are as they were left.
    await page.getByTestId("plo-board").getByTitle("Remove 2d").click();
    await expect(boardStreet(page)).toHaveAttribute("data-street", "turn");
    await expect(page.getByLabel("Board")).toHaveValue("Ah Kd 7c 4s");
    await expect(page.getByTestId("plo-turn-ip-bet")).toHaveValue("66");
    await expect(page.getByTestId("solver-submit")).toBeEnabled();
  });

  test("the upload is a PLO turn: four cards, and sizing for the turn and the river", async ({ page }) => {
    let jobs: unknown[] = [];
    const api = await open(page, {
      capabilities,
      standalone: () => ({ jobs, limits: LIMITS }),
      upload: PLO_TURN_UPLOAD_OK,
    });
    await option(page, "games", "plo").click();
    await page.getByTestId("solver-name").fill("BTN vs BB, turn");
    await page.getByLabel("Board").fill("Ah Kd 7c 4s");
    await page.getByTestId("plo-turn-oop-bet").fill("50 100");
    await page.getByTestId("plo-turn-max-raises").selectOption("0");

    jobs = [ploTurnJob("Solving", { progress: { iteration: 100, exploitablePct: 0.26, targetPct: 0.1 } })];
    await page.getByTestId("solver-submit").click();
    await expect(page.getByTestId("toast")).toContainText(
      "It will be listed under Your solves, and opens on the PLO page when it is done."
    );

    expect(api.gameTrees).toHaveLength(1);
    const sent = api.gameTrees[0] as { engineTree: { bet_sizing: Record<string, unknown> } } & Record<string, unknown>;
    expect(sent.kind).toBe("standalone");
    expect(sent.label).toBe("BTN vs BB, turn");
    expect(sent.text).toBe("");
    expect(sent.engineTree).toEqual({
      schema: 1,
      game: "plo",
      board: "Ah Kd 7c 4s",
      pot: 2000,
      chip_scale: 100,
      players: [
        { seat: "BB", stack: 8000, range: "*" },
        { seat: "BTN", stack: 8000, range: "*" },
      ],
      bet_sizing: {
        turn: {
          oop: { bets: [50, 100], raises: [100] },
          ip: { bets: [75], raises: [100] },
          allin_threshold: 0.6,
          // No raise after a bet: the engine's 1 is the bet alone.
          max_raises: 1,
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
    expect(Object.keys(sent.engineTree.bet_sizing)).toEqual(["turn", "river"]);

    // The row: the name, the game, and the solver's own measurement while it runs.
    const row = page.getByTestId("solver-job");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("BTN vs BB, turn");
    await expect(row).toContainText("PLO");
    await expect(page.getByTestId("solver-job-progress")).toContainText("0.26%");
    await expect(page.getByTestId("solver-job-open")).toHaveCount(0);

    jobs = [ploTurnJob("Done")];
    await expect(page.getByTestId("solver-job-open")).toHaveAttribute("href", `/solutions/plo?solve=${PLO_TURN_JOB_ID}`);
  });

  test("the street is the board's, and the board is part of the draft: it survives a reload", async ({ page }) => {
    await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } });
    await option(page, "games", "plo").click();
    await page.getByLabel("Board").fill("Qs Jh 8d 5c");
    await page.getByTestId("plo-turn-oop-bet").fill("33");
    await expect(page.getByTestId("solver-submit")).toBeEnabled();

    await page.reload();
    await expect(boardStreet(page)).toHaveAttribute("data-street", "turn");
    await expect(page.getByLabel("Board")).toHaveValue("Qs Jh 8d 5c");
    await expect(page.getByTestId("plo-turn-oop-bet")).toHaveValue("33");
    await expect(page.getByTestId("solver-submit")).toBeEnabled();
  });

  test("a layer that has not caught up refuses a turn board with its reason, and a fifth card is a river", async ({ page }) => {
    // A draft left on the turn, opened against a worker that publishes rivers only.
    await page.addInitScript(() => {
      try {
        window.localStorage.setItem("ht.solver.game.v1", "plo");
        window.localStorage.setItem(
          "ht.solver.plo.draft.v1",
          JSON.stringify({ street: "turn", board: "Ah Kd 7c 4s", label: "Left on the turn" })
        );
      } catch {
        /* not the app's document yet */
      }
    });
    const api = await open(page, {
      capabilities: ploTurnBehind(),
      standalone: { jobs: [], limits: LIMITS },
      upload: PLO_UPLOAD_OK,
    });

    // The draft is what it was left as: four cards, a turn. Nothing rewrites
    // it; what stands in the way is said, with the layer's own reason.
    await expect(page.getByLabel("Board")).toHaveValue("Ah Kd 7c 4s");
    await expect(boardStreet(page)).toHaveAttribute("data-street", "turn");
    await expect(page.getByTestId("plo-sizing-turn")).toBeVisible();
    await expect(page.getByTestId("solver-blocker")).toContainText("The solver cannot start on the turn yet.");
    await expect(page.getByTestId("solver-blocker")).toContainText(TURN_BEHIND);
    await expect(page.getByTestId("solver-submit")).toBeDisabled();

    // A fifth card is a river, which this worker does publish.
    await page.getByLabel("Board").fill("Ah Kd 7c 4s 2d");
    await expect(page.getByTestId("solver-blocker")).toHaveCount(0);
    await page.getByTestId("solver-submit").click();
    await expect(page.getByTestId("toast")).toContainText("Solve queued");
    const sent = api.gameTrees[0] as { engineTree: { board: string; bet_sizing: Record<string, unknown> } };
    expect(sent.engineTree.board).toBe("Ah Kd 7c 4s 2d");
    expect(Object.keys(sent.engineTree.bet_sizing)).toEqual(["river"]);
  });
});

test.describe("the draft", () => {
  test("a draft saved while positions could be picked opens as Player 1 against Player 0, with its ranges", async ({
    page,
  }) => {
    const api = await open(page, {
      capabilities,
      standalone: { jobs: [], limits: LIMITS },
      upload: UPLOAD_OK,
    });
    await pickFlop(page);
    await expect(page.getByTestId("solver-submit")).toBeEnabled();

    // What an older build left in storage: CO against the button, on CO's range.
    const coRange = defaultRangeFor("CO", "oop");
    await page.evaluate((range) => {
      const key = "ht.solver.draft.v1";
      const draft = JSON.parse(window.localStorage.getItem(key)!);
      draft.seats = { oop: "CO", ip: "BTN" };
      draft.view.oopRange = range;
      window.localStorage.setItem(key, JSON.stringify(draft));
    }, coRange);
    await page.reload();

    await expect(page.getByText("Player 1 · out of position")).toBeVisible();
    await expect(page.getByTitle("CO starting range - click to edit")).toHaveCount(0);
    await expect(page.getByTitle("Player 1 starting range - click to edit")).toBeVisible();
    await expect(page.getByLabel("Board")).toHaveValue("Ks 7d 2c");

    // A street with no bet size is a street of checks, not something to fix.
    const bets = page.getByTestId("solver-pane-tree").getByLabel(/^(Bet|Donk) sizes, percent of pot$/);
    for (const box of await bets.all()) await box.fill("");
    await expect(page.getByTestId("solver-blocker")).toHaveCount(0);
    await page.getByTestId("solver-submit").click();
    await expect(page.getByTestId("toast")).toContainText("Solve queued");
    const sent = api.gameTrees[0] as {
      engineTree: {
        players: { seat: string; range: string }[];
        bet_sizing: Record<string, Record<string, { bets: number[] }>>;
      };
    };
    // Whatever the form calls them, a heads-up tree is the big blind against the button.
    expect(sent.engineTree.players.map((p) => p.seat)).toEqual(["BB", "BTN"]);
    // The range that was on screen is still the draft's own.
    expect(sent.engineTree.players[0].range).toBe(engineRange(coRange));
    expect(sent.engineTree.players[1].range).toBe(engineRange(defaultRangeFor("BTN", "ip")));
    for (const street of ["flop", "turn", "river"]) {
      expect(sent.engineTree.bet_sizing[street].oop.bets).toEqual([]);
      expect(sent.engineTree.bet_sizing[street].ip.bets).toEqual([]);
    }
  });

  test("survives a reload", async ({ page }) => {
    await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } });
    await page.getByTestId("solver-name").fill("River bluff-catch spot");
    await pickFlop(page, "Ah Kd 9c");
    await expect(page.getByTestId("solver-submit")).toBeEnabled();

    await page.reload();
    await expect(page.getByTestId("solver-name")).toHaveValue("River bluff-catch spot");
    await expect(page.getByLabel("Board")).toHaveValue("Ah Kd 9c");
    await expect(page.getByTestId("solver-submit")).toBeEnabled();
  });
});

test("signed out, the page asks for a sign-in and requests nothing", async ({ page }) => {
  const api = await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } }, false);
  await expect(page.getByTestId("solver-signed-out")).toBeVisible();
  await expect(page.getByTestId("solver-submit")).toHaveCount(0);
  expect(api.unhandled).toEqual([]);
});

test("a range loaded in the editor answers with a toast, and the library keeps its room", async ({ page }) => {
  await open(page, { capabilities, standalone: { jobs: [], limits: LIMITS } });
  await page.getByTitle("Player 1 starting range - click to edit").click();
  const editor = page.getByRole("dialog", { name: "Edit starting range" });
  await editor.getByRole("button", { name: "Built-in", exact: true }).click();
  const row = editor.getByRole("button", { name: "Flat call", exact: true });
  // The notice used to be a line under the list, which took its height out of it.
  const list = row.locator("xpath=ancestor::div[contains(@class,'overflow-y-auto')][1]");
  const before = await list.boundingBox();
  await row.click();
  await expect(page.getByTestId("toast")).toContainText('Loaded "Flat call"');
  await expect(page.getByTestId("toast")).toContainText("% of hands.");
  expect(await list.boundingBox()).toEqual(before);
});
