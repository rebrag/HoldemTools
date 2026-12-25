import { test, expect, type Page } from "@playwright/test";
import {
  stubSolverApi,
  type ApiStub,
  type HandHistoryFixture,
  type PlayerFixture,
} from "./fixtures/api";
import capabilities from "./fixtures/solver-capabilities.json" with { type: "json" };

/**
 * On a desktop the navbar's five tools are one window each: the page never
 * scrolls, and whatever does not fit scrolls inside its own pane.
 *
 * The rule is one frame, `components/layout/viewportPage.ts`, that every tool
 * page wears from 1024px wide. What is held here is the result rather than the
 * classes: at each desktop size the document is exactly as tall as the window
 * and no wider, with enough data behind every page that it WOULD scroll if a
 * pane let its content out - a page that fits only because its fixture is
 * small proves nothing.
 *
 * Below 1024px the same pages are ordinary scrolling documents, which the
 * last test holds, so the frame can never leak onto a phone.
 */

/** The window sizes a desktop user is likely to have, smallest first. 1024 is
 *  the frame's own breakpoint, so it is the tightest case there is. */
const SIZES = [
  { width: 1024, height: 768 },
  { width: 1280, height: 720 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
] as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const START = Date.parse("2026-07-01T21:00:00.000Z");
const iso = (i: number) => new Date(START - i * DAY_MS).toISOString();

/** Sixty sessions: several windows' worth of table rows. */
const SESSIONS = Array.from({ length: 60 }, (_, i) => ({
  id: `sess-${i}`,
  userId: "dev",
  type: "cash",
  start: iso(i),
  end: new Date(START - i * DAY_MS + 5 * 60 * 60 * 1000).toISOString(),
  hours: 5,
  location: i % 2 ? "Hard Rock Tampa" : "Aria",
  game: "NL",
  blinds: i % 3 ? "2/5 NL" : "5/10 NL",
  buyIn: 500,
  cashOut: 500 + ((i * 137) % 900) - 300,
  profit: ((i * 137) % 900) - 300,
}));

/** Forty hands on forty days, each its own day header and row. */
const HANDS: HandHistoryFixture[] = Array.from({ length: 40 }, (_, i) => ({
  id: i + 1,
  rawText: `Hand number ${i + 1}`,
  sessionId: null,
  createdAt: iso(i),
}));

const PLAYERS: PlayerFixture[] = Array.from({ length: 40 }, (_, i) => ({
  id: `p-${i}`,
  name: `Player ${String(i + 1).padStart(2, "0")}`,
  notes: i % 4 === 0 ? "Limps everything, folds to a raise." : null,
}));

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

type Tool = {
  name: string;
  path: string;
  /** Something that is on screen only once the page has its data. */
  ready: (page: Page) => Promise<void>;
  /** The panes that hold what does not fit, each of which must be able to
   *  scroll and must actually be holding more than it shows. */
  scrollers: string[];
};

const TOOLS: Tool[] = [
  {
    name: "Bankroll Tracker",
    path: "/bankroll",
    ready: async (page) => {
      await expect(page.getByTestId("bankroll-deck")).toBeVisible();
      await expect(page.getByTestId("bankroll-sessions-scroll").locator("tbody tr").first()).toBeVisible();
    },
    scrollers: ["bankroll-sessions-scroll"],
  },
  {
    name: "Hand Histories",
    path: "/hand-history",
    ready: async (page) => {
      await expect(page.getByTestId("hand-history-list")).toBeVisible();
      await expect(page.getByText("Hand number 1", { exact: true })).toBeVisible();
    },
    scrollers: ["hand-history-list"],
  },
  {
    name: "Players",
    path: "/players",
    ready: async (page) => {
      await expect(page.getByTestId("players-roster")).toBeVisible();
      await expect(page.getByTestId("players-roster").getByText("Player 01")).toBeVisible();
    },
    scrollers: ["players-roster"],
  },
  {
    name: "Solutions",
    path: "/solutions/nlh",
    ready: async (page) => {
      await expect(page.getByTestId("hand-cell").first()).toBeVisible();
    },
    scrollers: [],
  },
  {
    name: "Solver",
    path: "/solver",
    ready: async (page) => {
      await expect(page.getByTestId("solver-page")).toBeVisible();
      await expect(page.getByTestId("solver-submit")).toBeVisible();
    },
    scrollers: [],
  },
];

let api: ApiStub;

async function signIn(page: Page): Promise<void> {
  await page.addInitScript(() => {
    try {
      window.localStorage.setItem("tourSeen", "1");
      // playwright.config compiles the dev auth bypass in; this flips its store.
      window.localStorage.setItem("ht_dev_signed_in", "true");
    } catch {
      /* the blank document a page starts on: not the app's yet */
    }
  });
  api = await stubSolverApi(page, {
    handHistories: HANDS,
    bankrollSessions: SESSIONS,
    players: PLAYERS,
    solver: { capabilities, standalone: { jobs: [], limits: LIMITS } },
  });
}

/** How far the document sticks out of the window, in each direction. */
const pageOverflow = (page: Page) =>
  page.evaluate(() => {
    const root = document.documentElement;
    return {
      down: Math.max(root.scrollHeight, document.body.scrollHeight) - window.innerHeight,
      across: Math.max(root.scrollWidth, document.body.scrollWidth) - window.innerWidth,
    };
  });

test.describe("a desktop tool page is one window", () => {
  test.skip(({ isMobile }) => !!isMobile, "the frame starts at 1024px; phones scroll the page");

  test.afterEach(() => {
    if (api) expect(api.unhandled).toEqual([]);
  });

  for (const tool of TOOLS) {
    for (const size of SIZES) {
      test(`${tool.name} does not scroll the page at ${size.width}x${size.height}`, async ({ page }) => {
        await page.setViewportSize(size);
        await signIn(page);
        await page.goto(tool.path);
        await tool.ready(page);

        // Nothing sticks out of the window, so there is no page scrollbar...
        await expect.poll(() => pageOverflow(page)).toEqual({ down: 0, across: 0 });
        // ...and nothing can put one there: the wheel over the page moves
        // nothing, because the frame clips rather than hides.
        await page.mouse.move(size.width / 2, size.height - 4);
        await page.mouse.wheel(0, 2000);
        expect(await page.evaluate(() => window.scrollY)).toBe(0);

        for (const id of tool.scrollers) {
          const pane = page.getByTestId(id);
          const box = await pane.evaluate((el) => ({
            overflowY: getComputedStyle(el).overflowY,
            holds: el.scrollHeight,
            shows: el.clientHeight,
            bottom: el.getBoundingClientRect().bottom,
          }));
          expect(box.overflowY, `${id} scrolls`).toBe("auto");
          expect(box.holds, `${id} holds more than it shows`).toBeGreaterThan(box.shows);
          expect(box.bottom, `${id} ends inside the window`).toBeLessThanOrEqual(size.height);

          // The pane really takes the scroll: its last child can be reached.
          await pane.evaluate((el) => el.scrollTo(0, el.scrollHeight));
          const scrolled = await pane.evaluate((el) => el.scrollTop);
          expect(scrolled, `${id} scrolled`).toBeGreaterThan(0);
          expect(await page.evaluate(() => window.scrollY)).toBe(0);
        }
      });
    }
  }

  test("every pane of the solver is inside the window, and the tree is the one that scrolls", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 768 });
    await signIn(page);
    await page.goto("/solver");
    await expect(page.getByTestId("solver-submit")).toBeVisible();

    for (const id of ["solver-pane-spot", "solver-pane-tree", "solver-pane-solve", "solver-pane-jobs"]) {
      const box = await page.getByTestId(id).boundingBox();
      expect(box, id).not.toBeNull();
      expect(box!.y, `${id} starts under the navbar`).toBeGreaterThanOrEqual(48);
      expect(box!.y + box!.height, `${id} ends inside the window`).toBeLessThanOrEqual(768);
      expect(box!.x + box!.width, `${id} is inside the window's width`).toBeLessThanOrEqual(1024);
    }

    // The button that queues the solve is never behind a scroll.
    await expect(page.getByTestId("solver-submit")).toBeInViewport({ ratio: 1 });
  });

  test("a hand is read beside the list: the newest to begin with, then whichever is clicked", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await signIn(page);
    await page.goto("/hand-history");
    const list = page.getByTestId("hand-history-list");
    const pane = page.getByTestId("hand-history-detail");

    // Nothing has been picked, and the pane is not an empty box: it holds the
    // hand at the head of the list (the dev build's sample hand, ahead of the
    // forty here), whose row wears the selection.
    await expect(pane.getByRole("heading")).not.toBeEmpty();
    await expect(list.locator('[aria-current="true"]')).toHaveCount(1);
    await expect(list.locator('[aria-current="true"]')).not.toContainText("Hand number");

    // A click moves the selection; the text opens in the pane, not under the row.
    await list.getByText("Hand number 3", { exact: true }).click();
    await expect(pane.getByRole("heading")).toHaveText("Hand number 3");
    await expect(list.locator('[aria-current="true"]')).toContainText("Hand number 3");
    await expect(list.locator("pre")).toHaveCount(0);

    // A second click on the same hand leaves it there: a desktop always has
    // a hand selected.
    await list.getByText("Hand number 3", { exact: true }).click();
    await expect(pane.getByRole("heading")).toHaveText("Hand number 3");
    await expect(list.locator('[aria-current="true"]')).toHaveCount(1);

    // The pane is inside the window, beside the list rather than under it.
    const [listBox, paneBox] = [await list.boundingBox(), await pane.boundingBox()];
    expect(paneBox!.x).toBeGreaterThanOrEqual(listBox!.x + listBox!.width);
    expect(paneBox!.y + paneBox!.height).toBeLessThanOrEqual(720);
    expect(paneBox!.x + paneBox!.width).toBeLessThanOrEqual(1280);
    await expect.poll(() => pageOverflow(page)).toEqual({ down: 0, across: 0 });
  });

  test("a selected player's page keeps the roster and the player in one window", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await signIn(page);
    await page.goto("/players/p-0");
    await expect(page.getByTestId("players-detail")).toBeVisible();

    await expect.poll(() => pageOverflow(page)).toEqual({ down: 0, across: 0 });
    for (const id of ["players-roster", "players-detail"]) {
      const overflowY = await page.getByTestId(id).evaluate((el) => getComputedStyle(el).overflowY);
      expect(overflowY, id).toBe("auto");
    }
  });
});

