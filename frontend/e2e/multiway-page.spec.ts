import { test, expect, type Page, type Route, type TestInfo } from "@playwright/test";
import { stubSolverApi, type ApiStub } from "./fixtures/api";
import { closeSolutionBox, openSolutionBox } from "./fixtures/solutionBox";
import fixture from "./fixtures/multiway-spots.json" with { type: "json" };
import { buildHoldemView, heaviestClass, holdemActionLabel } from "../src/lib/spots/holdemGrid";
import type { RangeResponse } from "../src/lib/plo/range";
import type { SpotAction } from "../src/lib/plo/spot";

/**
 * /solutions/multiway: a solved hold'em flop of three players, against a
 * stubbed API.
 *
 * The documents are the API's real ones: fixtures/multiway-spots.json is
 * written by the backend's own test (MultiwaySolveTests) from what api/spots
 * served for the worker's published fixture, which is real `engine spot`
 * output for a real three-way solve. Its spots are keyed "flop line|turn
 * card|turn line|river card|river line": the flop, one turn and one river,
 * and the API's 202 for a street nobody has dealt yet. The stub answers each
 * later street with that 202 the first times it is asked for, as the API does
 * while the worker publishes it, and with its documents after.
 *
 * A hold'em decision is three documents, not PLO's four: the tree, the seats'
 * report and the acting seat's whole range. There is no "top hands" document,
 * and the page must never ask for one.
 */

type Spot = { next_actions: unknown; players: unknown; range: unknown };
const SPOTS = fixture.spots as Record<string, Spot>;
const SOLVE = fixture.solves.solves[0].id;
const BOARD = "Ks7d2c";

type Stub = {
  api: ApiStub;
  calls: { method: string; path: string; query: Record<string, string>; body: Record<string, unknown> | null }[];
};

async function open(
  page: Page,
  opts: {
    url?: string;
    signedIn?: boolean;
    solves?: "ok" | "empty" | number;
    /** How many times a later street answers 202 before it is up. */
    pendingAsks?: number;
  } = {}
): Promise<Stub> {
  const { url = "/solutions/multiway", signedIn = true, solves = "ok", pendingAsks = 3 } = opts;
  const streetAsks = new Map<string, number>();
  await page.addInitScript((isSignedIn) => {
    try {
      window.localStorage.setItem("tourSeen", "1");
      window.localStorage.setItem("ht_dev_signed_in", isSignedIn ? "true" : "false");
    } catch {
      /* not the app's document yet */
    }
  }, signedIn);

  const api = await stubSolverApi(page);
  const calls: Stub["calls"] = [];

  await page.route("**/api/spots/**", async (route: Route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const body = request.method() === "POST" ? (request.postDataJSON() as Record<string, unknown>) : null;
    // From "/api/": the dev build has no API base, so the path has a prefix of its own.
    const path = pathname.slice(pathname.indexOf("/api/"));
    calls.push({ method: request.method(), path, query: Object.fromEntries(searchParams), body });

    if (pathname.endsWith("/api/spots/solves")) {
      if (typeof solves === "number") return route.fulfill({ status: solves, body: "" });
      return route.fulfill({ json: solves === "empty" ? { solves: [] } : fixture.solves });
    }

    const field = (name: string) => String(body ? (body[name] ?? "") : (searchParams.get(name) ?? ""));
    const board = field("board");
    const dealt = board.startsWith(BOARD) ? board.slice(BOARD.length) : board ? "??" : "";
    const [turnCard, riverCard] = [dealt.slice(0, 2), dealt.slice(2, 4)];
    if (turnCard) {
      const street = riverCard
        ? `${field("flop_actions")}|${turnCard}|${field("turn_actions")}|${riverCard}`
        : `${field("flop_actions")}|${turnCard}`;
      const asked = (streetAsks.get(street) ?? 0) + 1;
      streetAsks.set(street, asked);
      if (asked <= pendingAsks) {
        const name = riverCard ? "river" : "turn";
        return route.fulfill({
          status: 202,
          json: {
            ...fixture.pending,
            pending: fixture.pending.pending.replace("the turn", `the ${name}`),
            street: name,
            retry_after_ms: 100,
          },
        });
      }
    }
    const spot =
      SPOTS[`${field("flop_actions")}|${turnCard}|${field("turn_actions")}|${riverCard}|${field("river_actions")}`];
    if (!spot) return route.fulfill({ status: 400, json: { error: 'flop "Q" is not a decision in this solve' } });
    if (pathname.endsWith("/api/spots/next-actions")) return route.fulfill({ json: spot.next_actions });
    if (pathname.endsWith("/api/spots/solutions/range")) return route.fulfill({ json: spot.range });
    if (pathname.endsWith("/api/spots/solutions/players")) return route.fulfill({ json: spot.players });
    // POST api/spots/solutions: a hold'em solve has no such document.
    return route.fulfill({ status: 400, json: { error: "a hold'em solve has no top-hands document" } });
  });

  await page.goto(url);
  return { api, calls };
}

/** An action's panel under the grid: it says the action's share and plays it. */
const actionPanel = (page: Page, label: string) =>
  page.getByTestId("multiway-actions").getByRole("button", { name: new RegExp(`^${label}\\b`) });
const param = (page: Page, name: string) => new URL(page.url()).searchParams.get(name);
const isPhone = (testInfo: TestInfo) => testInfo.project.name === "mobile";
const dealCard = (page: Page, code: string) =>
  page.getByTestId("plo-deal").getByRole("button", { name: code, exact: true });
const seat = (page: Page, position: string) =>
  page.locator(`[data-testid="plo-report-seat"][data-position="${position}"]`);

test.describe("who gets the page", () => {
  test("signed out: a sign-in prompt, and no request for anyone's solves", async ({ page }) => {
    const { calls } = await open(page, { signedIn: false });
    await expect(page.getByTestId("multiway-signed-out")).toBeVisible();
    expect(calls).toEqual([]);
  });

  test("an API without the feature (404) reads as not switched on", async ({ page }) => {
    await open(page, { solves: 404 });
    await expect(page.getByTestId("multiway-off")).toContainText("Not switched on yet");
  });

  test("a failing API says so", async ({ page }) => {
    await open(page, { solves: 500 });
    await expect(page.getByTestId("multiway-error")).toBeVisible();
  });

  test("nothing solved yet: says so, and that a solve comes from a recorded hand", async ({ page }) => {
    const { calls } = await open(page, { solves: "empty" });
    await expect(page.getByTestId("multiway-empty")).toContainText("three or more players");
    await expect(page.getByTestId("multiway-to-recorder")).toHaveAttribute("href", "/hand-history/create");
    // Only hold'em's solves are asked for: PLO's have their own page.
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect([c.path, c.query]).toEqual(["/api/spots/solves", { game: "nlhe" }]);
  });
});