test("below 1024px a tool page is an ordinary scrolling document", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 700 });
  await signIn(page);
  await page.goto("/hand-history");
  await expect(page.getByText("Hand number 1", { exact: true })).toBeVisible();

  // Forty hands do not fit 700px, and here it is the page that holds them.
  expect((await pageOverflow(page)).down).toBeGreaterThan(0);
  // The list is a card that is as tall as its hands: it clips nothing and
  // scrolls nothing.
  const list = await page.getByTestId("hand-history-list").evaluate((el) => ({
    overflowY: getComputedStyle(el).overflowY,
    cut: el.scrollHeight - el.clientHeight,
  }));
  expect(list.overflowY).not.toBe("auto");
  expect(list.cut).toBe(0);

  // There is no pane beside the list here: a hand's text opens under its own
  // row, and a second tap closes it.
  await expect(page.getByTestId("hand-history-detail")).toHaveCount(0);
  const hands = page.getByTestId("hand-history-list");
  await expect(hands.locator('[aria-current="true"]')).toHaveCount(0);
  await hands.getByText("Hand number 2", { exact: true }).click();
  await expect(hands.locator("pre")).toHaveText("Hand number 2");
  await hands.getByText("Hand number 2", { exact: true }).first().click();
  await expect(hands.locator("pre")).toHaveCount(0);
  expect(api.unhandled).toEqual([]);
});