test.describe("a solved three-way flop", () => {
  test("opens the newest solve at its root, as a 13x13 grid for the seat to act", async ({ page }, testInfo) => {
    const { api, calls } = await open(page);

    await expect(page).toHaveURL(new RegExp(`/solutions/multiway\\?solve=${SOLVE}$`));
    await expect(page.getByTestId("solution-box-title")).toHaveText("BTN vs CO vs BB");
    await expect(page.getByTestId("plo-board")).toHaveAttribute("aria-label", `Board ${BOARD}`);
    await expect(page.getByTestId("multiway-acting")).toContainText("BB's strategy");
    await expect(page.getByTestId("multiway-acting")).toContainText("23 combos");

    // The grid is hold'em's own: 169 cells, the range's classes coloured.
    await expect(page.getByTestId("hand-cell")).toHaveCount(169);
    // What the seat does with its whole range, from the range document.
    await expect(actionPanel(page, "Check")).toContainText("73.2%");
    await expect(actionPanel(page, "Bet 4.29bb")).toContainText("26.8%");

    // The breakdown opens on a hand without being asked, combo by combo.
    await expect(page.getByTestId("multiway-breakdown-hand")).toContainText("combo by combo");
    await expect(page.getByTestId("combo-tile").first()).toBeVisible();

    // Sampled, and said so beside the numbers and on the solve; no accuracy.
    await expect(page.getByTestId("multiway-sampled-note")).toContainText("3 million deals");
    if (isPhone(testInfo)) await expect(page.getByTestId("solution-box-note")).toHaveText("Sampled");
    await openSolutionBox(page);
    await expect(page.getByTestId("plo-sampled")).toContainText("3 million sampled deals");
    await expect(page.getByTestId("plo-accuracy")).toHaveCount(0);
    await closeSolutionBox(page);

    // Three seats; past two players only the seat to act has an EV.
    await expect(page.getByTestId("plo-report-seat")).toHaveCount(3);
    await expect(seat(page, "BB").getByTestId("plo-report-ev")).toContainText("3.39");
    await expect(seat(page, "CO").getByTestId("plo-report-ev")).toHaveCount(0);
    await expect(seat(page, "BTN").getByTestId("plo-report-ev")).toHaveCount(0);

    // Three documents a decision, and never PLO's top-hands one.
    const asked = calls.filter((c) => !c.path.endsWith("/solves")).map((c) => `${c.method} ${c.path}`);
    expect(new Set(asked)).toEqual(
      new Set(["GET /api/spots/next-actions", "POST /api/spots/solutions/players", "POST /api/spots/solutions/range"])
    );
    expect(api.unhandled).toEqual([]);
  });

  test("an action's panel plays it: three seats act in turn, and each step is a link", async ({ page }) => {
    await open(page);
    await actionPanel(page, "Check").click();
    await expect(page.getByTestId("multiway-acting")).toContainText("CO's strategy");
    expect(param(page, "flop_actions")).toBe("X");
    await expect(actionPanel(page, "Bet 4.29bb")).toContainText("66.5%");

    await actionPanel(page, "Check").click();
    await expect(page.getByTestId("multiway-acting")).toContainText("BTN's strategy");
    expect(param(page, "flop_actions")).toBe("X-X");
    await expect(actionPanel(page, "Check")).toContainText("96.1%");

    // The line strip goes back to a choice, as it does on the PLO page.
    await page.locator('[data-testid="plo-line-step"][data-step="1"]').click({ position: { x: 12, y: 7 } });
    await expect(page.getByTestId("multiway-acting")).toContainText("BB's strategy");
    expect(param(page, "flop_actions") ?? "").toBe("");
  });

  test("a bet is faced by the next seat: fold or call, in the site's colours", async ({ page }) => {
    await open(page, { url: `/solutions/multiway?solve=${SOLVE}&flop_actions=R4.29` });
    await expect(page.getByTestId("multiway-acting")).toContainText("CO's strategy");
    await expect(actionPanel(page, "Fold")).toContainText("35.7%");
    await expect(actionPanel(page, "Call")).toContainText("64.3%");
  });

  test("a hand in the grid opens its combos, and stays open until unpinned", async ({ page }, testInfo) => {
    await open(page);
    const cell = page.locator('[data-testid="hand-cell"]', { hasText: /^77/ }).first();
    await expect(cell).toBeVisible();
    await cell.click();
    await expect(page.getByTestId("multiway-breakdown-hand")).toContainText("77, combo by combo");
    // A tile per combo of the class, the three the board's seven blocks included.
    await expect(page.getByTestId("combo-tile")).toHaveCount(6);
    if (!isPhone(testInfo)) await page.mouse.move(5, 5);
    await expect(page.getByTestId("multiway-breakdown-hand")).toContainText("77, combo by combo");
    await page.getByTestId("multiway-breakdown-hand").getByRole("button", { name: "unpin" }).click();
    await expect(page.getByTestId("multiway-breakdown-hand").getByRole("button", { name: "unpin" })).toHaveCount(0);
  });

  test("the first deal of a turn waits while the solver works it out, then shows it", async ({ page }) => {
    const { calls } = await open(page, { url: `/solutions/multiway?solve=${SOLVE}&flop_actions=X-X` });
    await expect(page.getByTestId("multiway-acting")).toContainText("BTN's strategy");
    await actionPanel(page, "Check").click();
    await expect(page.getByTestId("plo-deal")).toContainText("Deal the turn");
    await dealCard(page, "5h").click();

    const pending = page.getByTestId("plo-pending");
    await expect(pending).toContainText("The solver is working out the turn after this card.");
    await expect(page.getByTestId("hand-cell")).toHaveCount(0);
    expect(param(page, "board")).toBe(`${BOARD}5h`);

    await expect(page.getByTestId("multiway-acting")).toContainText("BB's strategy");
    await expect(pending).toHaveCount(0);
    await expect(actionPanel(page, "Check")).toContainText("54.8%");
    const asked = calls.filter((c) => c.path.endsWith("/api/spots/next-actions") && c.query.board === `${BOARD}5h`);
    expect(asked.length).toBeGreaterThanOrEqual(2);
    expect(asked[0].query).toEqual({
      solve: SOLVE,
      flop_actions: "X-X-X",
      turn_actions: "",
      river_actions: "",
      board: `${BOARD}5h`,
    });
  });

  test("a street that never comes up stops being asked for, and can be asked again", async ({ page }) => {
    await page.clock.install();
    await open(page, {
      url: `/solutions/multiway?solve=${SOLVE}&flop_actions=X-X-X&board=${BOARD}5h`,
      pendingAsks: 1_000_000,
    });
    await expect(page.getByTestId("plo-pending")).toContainText("working out the turn");
    await page.clock.runFor(200_000);
    await expect(page.getByTestId("plo-pending")).toContainText("taking longer than it should");
    await page.getByTestId("plo-pending-retry").click();
    await expect(page.getByTestId("plo-pending")).toContainText("working out the turn");
  });

  test("a line the solve does not hold: the API's own sentence, and a way out", async ({ page }) => {
    await open(page, { url: `/solutions/multiway?solve=${SOLVE}&flop_actions=Q` });
    await expect(page.getByTestId("multiway-spot-error")).toContainText("is not a decision in this solve");
    await page.getByRole("button", { name: "Back to the start" }).click();
    await expect(page.getByTestId("multiway-acting")).toContainText("BB's strategy");
  });

  test("it is the hold'em half of Solutions: the switch goes to both halves, and the way to another is the recorder", async ({
    page,
  }) => {
    await open(page);
    await openSolutionBox(page);
    await expect(page.getByTestId("game-switch-home").first()).toHaveAttribute("href", "/solutions/nlh");
    await expect(page.getByTestId("holdem-to-plo").first()).toHaveAttribute("href", "/solutions/plo");
    await expect(page.getByTestId("plo-solve-another").first()).toHaveAttribute("href", "/hand-history/create");
    await expect(page.getByTestId("plo-from-hand-badge").first()).toBeVisible();
  });
});

test("fits a phone and a window: nothing scrolls sideways, and the dashboard does not scroll at all", async ({
  page,
}, testInfo) => {
  await open(page);
  await expect(page.getByTestId("hand-cell")).toHaveCount(169);
  const overflow = await page.evaluate(() => ({
    x: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    y: document.documentElement.scrollHeight - document.documentElement.clientHeight,
  }));
  expect(overflow.x).toBeLessThanOrEqual(1);
  const layout = await page.getByTestId("multiway-page").getAttribute("data-layout");
  if (!isPhone(testInfo) && layout === "dashboard") {
    expect(overflow.y).toBeLessThanOrEqual(1);
    // The grid is a square that fits its panel.
    const box = await page.getByTestId("multiway-grid").boundingBox();
    expect(box).not.toBeNull();
    expect(Math.abs(box!.width - box!.height)).toBeLessThanOrEqual(2);
    expect(box!.width).toBeGreaterThan(300);
  }
});

/* ---------- the roll-up, as pure logic ---------- */

test.describe("the range document as a grid (holdemGrid.ts)", () => {
  const root = SPOTS["||||"];
  const doc = root.range as RangeResponse;
  const actions = (
    root.next_actions as { next_actions: { available_actions: { action: SpotAction }[] } }
  ).next_actions.available_actions.map((a) => a.action);

  test("actions are named as the site's palette reads them", () => {
    expect(actions.map(holdemActionLabel)).toEqual(["Check", "Bet 4.29bb"]);
    const facing = (
      SPOTS["R4.29||||"].next_actions as { next_actions: { available_actions: { action: SpotAction }[] } }
    ).next_actions.available_actions.map((a) => holdemActionLabel(a.action));
    expect(facing).toEqual(["Fold", "Call"]);
  });

  test("the totals are the range's own, and every class's frequencies sum to one", () => {
    const view = buildHoldemView(doc, actions, ["Ks", "7d", "2c"]);
    expect(view.labels).toEqual(["Check", "Bet 4.29bb"]);
    expect(view.combos).toBeCloseTo(23, 6);
    expect(view.totals.map((t) => Number((100 * t.frequency).toFixed(1)))).toEqual([73.2, 26.8]);
    expect(view.totals.reduce((s, t) => s + t.combos, 0)).toBeCloseTo(view.combos, 6);
    for (const cell of view.grid) {
      const sum = Object.values(cell.actions).reduce((s, f) => s + f, 0);
      expect(sum).toBeCloseTo(1, 3);
    }
    // The summary's cells are scaled so that a sum over combos is the range's.
    const perClass = { pair: 6, suited: 4, offsuit: 12 };
    const combosOf = (hand: string) =>
      hand.length === 2 ? perClass.pair : hand.endsWith("s") ? perClass.suited : perClass.offsuit;
    const summed = view.summary.reduce(
      (s, cell) => s + Object.values(cell.actions).reduce((a, f) => a + f, 0) * combosOf(cell.hand),
      0
    );
    expect(summed).toBeCloseTo(view.combos, 4);
    expect(view.hasEv).toBe(true);
    expect(heaviestClass(view)).not.toBeNull();
  });

  test("a class the board has cut down is full height when all that is left of it is in the range", () => {
    const view = buildHoldemView(doc, actions, ["Ks", "7d", "2c"]);
    // Three combos of 77 are left on a seven-high board, and the range holds them all.
    expect(view.reachByHand.get("77")).toBeCloseTo(1, 6);
    expect([...view.comboDetail.byCombo.keys()].length).toBe(doc.range.num_hands);
  });

  test("a document that is not two-card hands is refused, not drawn wrong", () => {
    const four = { ...doc, range: { ...doc.range, hand_chars: 8 } } as RangeResponse;
    expect(() => buildHoldemView(four, actions, [])).toThrow(/two-card/);
  });
});
