import { test, expect, type Page, type Route, type TestInfo } from "@playwright/test";
import { stubSolverApi, type ApiStub } from "./fixtures/api";
import fixture from "./fixtures/plo-spots.json" with { type: "json" };
import turnFixture from "./fixtures/plo-turn-spots.json" with { type: "json" };
import flopFixture from "./fixtures/plo-flop-spots.json" with { type: "json" };

/**
 * /solutions/plo (the PLO half of Solutions), against a stubbed API.
 *
 * The documents the page is driven by here are the API's real ones:
 * fixtures/plo-spots.json is written by the backend's own test (PloSpotTests)
 * from what its controller returned with the real engine behind it, for a real
 * solved PLO river. So what is asserted below - who is to act, the pot, the
 * frequencies - is asserted about a solve, not about a hand-written mock, and a
 * change to the response shape breaks this spec rather than the page.
 *
 * That fixture's solve is a local artifact. A solve queued from /solver is the
 * same three documents (the worker runs the same `engine spot` and the API
 * serves its bytes), so only its row in the list differs - a name, no file
 * size, what it was aiming for - and those rows are the fixture's, edited.
 *
 * A solve that starts on the turn has its own file, fixtures/plo-turn-spots.json:
 * what the API serves for a turn the worker published (PloSolveTests writes it
 * from the worker's own upload of a real solve). Its spots are keyed
 * "turn line|river card|river line", and it holds two river cards after one
 * turn line, which is what dealing a card and then another needs.
 *
 * A solve that starts on the flop has fixtures/plo-flop-spots.json, written
 * the same way from the worker's flop fixture (PloFlopSolveTests): its flop,
 * one turn and one river, keyed "flop line|turn card|turn line|river card|
 * river line", and the API's 202 for a street nobody has dealt yet. The stub
 * answers each street with that 202 the first time it is asked for, as the
 * API does while the worker publishes it, and with its documents after.
 */

type Spot = { next_actions: unknown; solution: unknown; players: unknown };
const SPOTS = fixture.spots as Record<string, Spot>;
const SOLVE = fixture.solves.solves[0].id;
const TURN_SPOTS = turnFixture.spots as Record<string, Spot>;
const TURN_SOLVE = turnFixture.solves.solves[0].id;
const TURN_BOARD = "AhKd7c4s";
const FLOP_SPOTS = flopFixture.spots as Record<string, Spot>;
const FLOP_SOLVE = flopFixture.solves.solves[0].id;
const FLOP_BOARD = "Kh9h4c";

/** What `engine spot` says to a line that is not in the tree, as the API relays it. */
const REFUSAL = "--river-actions: no action 'Q' after the root (available: X, R0.5)";

/** What the API says to a line a published turn has no documents for. */
const TURN_REFUSAL = 'turn "X-X" is not a decision in this solve';

type PloStub = {
  api: ApiStub;
  /** Every request the page made to api/plo, in order. */
  calls: { method: string; path: string; query: Record<string, string>; body: Record<string, unknown> | null }[];
};

async function open(
  page: Page,
  opts: {
    url?: string;
    signedIn?: boolean;
    /** How GET api/plo/solves answers: the fixture's list, none, a status, or
     *  rows of the caller's own. */
    solves?: "ok" | "empty" | number | Record<string, unknown>[];
    /** Serve the solve that starts on the turn instead of the river one. */
    turn?: boolean;
    /** Serve the solve that starts on the flop; each later street answers
     *  202 the first `pendingAsks` times it is asked for (default one round
     *  of the page's three requests). */
    flop?: boolean;
    pendingAsks?: number;
    /** Serve range reports as an engine from before hand categories wrote
     *  them: without `hand_categories` and `draw_categories`. */
    noCategories?: boolean;
  } = {}
): Promise<PloStub> {
  const {
    url = "/solutions/plo",
    signedIn = true,
    solves = "ok",
    turn = false,
    flop = false,
    pendingAsks = 3,
    noCategories = false,
  } = opts;
  const streetAsks = new Map<string, number>();
  await page.addInitScript((isSignedIn) => {
    try {
      window.localStorage.setItem("tourSeen", "1");
      // playwright.config compiles the dev auth bypass in; this flips its store.
      window.localStorage.setItem("ht_dev_signed_in", isSignedIn ? "true" : "false");
    } catch {
      /* not the app's document yet */
    }
  }, signedIn);

  // The catch-all first: a later route wins, so api/plo below is served here
  // and anything else the page reaches still lands in `unhandled`.
  const api = await stubSolverApi(page);
  const calls: PloStub["calls"] = [];

  await page.route("**/api/plo/**", async (route: Route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const body = request.method() === "POST" ? (request.postDataJSON() as Record<string, unknown>) : null;
    calls.push({ method: request.method(), path: pathname, query: Object.fromEntries(searchParams), body });

    if (pathname.endsWith("/api/plo/solves")) {
      if (typeof solves === "number") return route.fulfill({ status: solves, body: "" });
      if (Array.isArray(solves)) return route.fulfill({ json: { solves } });
      if (turn) return route.fulfill({ json: turnFixture.solves });
      if (flop) return route.fulfill({ json: flopFixture.solves });
      return route.fulfill({ json: solves === "empty" ? { solves: [] } : fixture.solves });
    }

    const field = (name: string) => String(body ? (body[name] ?? "") : (searchParams.get(name) ?? ""));
    const line = field("river_actions");
    let spot: Spot | undefined;
    if (flop) {
      // The cards dealt after the solve's own three: a turn card, then a river card.
      const board = field("board");
      const dealt = board.startsWith(FLOP_BOARD) ? board.slice(FLOP_BOARD.length) : board ? "??" : "";
      const [turnCard = "", riverCard = ""] = [dealt.slice(0, 2), dealt.slice(2, 4)];
      // A street dealt after the solve is published when first asked for.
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
              ...flopFixture.pending,
              pending: flopFixture.pending.pending.replace("the turn", `the ${name}`),
              street: name,
              retry_after_ms: 100,
            },
          });
        }
      }
      spot = FLOP_SPOTS[`${field("flop_actions")}|${turnCard}|${field("turn_actions")}|${riverCard}|${line}`];
      if (!spot) return route.fulfill({ status: 400, json: { error: TURN_REFUSAL } });
    } else if (turn) {
      // The river card is whatever the board holds after the solve's own four.
      const board = field("board");
      const card = board.startsWith(TURN_BOARD) ? board.slice(TURN_BOARD.length) : board ? "?" : "";
      spot = TURN_SPOTS[`${field("turn_actions")}|${card}|${line}`];
      if (!spot) return route.fulfill({ status: 400, json: { error: TURN_REFUSAL } });
    } else {
      spot = SPOTS[line];
    }
    if (!spot) return route.fulfill({ status: 400, json: { error: REFUSAL } });
    if (pathname.endsWith("/api/plo/next-actions")) return route.fulfill({ json: spot.next_actions });
    if (pathname.endsWith("/api/plo/solutions")) return route.fulfill({ json: spot.solution });
    if (pathname.endsWith("/api/plo/solutions/players")) {
      if (!noCategories) return route.fulfill({ json: spot.players });
      const players = JSON.parse(JSON.stringify(spot.players)) as { players_report: Record<string, unknown>[] };
      for (const seat of players.players_report) {
        delete seat.hand_categories;
        delete seat.draw_categories;
      }
      return route.fulfill({ json: players });
    }
    return route.fulfill({ status: 404, body: "" });
  });

  await page.goto(url);
  return { api, calls };
}

const action = (page: Page, code: string) => page.locator(`[data-testid="plo-action"][data-code="${code}"]`);
const frequency = (page: Page, code: string) => action(page, code).getByTestId("plo-action-frequency");
const play = (page: Page, code: string) => action(page, code).getByTestId("plo-play");
/** What following an action does, as its button says it: "Play this",
 *  "Deal the river", "Showdown", "Hand over". */
const follow = (page: Page, code: string) => action(page, code).getByTestId("plo-follow");
/**
 * A card of the line strip: 0 is the root (the street the solve starts on),
 * and card n is the line's n-th step - a seat's decision, listing what it
 * could do with what it did picked out, or a card that was dealt. Clicking a
 * card goes back to the choice it records.
 */
const step = (page: Page, n: number) => page.locator(`[data-testid="plo-line-step"][data-step="${n}"]`);
/** Go back to the choice card n records. The click is on the card's header:
 *  the rest of a decision card is its options, each a button of its own. */
const goTo = (page: Page, n: number) => step(page, n).click({ position: { x: 12, y: 7 } });
/** The option a decision card shows as taken. */
const taken = (page: Page, n: number) =>
  step(page, n).locator('[data-testid="plo-line-option"][aria-pressed="true"]');
/** The card of the seat to act, last in the strip. */
const current = (page: Page) => page.getByTestId("plo-line-current");
/** The dashboard (a column of hands per action, nothing scrolls) or the
 *  stacked phone layout (one action's hands at a time). */
const isPhone = (testInfo: TestInfo) => testInfo.project.name === "mobile";
/**
 * The hands listed for an action. The dashboard lists every action's side by
 * side; the phone lists the selected one's, so it is selected first.
 */
async function hands(page: Page, code: string) {
  await expect(action(page, code)).toBeVisible();
  const select = action(page, code).getByTestId("plo-action-select");
  if ((await select.count()) > 0) await select.click();
  return page.locator(`[data-testid="plo-hands"][data-code="${code}"]`);
}
/** The line under a hands list ("200 of 14,761", "Show 1,000"): in the
 *  action's own column on the dashboard, under the one list on a phone. */
const handsFooter = (page: Page, code: string, testId: string) =>
  page.locator(
    `[data-layout="dashboard"] [data-testid="plo-action"][data-code="${code}"] [data-testid="${testId}"], ` +
      `[data-layout="stacked"] [data-testid="${testId}"]`
  );
/** The column headings of a hands list, narrow-column ones included. */
const headings = (list: ReturnType<Page["locator"]>) => list.locator('[role="columnheader"]');
/** The solve's details (ranges, how it was solved), behind the box's "i". */
const openDetails = async (page: Page) => {
  await page.getByRole("button", { name: "About this solve" }).click();
  await expect(page.getByTestId("plo-details")).toBeVisible();
};
const riverLine = (page: Page) => new URL(page.url()).searchParams.get("river_actions");
const param = (page: Page, name: string) => new URL(page.url()).searchParams.get(name);
/** A card in the picker that deals the next street. */
const dealCard = (page: Page, code: string) =>
  page.getByTestId("plo-deal").getByRole("button", { name: code, exact: true });

test.describe("who gets the page", () => {
  test("signed out: a sign-in prompt, and no request for anyone's solves", async ({ page }) => {
    const { calls } = await open(page, { signedIn: false });
    await expect(page.getByTestId("plo-signed-out")).toBeVisible();
    await expect(page.getByTestId("plo-signed-out").getByRole("button", { name: "Sign in" })).toBeVisible();
    expect(calls).toEqual([]);
  });

  test("an API without the feature (404) reads as not switched on, not as an error", async ({ page }) => {
    await open(page, { solves: 404 });
    await expect(page.getByTestId("plo-off")).toContainText("not switched on");
    await expect(page.getByTestId("plo-error")).toHaveCount(0);
  });

  test("a failing API says so", async ({ page }) => {
    await open(page, { solves: 500 });
    await expect(page.getByTestId("plo-error")).toContainText("could not be loaded (500)");
  });

  test("no solved spots: says there are none, and where one comes from", async ({ page }) => {
    const { calls } = await open(page, { solves: "empty" });
    await expect(page.getByTestId("plo-empty")).toBeVisible();
    await expect(page.getByTestId("plo-to-solver")).toHaveAttribute("href", "/solver");
    // Nothing to ask a spot of. (The list itself is asked twice in dev, where
    // StrictMode mounts every effect twice.)
    expect(calls.filter((c) => !c.path.endsWith("/api/plo/solves"))).toEqual([]);
  });
});

test.describe("a solved river", () => {
  test("opens the newest solve at its root, and puts it in the URL", async ({ page }, testInfo) => {
    const { api } = await open(page);

    await expect(page).toHaveURL(new RegExp(`/solutions/plo\\?solve=${SOLVE}$`));
    await expect(page.getByTestId("plo-board").locator("> *")).toHaveCount(5);
    await expect(page.getByTestId("plo-board")).toHaveAttribute("aria-label", "Board AhKd7c4s2d");
    await expect(step(page, 0)).toContainText("RIVER");
    await expect(page.getByTestId("plo-accuracy")).toContainText("% of pot");

    await expect(page.getByTestId("plo-active")).toHaveText("OOP");
    await expect(page.getByTestId("plo-pot")).toContainText("1 bb");
    // Nothing to call at the root, so nothing is said about calling.
    await expect(page.getByTestId("plo-to-call")).toHaveCount(0);

    // The solve's own answer here: this range checks, always.
    await expect(page.getByTestId("plo-action")).toHaveCount(2);
    await expect(frequency(page, "X")).toHaveText("100.0%");
    await expect(frequency(page, "R0.5")).toHaveText("0.0%");
    await expect(action(page, "X")).toContainText("Check");
    await expect(action(page, "R0.5")).toContainText("Bet 0.5");
    await expect(action(page, "R0.5")).toContainText("50% pot");

    if (isPhone(testInfo)) {
      // A phone opens on the action played most, with that action's hands.
      await expect(action(page, "X").getByTestId("plo-action-select")).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByTestId("plo-hands")).toHaveAttribute("data-code", "X");
    } else {
      // The dashboard lists every action's hands, a column each.
      await expect(page.getByTestId("plo-hands")).toHaveCount(2);
    }
    const checks = await hands(page, "X");
    await expect(checks.getByTestId("plo-hand-row")).toHaveCount(27);
    await expect(headings(checks)).toHaveText(["Hand", "Freq %", "EV bb", "EV Diff bb", "Weight"]);
    await expect(handsFooter(page, "X", "plo-hands-count")).toHaveText("27 of 27");
    await expect(page.getByTestId("plo-hands-more")).toHaveCount(0);

    expect(api.unhandled).toEqual([]);
  });

  test("the solve's details are a tap away: both ranges, as they were typed", async ({ page }) => {
    await open(page);
    await expect(frequency(page, "X")).toHaveText("100.0%");
    await openDetails(page);
    await expect(page.locator('[data-testid="plo-range"][data-position="OOP"]')).toContainText("AAQQ");
    await expect(page.locator('[data-testid="plo-range"][data-position="IP"]')).toContainText("KKJJ");
  });

  test("an action nobody takes has its list too, and the page says it is empty", async ({ page }) => {
    await open(page);
    const bets = await hands(page, "R0.5");
    // Nothing bets here, and the page says so instead of drawing an empty table.
    await expect(bets.getByTestId("plo-hands-none")).toBeVisible();
    await expect(page.getByTestId("plo-active")).toHaveText("OOP");
    expect(riverLine(page)).toBeNull();
  });

  test("the range report: an EV per seat, and the range by card for the seat to act", async ({ page }, testInfo) => {
    await open(page);
    const seats = page.getByTestId("plo-report-seat");
    await expect(seats).toHaveCount(2);
    await expect(seats.filter({ hasText: "OOP" }).getByTestId("plo-report-ev")).toContainText("0.86");
    await expect(seats.filter({ hasText: "IP" }).getByTestId("plo-report-ev")).toContainText("0.14");
    // The seats are a small table under the felt on a desktop, the seat to
    // act marked; a phone has them as two cards.
    if (!isPhone(testInfo)) {
      await expect(seats.filter({ hasText: "OOP" })).toHaveAttribute("aria-current", "true");
      await expect(seats.filter({ hasText: "IP" })).not.toHaveAttribute("aria-current", "true");
      // The whole range's strategy heads the report, and the cards are a tab.
      await expect(page.getByTestId("plo-range-bar")).toBeVisible();
      await page.getByTestId("plo-report-tab-cards").click();
    }
    // Thirteen ranks, ace first.
    await expect(page.getByTestId("plo-card-row")).toHaveCount(13);
    await expect(page.getByTestId("plo-card-row").first()).toHaveAttribute("data-card", "A");
    // The dashboard has no room to stack the two views, so they take turns.
    if (!isPhone(testInfo)) await page.getByTestId("plo-report-tab-ev").click();
    await expect(page.getByTestId("plo-ev-curve")).toBeVisible();
    await expect(page.getByTestId("plo-ev-at-stake")).toBeVisible();
  });

  test("following a line: each step is the next seat's decision, and a link", async ({ page }) => {
    await open(page);
    await expect(frequency(page, "X")).toHaveText("100.0%");

    // OOP checks: IP to act.
    await play(page, "X").click();
    await expect(page.getByTestId("plo-active")).toHaveText("IP");
    expect(riverLine(page)).toBe("X");
    await expect(step(page, 1)).toContainText("OOP");
    await expect(taken(page, 1)).toContainText("Check");
    await expect(current(page)).toContainText("IP");
    await expect(frequency(page, "X")).toHaveText("77.1%");
    await expect(frequency(page, "R0.5")).toHaveText("22.9%");
    // Checking back ends the hand at showdown: there is no decision below it.
    await expect(play(page, "X")).toBeDisabled();
    await expect(follow(page, "X")).toHaveText("Showdown");

    // IP bets half the pot: back to OOP, facing it.
    await play(page, "R0.5").click();
    await expect(page.getByTestId("plo-active")).toHaveText("OOP");
    expect(riverLine(page)).toBe("X-R0.5");
    await expect(step(page, 2)).toContainText("IP");
    await expect(taken(page, 2)).toContainText("Bet 0.5");
    await expect(page.getByTestId("plo-pot")).toContainText("1.5 bb");
    await expect(page.getByTestId("plo-to-call")).toContainText("0.5 bb");
    await expect(page.getByTestId("plo-to-call")).toContainText("25% pot odds");
    await expect(frequency(page, "F")).toHaveText("33.3%");
    await expect(frequency(page, "C")).toHaveText("66.7%");
    await expect(action(page, "C")).toContainText("Call");
    await expect(play(page, "F")).toBeDisabled();
    await expect(follow(page, "F")).toHaveText("Hand over");
    await expect(play(page, "C")).toBeDisabled();
    await expect(follow(page, "C")).toHaveText("Showdown");
  });

  test("the strip's own cards play the line too: the seat to act, and a branch from an earlier seat", async ({ page }) => {
    await open(page);
    await expect(current(page)).toContainText("OOP");
    // The card of the seat to act lists what it can do; picking one plays it.
    await current(page).locator('[data-testid="plo-line-option"][data-code="X"]').click();
    await expect(page.getByTestId("plo-active")).toHaveText("IP");
    expect(riverLine(page)).toBe("X");
    await current(page).locator('[data-testid="plo-line-option"][data-code="R0.5"]').click();
    await expect(page.getByTestId("plo-active")).toHaveText("OOP");
    expect(riverLine(page)).toBe("X-R0.5");
    // An action that ends the hand has nothing below it, in the strip either.
    await expect(current(page).locator('[data-testid="plo-line-option"][data-code="C"]')).toBeDisabled();

    // Another option on an earlier card takes that action instead: OOP bets.
    await step(page, 1).locator('[data-testid="plo-line-option"][data-code="R0.5"]').click();
    await expect(page.getByTestId("plo-active")).toHaveText("IP");
    expect(riverLine(page)).toBe("R0.5");
    await expect(frequency(page, "F")).toHaveText("79.3%");
    // And the option a card shows as taken is the decision that followed it.
    await page.getByTestId("plo-back").click();
    expect(riverLine(page)).toBeNull();
  });

  test("the line strip goes back, and so does the browser", async ({ page }) => {
    await open(page, { url: `/solutions/plo?solve=${SOLVE}&river_actions=X-R0.5` });
    await expect(page.getByTestId("plo-active")).toHaveText("OOP");
    await expect(frequency(page, "C")).toHaveText("66.7%");

    // A card is the decision it records: IP's, where the bet was made.
    await goTo(page, 2);
    await expect(page.getByTestId("plo-active")).toHaveText("IP");
    expect(riverLine(page)).toBe("X");
    await expect(frequency(page, "X")).toHaveText("77.1%");

    await page.getByTestId("plo-back").click();
    await expect(page.getByTestId("plo-active")).toHaveText("OOP");
    expect(riverLine(page)).toBeNull();
    await expect(frequency(page, "X")).toHaveText("100.0%");
    await expect(page.getByTestId("plo-back")).toHaveCount(0);

    await page.goBack();
    await expect(page.getByTestId("plo-active")).toHaveText("IP");
    expect(riverLine(page)).toBe("X");
  });

  test("a decision is a link: the URL alone opens it, with the line named", async ({ page }) => {
    await open(page, { url: `/solutions/plo?solve=${SOLVE}&river_actions=R0.5` });
    await expect(page.getByTestId("plo-active")).toHaveText("IP");
    await expect(step(page, 1)).toContainText("OOP");
    await expect(taken(page, 1)).toContainText("Bet 0.5");
    await expect(frequency(page, "F")).toHaveText("79.3%");
    await expect(frequency(page, "C")).toHaveText("20.7%");
    await expect(page.locator('[data-testid="plo-report-seat"][data-position="IP"]')).toBeVisible();
  });

  test("a line the solve does not hold: the API's own sentence, and a way out", async ({ page }) => {
    await open(page, { url: `/solutions/plo?solve=${SOLVE}&river_actions=Q` });
    await expect(page.getByTestId("plo-spot-error")).toContainText(REFUSAL);
    await expect(page.getByTestId("plo-strategy")).toHaveCount(0);

    await page.getByRole("button", { name: "Back to the start" }).click();
    await expect(page.getByTestId("plo-active")).toHaveText("OOP");
    await expect(frequency(page, "X")).toHaveText("100.0%");
  });

  test("a solve that is not there opens the newest instead", async ({ page }) => {
    await open(page, { url: "/solutions/plo?solve=no_such_solve&river_actions=X" });
    await expect(page).toHaveURL(new RegExp(`/solutions/plo\\?solve=${SOLVE}$`));
    await expect(page.getByTestId("plo-active")).toHaveText("OOP");
  });
});

/* The range grouped by what its hands are on the board, and the filter that
   makes one group the strategy's subject. Every number is the fixture's, which
   is `engine spot`'s own output. */
const category = (page: Page, syntax: string) =>
  page.locator(`[data-testid="plo-category-row"][data-syntax="${syntax}"]`);
const filterBy = (page: Page, syntax: string) => category(page, syntax).getByTestId("plo-category-filter");
const expand = (page: Page, syntax: string) => category(page, syntax).getByTestId("plo-category-expand");
const chip = (page: Page) => page.getByTestId("plo-filter-chip");

test.describe("hand types and the filter", () => {
  test("the range by kind of hand: a row per made hand, and the kinds under it", async ({ page }, testInfo) => {
    await open(page);
    await expect(frequency(page, "X")).toHaveText("100.0%");
    // The hand types are the report's first view; a river has nothing to draw to.
    const table = page.getByTestId("plo-by-category");
    await expect(table).toBeVisible();
    if (!isPhone(testInfo)) {
      await expect(page.getByTestId("plo-report-tab-categories")).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("plo-report-tab-draws")).toHaveCount(0);
    }
    await expect(page.getByTestId("plo-by-draw")).toHaveCount(0);
    // On AhKd7c4s2d this range is the wheel and sets, strongest first.
    const rows = table.getByTestId("plo-category-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("Straight");
    await expect(rows.nth(0)).toContainText("22.2");
    await expect(rows.nth(1)).toContainText("Set");
    await expect(rows.nth(1)).toContainText("77.8");
    // A kind that has kinds of its own opens on its "+".
    await expect(category(page, "SETT")).toHaveCount(0);
    await expand(page, "SET").click();
    await expect(expand(page, "SET")).toHaveAttribute("aria-expanded", "true");
    await expect(category(page, "SETT")).toContainText("Top Set");
    await expect(category(page, "SETT")).toContainText("66.7");
    await expect(category(page, "SETM")).toContainText("Middle Set");
    await expect(category(page, "SETM")).toContainText("11.1");
    await expand(page, "SET").click();
    await expect(category(page, "SETT")).toHaveCount(0);
  });

  test("before the river the draws are a view of their own", async ({ page }, testInfo) => {
    await open(page, { flop: true });
    await expect(frequency(page, "X")).toHaveText("58.8%");
    await expect(category(page, "SET")).toContainText("18.9");
    await expect(category(page, "PAIR")).toContainText("77.5");
    if (!isPhone(testInfo)) await page.getByTestId("plo-report-tab-draws").click();
    const draws = page.getByTestId("plo-by-draw");
    await expect(draws.getByTestId("plo-category-row")).toHaveCount(4);
    await expect(category(page, ">FD")).toContainText("Flush Draw");
    await expect(category(page, ">FD")).toContainText("20.8");
    await expect(category(page, "ND")).toContainText("No Draw");
    await expand(page, ">SD").click();
    await expect(category(page, "=WRAP")).toContainText("Wrap");
    await expect(category(page, "=GS")).toContainText("Gutshot");
  });

  test("a row's filter narrows the strategy to that kind of hand, and is in the URL", async ({ page }, testInfo) => {
    const { api, calls } = await open(page, { url: `/solutions/plo?solve=${SOLVE}&river_actions=X-R0.5` });
    await expect(frequency(page, "F")).toHaveText("33.3%");
    await expect(frequency(page, "C")).toHaveText("66.7%");
    const asked = calls.length;

    // Sets alone: they fold more than the range does, and there are 21 of its 27 combos.
    await filterBy(page, "SET").click();
    await expect(filterBy(page, "SET")).toHaveAttribute("aria-pressed", "true");
    await expect(chip(page)).toHaveText("Set");
    expect(param(page, "filter")).toBe("SET");
    await expect(frequency(page, "F")).toHaveText("42.9%");
    await expect(frequency(page, "C")).toHaveText("57.1%");
    await expect(action(page, "F")).toContainText("9 combos");
    if (!isPhone(testInfo)) await expect(page.getByTestId("plo-combos")).toHaveText("Combos: 21 of 27");
    const folds = await hands(page, "F");
    await expect(folds.getByTestId("plo-hand-row")).toHaveCount(21);
    await expect(handsFooter(page, "F", "plo-hands-count")).toHaveText("21 of 21");
    // The report already held every kind's numbers and hands: nothing was asked.
    expect(calls.length).toBe(asked);

    // A kind under it, from its own row: middle set only ever folds here.
    await expand(page, "SET").click();
    await filterBy(page, "SETM").click();
    await expect(chip(page)).toHaveText("Set: Middle Set");
    expect(param(page, "filter")).toBe("SETM");
    await expect(frequency(page, "F")).toHaveText("100.0%");
    await expect(frequency(page, "C")).toHaveText("0.0%");
    const calls_ = await hands(page, "C");
    await expect(calls_.getByTestId("plo-hands-none")).toHaveText("No Set: Middle Set takes this action here.");

    // The same button takes it off again, and so does the chip's.
    await filterBy(page, "SETM").click();
    await expect(chip(page)).toHaveCount(0);
    expect(param(page, "filter")).toBeNull();
    await expect(frequency(page, "F")).toHaveText("33.3%");
    await filterBy(page, "STR").click();
    await expect(frequency(page, "C")).toHaveText("100.0%");
    await page.getByTestId("plo-filter-clear").click();
    await expect(chip(page)).toHaveCount(0);
    await expect(frequency(page, "C")).toHaveText("66.7%");
    expect(api.unhandled).toEqual([]);
  });

  test("the search box finds a kind of hand by name", async ({ page }) => {
    await open(page, { flop: true });
    await expect(frequency(page, "X")).toHaveText("58.8%");
    const input = page.getByTestId("plo-filter-input");
    await input.click();
    // Everything the range holds here, made hands then draws.
    const options = page.getByTestId("plo-filter-option");
    await expect(options.first()).toContainText("Set");
    await expect(page.locator('[data-testid="plo-filter-option"][data-syntax=">FD"]')).toContainText("20.8%");

    await input.fill("nut flush");
    await expect(options).toHaveCount(1);
    await expect(options.first()).toHaveText(/Flush Draw: Nut Flush Draw\s*9\.4%/);
    await input.press("Enter");
    await expect(chip(page)).toHaveText("Flush Draw: Nut Flush Draw");
    expect(param(page, "filter")).toBe("=NFD");
    await expect(frequency(page, "X")).toHaveText("33.6%");
    await expect(frequency(page, "R5.63")).toHaveText("66.4%");
    // A kind's list is its fifty best hands an action; the count says of how many.
    await expect(handsFooter(page, "X", "plo-hands-count")).toHaveText("50 of 1,403");
    await expect(page.getByTestId("plo-hands-more")).toHaveCount(0);

    await input.fill("zzz");
    await expect(page.getByTestId("plo-filter-none")).toBeVisible();
    await input.press("Escape");
    await expect(page.getByTestId("plo-filter-options")).toHaveCount(0);
    await expect(chip(page)).toHaveText("Flush Draw: Nut Flush Draw");
  });

  test("a filter stays on down the line, and says where the range holds none of it", async ({ page }) => {
    await open(page, { url: `/solutions/plo?solve=${SOLVE}&filter=STR` });
    // A filtered decision is a link: it opens filtered.
    await expect(chip(page)).toHaveText("Straight");
    await expect(frequency(page, "X")).toHaveText("100.0%");
    await expect(action(page, "X")).toContainText("6 combos");

    // OOP checks; IP's straights always bet, where its range mostly checks.
    await play(page, "X").click();
    await expect(page.getByTestId("plo-active")).toHaveText("IP");
    expect(param(page, "filter")).toBe("STR");
    await expect(chip(page)).toHaveText("Straight");
    await expect(frequency(page, "X")).toHaveText("0.0%");
    await expect(frequency(page, "R0.5")).toHaveText("100.0%");

    // IP has no top set here: the filter stays, marked, and nothing is listed.
    await page.goto(`/solutions/plo?solve=${SOLVE}&river_actions=X&filter=SETT`);
    await expect(chip(page)).toHaveAttribute("data-syntax", "SETT");
    await expect(frequency(page, "X")).toHaveText("0.0%");
    await expect(frequency(page, "R0.5")).toHaveText("0.0%");
    await expect((await hands(page, "R0.5")).getByTestId("plo-hands-none")).toBeVisible();
    // A value that is not a filter is not kept.
    await page.goto(`/solutions/plo?solve=${SOLVE}&filter=<script>`);
    await expect(frequency(page, "X")).toHaveText("100.0%");
    await expect(chip(page)).toHaveCount(0);
  });

  test("a solve from before hand types says so, and has nothing to filter by", async ({ page }, testInfo) => {
    await open(page, { noCategories: true, url: `/solutions/plo?solve=${SOLVE}&filter=SET` });
    // The filter in the link is not applied: the whole range is shown.
    await expect(frequency(page, "X")).toHaveText("100.0%");
    await expect(action(page, "X")).toContainText("27 combos");
    await expect(chip(page)).toHaveCount(0);
    await expect(page.getByTestId("plo-filter-input")).toBeDisabled();
    await expect(page.getByTestId("plo-filter-input")).toHaveAttribute("title", /before it grouped hands/);
    await expect(page.getByTestId("plo-by-category")).toHaveCount(0);
    await expect(page.getByTestId("plo-card-row")).toHaveCount(13);
    if (!isPhone(testInfo)) {
      await expect(page.getByTestId("plo-report-tab-categories")).toHaveCount(0);
      await expect(page.getByTestId("plo-no-categories")).toBeVisible();
    }
  });
});

test.describe("a solved turn", () => {
  test("opens on the turn, on its four cards", async ({ page }) => {
    const { api } = await open(page, { turn: true });

    await expect(page).toHaveURL(new RegExp(`/solutions/plo\\?solve=${TURN_SOLVE}$`));
    await expect(page.getByTestId("plo-solve-name")).toHaveText("AK74 turn");
    await expect(page.getByTestId("plo-board")).toHaveAttribute("aria-label", `Board ${TURN_BOARD}`);
    await expect(page.getByTestId("plo-board").locator("> *")).toHaveCount(4);
    // The line starts where the solve does.
    await expect(step(page, 0)).toContainText("TURN");
    await expect(page.getByTestId("plo-active")).toHaveText("BB");
    await expect(frequency(page, "X")).toHaveText("66.8%");
    await expect(frequency(page, "R10")).toHaveText("33.2%");
    // Nothing here ends the street yet: both actions lead to the other seat.
    await expect(follow(page, "X")).toHaveText("Play this");
    await expect(page.getByTestId("plo-deal")).toHaveCount(0);
    expect(api.unhandled).toEqual([]);
  });

  test("an action that ends the turn deals the river: pick a card, and the river is that card's", async ({ page }) => {
    const { calls } = await open(page, { turn: true });
    await play(page, "X").click();
    await expect(page.getByTestId("plo-active")).toHaveText("BTN");
    await expect(frequency(page, "X")).toHaveText("21.4%");
    // Checking behind ends the turn. That is not the end of the line: a card comes.
    await expect(play(page, "X")).toBeEnabled();
    await expect(follow(page, "X")).toHaveText("Deal the river");
    await expect(follow(page, "R10")).toHaveText("Play this");

    await play(page, "X").click();
    const deal = page.getByTestId("plo-deal");
    await expect(deal).toContainText("Deal the river");
    await expect(deal).toContainText("BTN checks, and the betting is over.");
    // The strip ends on the card still to pick.
    await expect(current(page)).toContainText("RIVER");
    // No decision is on screen, and none was asked for: the line has no card yet.
    await expect(page.getByTestId("plo-strategy")).toHaveCount(0);
    await expect(page.getByTestId("plo-report")).toHaveCount(0);
    await expect(page.getByTestId("plo-spot-error")).toHaveCount(0);
    expect(param(page, "turn_actions")).toBe("X-X");
    expect(param(page, "board")).toBeNull();
    const askedOf = (turnLine: string, board: string) =>
      calls.filter((c) => (c.body?.turn_actions ?? c.query.turn_actions) === turnLine && (c.body?.board ?? c.query.board) === board);
    expect(askedOf("X-X", "")).toEqual([]);

    // The whole deck, with the board's four cards already out.
    await expect(deal.getByRole("button")).toHaveCount(52);
    await expect(deal.locator('button[aria-pressed="true"]')).toHaveCount(4);
    await dealCard(page, "Ah").click();
    await expect(deal).toBeVisible();
    expect(param(page, "board")).toBeNull();

    // The card goes on the end of the board, in the request and in the URL.
    await dealCard(page, "2h").click();
    await expect(page.getByTestId("plo-active")).toHaveText("BB");
    expect(param(page, "board")).toBe(`${TURN_BOARD}2h`);
    expect(riverLine(page)).toBeNull();
    // The solve's own board stays the root's; the dealt card is the line's.
    await expect(page.getByTestId("plo-board")).toHaveAttribute("aria-label", `Board ${TURN_BOARD}`);
    await expect(page.getByTestId("plo-board-dealt")).toHaveCount(1);
    await expect(page.getByTestId("plo-deal")).toHaveCount(0);
    await expect(frequency(page, "X")).toHaveText("100.0%");
    // The line: two checks, then the card, then the seat to act on it.
    await expect(step(page, 1)).toContainText("BB");
    await expect(step(page, 2)).toContainText("BTN");
    await expect(taken(page, 2)).toContainText("Check");
    await expect(step(page, 3)).toHaveAttribute("data-card", "2h");
    await expect(step(page, 3)).toContainText("RIVER");
    await expect(current(page)).toContainText("BB");
    expect(askedOf("X-X", `${TURN_BOARD}2h`).length).toBeGreaterThan(0);

    // And down the river, which ends in a showdown as any river does.
    await play(page, "X").click();
    await expect(page.getByTestId("plo-active")).toHaveText("BTN");
    expect(riverLine(page)).toBe("X");
    await expect(follow(page, "X")).toHaveText("Showdown");
    await expect(play(page, "X")).toBeDisabled();
    const next = calls.filter((c) => c.path.endsWith("/api/plo/next-actions")).at(-1);
    expect(next?.query).toEqual({
      solve: TURN_SOLVE,
      flop_actions: "",
      turn_actions: "X-X",
      river_actions: "X",
      board: `${TURN_BOARD}2h`,
    });
  });

  test("back from a river is the choice of its card, and another card is another river", async ({ page }) => {
    await open(page, { turn: true, url: `/solutions/plo?solve=${TURN_SOLVE}&turn_actions=X-X&board=${TURN_BOARD}2h` });
    await expect(page.getByTestId("plo-active")).toHaveText("BB");
    await expect(frequency(page, "X")).toHaveText("100.0%");

    await page.getByTestId("plo-back").click();
    await expect(page.getByTestId("plo-deal")).toBeVisible();
    expect(param(page, "board")).toBeNull();
    expect(param(page, "turn_actions")).toBe("X-X");
    await expect(page.getByTestId("plo-board-dealt")).toHaveCount(0);

    // An ace pairs the board: a different river, played differently.
    await dealCard(page, "Ad").click();
    await expect(frequency(page, "X")).toHaveText("3.3%");
    await expect(frequency(page, "R10")).toHaveText("96.7%");
    await expect(step(page, 3)).toHaveAttribute("data-card", "Ad");

    // The dealt card is the way back to picking it...
    await goTo(page, 3);
    await expect(page.getByTestId("plo-deal")).toBeVisible();
    expect(param(page, "board")).toBeNull();
    // ...and the card before it is a turn decision, with no card in sight.
    await goTo(page, 2);
    await expect(page.getByTestId("plo-active")).toHaveText("BTN");
    expect(param(page, "turn_actions")).toBe("X");
    expect(param(page, "board")).toBeNull();
    await expect(frequency(page, "R10")).toHaveText("78.6%");
  });

  test("a river decision is a link: the line names the turn's actions and the card", async ({ page }) => {
    await open(page, { turn: true, url: `/solutions/plo?solve=${TURN_SOLVE}&turn_actions=R10-C&board=${TURN_BOARD}2h` });
    await expect(page.getByTestId("plo-active")).toHaveText("BB");
    await expect(page.getByTestId("plo-pot")).toContainText("40 bb");
    await expect(taken(page, 1)).toContainText("Bet 10");
    await expect(step(page, 2)).toContainText("BTN");
    await expect(taken(page, 2)).toContainText("Call");
    await expect(step(page, 3)).toHaveAttribute("data-card", "2h");
    await expect(frequency(page, "X")).toHaveText("100.0%");
  });

  test("a link to a line waiting for its card opens the picker, and asks for no decision that is not there", async ({ page }) => {
    const { calls } = await open(page, { turn: true, url: `/solutions/plo?solve=${TURN_SOLVE}&turn_actions=X-X` });
    await expect(page.getByTestId("plo-deal")).toBeVisible();
    await expect(page.getByTestId("plo-spot-error")).toHaveCount(0);
    // The two decisions before it were read, to name the line; the line itself was not.
    const asked = calls.filter((c) => !c.path.endsWith("/api/plo/solves"));
    expect(asked.map((c) => c.query.turn_actions).sort()).toEqual(["", "X"]);
  });

  test("a turn line that never ended the turn has no river: the API's sentence, and a way out", async ({ page }) => {
    await open(page, { turn: true, url: `/solutions/plo?solve=${TURN_SOLVE}&turn_actions=X&board=${TURN_BOARD}2h` });
    await expect(page.getByTestId("plo-spot-error")).toContainText(TURN_REFUSAL);
    await page.getByRole("button", { name: "Back to the start" }).click();
    await expect(page.getByTestId("plo-active")).toHaveText("BB");
    await expect(frequency(page, "X")).toHaveText("66.8%");
  });

  test("the card picker fits a phone", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 760 });
    await open(page, { turn: true, url: `/solutions/plo?solve=${TURN_SOLVE}&turn_actions=X-X` });
    await expect(page.getByTestId("plo-deal")).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await dealCard(page, "2h").click();
    await expect(page.getByTestId("plo-active")).toHaveText("BB");
  });
});

test.describe("a solved flop", () => {
  test("opens on the flop, says it was sampled, and prints its groups' EVs as such", async ({ page }) => {
    const { api } = await open(page, { flop: true });

    await expect(page).toHaveURL(new RegExp(`/solutions/plo\\?solve=${FLOP_SOLVE}$`));
    await expect(page.getByTestId("plo-solve-name")).toHaveText("K94 flop");
    await expect(page.getByTestId("plo-board")).toHaveAttribute("aria-label", `Board ${FLOP_BOARD}`);
    await expect(page.getByTestId("plo-board").locator("> *")).toHaveCount(3);
    await expect(step(page, 0)).toContainText("FLOP");
    await expect(page.getByTestId("plo-active")).toHaveText("BB");
    await expect(frequency(page, "X")).toHaveText("58.8%");
    await expect(frequency(page, "R5.63")).toHaveText("41.2%");

    // Sampled deals over groups of hands: said once, and no accuracy claimed.
    await expect(page.getByTestId("plo-sampled")).toContainText("2 million sampled deals");
    await expect(page.getByTestId("plo-sampled")).toHaveAttribute("title", /accuracy is not measured/);
    await expect(page.getByTestId("plo-accuracy")).toHaveCount(0);
    await expect(page.getByTestId("plo-stopped-early")).toHaveCount(0);
    // The hands are listed by EV, and the page says whose EV that is: the
    // hand's group's, averaged over the sampled deals.
    const checks = await hands(page, "X");
    await expect(checks.getByTestId("plo-hand-row")).toHaveCount(200);
    await expect(headings(checks)).toHaveText(["Hand", "Freq %", "EV bb", "EV Diff bb", "Weight"]);
    await expect(page.getByTestId("plo-ev-grouped")).toContainText("average of the hand's group");
    // More of them than the page was sent: the count says so, and offers the rest.
    await expect(handsFooter(page, "X", "plo-hands-count")).toHaveText("200 of 14,761");
    await expect(handsFooter(page, "X", "plo-hands-more")).toHaveText("Show 1,000");
    // Both seats have an EV, and they share the 7.5bb pot.
    const seats = page.getByTestId("plo-report-seat");
    await expect(seats).toHaveCount(2);
    // By position: "bb EV" is in every seat's text, and a text filter ignores case.
    await expect(page.locator('[data-testid="plo-report-seat"][data-position="BB"]').getByTestId("plo-report-ev"))
      .toContainText("3.86");
    await expect(page.locator('[data-testid="plo-report-seat"][data-position="BTN"]').getByTestId("plo-report-ev"))
      .toContainText("3.64");
    expect(api.unhandled).toEqual([]);
  });

  test("the first deal of a turn waits while the solver works it out, then shows it", async ({ page }) => {
    const { calls, api } = await open(page, { flop: true });
    await play(page, "X").click();
    await expect(page.getByTestId("plo-active")).toHaveText("BTN");
    await expect(follow(page, "X")).toHaveText("Deal the turn");
    await play(page, "X").click();
    const deal = page.getByTestId("plo-deal");
    await expect(deal).toContainText("Deal the turn");
    await expect(deal.locator('button[aria-pressed="true"]')).toHaveCount(3);
    await dealCard(page, "2s").click();

    // The API says the street is being worked out; the page says so and waits.
    const pending = page.getByTestId("plo-pending");
    await expect(pending).toContainText("The solver is working out the turn after this card.");
    await expect(page.getByTestId("plo-strategy")).toHaveCount(0);
    await expect(page.getByTestId("plo-spot-error")).toHaveCount(0);
    expect(param(page, "board")).toBe(`${FLOP_BOARD}2s`);

    // And asks again until it is up, then reads like any decision.
    await expect(page.getByTestId("plo-active")).toHaveText("BB");
    await expect(pending).toHaveCount(0);
    await expect(frequency(page, "X")).toHaveText("61.5%");
    await expect(step(page, 3)).toHaveAttribute("data-card", "2s");
    await expect(step(page, 3)).toContainText("TURN");
    const asked = calls.filter(
      (c) => c.path.endsWith("/api/plo/next-actions") && c.query.board === `${FLOP_BOARD}2s` && c.query.turn_actions === ""
    );
    expect(asked.length).toBeGreaterThanOrEqual(2);
    expect(asked[0].query).toEqual({
      solve: FLOP_SOLVE,
      flop_actions: "X-X",
      turn_actions: "",
      river_actions: "",
      board: `${FLOP_BOARD}2s`,
    });
    expect(api.unhandled).toEqual([]);
  });

  test("a river after a dealt turn is worked out the same way", async ({ page }) => {
    await open(page, {
      flop: true,
      url: `/solutions/plo?solve=${FLOP_SOLVE}&flop_actions=X-X&turn_actions=X&board=${FLOP_BOARD}2s`,
    });
    // The turn was asked for once already by the link: still pending, then up.
    await expect(page.getByTestId("plo-active")).toHaveText("BTN");
    await play(page, "X").click();
    await dealCard(page, "7d").click();
    await expect(page.getByTestId("plo-pending")).toContainText("working out the river");
    await expect(page.getByTestId("plo-active")).toHaveText("BB");
    expect(param(page, "board")).toBe(`${FLOP_BOARD}2s7d`);
    await expect(frequency(page, "X")).toHaveText("70.7%");
    // Too few of this small solve's deals reached the river for an EV: the
    // page lists the hands by how often they act and prints no number.
    const checks = await hands(page, "X");
    await expect(headings(checks)).toHaveText(["Hand", "Freq %", "Weight"]);
    await expect(page.getByTestId("plo-ev-grouped")).toHaveCount(0);
    await expect(page.getByTestId("plo-report-ev")).toHaveCount(0);
    await play(page, "X").click();
    await expect(page.getByTestId("plo-active")).toHaveText("BTN");
    await expect(frequency(page, "R5.63")).toHaveText("91.4%");
  });

  test("a street that never comes up stops being asked for, and can be asked again", async ({ page }) => {
    await page.clock.install();
    const { calls } = await open(page, {
      flop: true,
      pendingAsks: 1_000_000,
      url: `/solutions/plo?solve=${FLOP_SOLVE}&flop_actions=X-X&board=${FLOP_BOARD}2s`,
    });
    await expect(page.getByTestId("plo-pending")).toContainText("working out the turn");
    // Past the give-up time the page stops asking, says so, and offers to ask again.
    await page.clock.runFor(4 * 60_000);
    await expect(page.getByTestId("plo-pending")).toContainText("taking longer than it should");
    const before = calls.length;
    await page.clock.runFor(60_000);
    expect(calls.length).toBe(before);
    await page.getByTestId("plo-pending-retry").click();
    await expect(page.getByTestId("plo-pending")).toContainText("working out the turn");
    await expect.poll(() => calls.length).toBeGreaterThan(before);
  });
});

test.describe("a solve queued from the Solver", () => {
  /** The row api/plo/solves returns for a published job: the artifact's own
   *  metadata under the job's id, with the name its author typed. */
  const { size_bytes: _localOnly, ...base } = fixture.solves.solves[0] as Record<string, unknown>;
  void _localOnly;
  const published = (extra: Record<string, unknown> = {}) => ({
    ...base,
    label: "BTN vs BB, river",
    source: "solver",
    target_exploitable_pct: 0.2,
    converged: true,
    ...extra,
  });

  test("is headed by the name its author gave it, and reads like any other", async ({ page }) => {
    await open(page, { solves: [published()] });
    await expect(page.getByTestId("plo-solve-name")).toHaveText("BTN vs BB, river");
    await expect(page.getByTestId("plo-stopped-early")).toHaveCount(0);
    await expect(page.getByTestId("plo-active")).toHaveText("OOP");
    await expect(frequency(page, "X")).toHaveText("100.0%");
  });

  test("several are told apart by name, never by a job id", async ({ page }) => {
    const other = "3f2c1d7e-8a4b-4c6d-9e0f-1a2b3c4d5e6f";
    await open(page, { solves: [published(), published({ id: other, label: null })] });
    const options = page.getByTestId("plo-solve-picker").locator("option");
    await expect(options).toHaveText(["AhKd7c4s2d - BTN vs BB, river", "AhKd7c4s2d - Custom solve"]);
    await page.getByTestId("plo-solve-picker").selectOption(other);
    await expect(page).toHaveURL(new RegExp(`/solutions/plo\\?solve=${other}$`));
    // No name was given, so it is headed the way the list names it.
    await expect(page.getByTestId("plo-solve-name")).toHaveCount(0);
    await expect(page.getByTestId("plo-solve").getByRole("heading")).toHaveText("Custom solve");
  });

  test("one that ran out of time is shown, and labelled with what it was aiming for", async ({ page }) => {
    await open(page, { solves: [published({ converged: false, exploitable_pct_pot: 0.47 })] });
    await expect(page.getByTestId("plo-stopped-early")).toContainText("Stopped early");
    await expect(page.getByTestId("plo-stopped-early")).toContainText("target 0.2%");
    await expect(page.getByTestId("plo-stopped-early")).toHaveAttribute(
      "title",
      /Stopped early: the target was 0\.2% of the pot\./
    );
    await expect(page.getByTestId("plo-accuracy")).toContainText("0.47% of pot");
    // Still the solver's strategy, still readable.
    await expect(frequency(page, "X")).toHaveText("100.0%");
  });
});

test("the requests are GTO Wizard's, with `solve` where theirs has gametype and depth", async ({ page }) => {
  const { calls } = await open(page, { url: `/solutions/plo?solve=${SOLVE}&river_actions=X` });
  await expect(frequency(page, "X")).toHaveText("77.1%");
  await expect(page.getByTestId("plo-report")).toBeVisible();

  const last = (suffix: string) => calls.filter((c) => c.path.endsWith(suffix)).at(-1);

  const next = last("/api/plo/next-actions");
  expect(next?.method).toBe("GET");
  expect(next?.query).toEqual({ solve: SOLVE, flop_actions: "", turn_actions: "", river_actions: "X", board: "" });

  const solution = last("/api/plo/solutions");
  expect(solution?.method).toBe("POST");
  expect(solution?.body).toEqual({
    solve: SOLVE,
    flop_actions: "",
    turn_actions: "",
    river_actions: "X",
    board: "",
    limit: 200,
    weight_from: 0.01,
    show_zero_action_combos: false,
  });

  const players = last("/api/plo/solutions/players");
  expect(players?.method).toBe("POST");
  expect(players?.body).toMatchObject({ solve: SOLVE, river_actions: "X", acting_player_only: true });

  // The tree is asked once per decision on the line: the root, then here.
  const asked = calls.filter((c) => c.path.endsWith("/api/plo/next-actions")).map((c) => c.query.river_actions);
  expect(asked.sort()).toEqual(["", "X"]);
});

test("fits a phone: nothing scrolls sideways", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  await open(page, { url: `/solutions/plo?solve=${SOLVE}&river_actions=X-R0.5` });
  await expect(frequency(page, "C")).toHaveText("66.7%");
  await expect(page.getByTestId("plo-report")).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test.describe("the dashboard", () => {
  test.beforeEach(({}, testInfo) => {
    test.skip(isPhone(testInfo), "the dashboard is the desktop layout");
  });

  const overflow = (page: Page) =>
    page.evaluate(() => {
      const de = document.documentElement;
      return { x: de.scrollWidth - de.clientWidth, y: de.scrollHeight - de.clientHeight };
    });

  test("fits the window at any size: the page never scrolls, the lists do", async ({ page }) => {
    await open(page, { flop: true });
    await expect(page.getByTestId("plo-page")).toHaveAttribute("data-layout", "dashboard");
    const checks = await hands(page, "X");
    await expect(checks.getByTestId("plo-hand-row")).toHaveCount(200);
    await expect(page.getByTestId("plo-report")).toBeVisible();
    await expect(page.getByTestId("plo-table")).toBeVisible();

    for (const size of [
      { width: 1280, height: 800 },
      { width: 2000, height: 994 },
      { width: 1024, height: 700 },
      // A little shorter with the width unchanged: a bookmarks bar appearing.
      { width: 1024, height: 660 },
    ]) {
      await page.setViewportSize(size);
      await expect.poll(() => overflow(page), { message: `scrolls at ${size.width}x${size.height}` }).toEqual({ x: 0, y: 0 });
    }

    // Two hundred hands do not fit a column, and it is the column that scrolls.
    const scrolls = await checks.evaluate((el) => el.scrollHeight - el.clientHeight);
    expect(scrolls).toBeGreaterThan(0);
  });

  test("every state of a line fits too: a card to pick, a street being worked out, a line that is not there", async ({ page }) => {
    await open(page, { flop: true, url: `/solutions/plo?solve=${FLOP_SOLVE}&flop_actions=X-X` });
    await expect(page.getByTestId("plo-deal")).toBeVisible();
    // The table is drawn from the decision before, with the check that ended it.
    await expect(page.getByTestId("plo-table")).toContainText("Pot 7.5 bb");
    expect(await overflow(page)).toEqual({ x: 0, y: 0 });

    await dealCard(page, "2s").click();
    await expect(page.getByTestId("plo-pending")).toBeVisible();
    expect(await overflow(page)).toEqual({ x: 0, y: 0 });
    await expect(page.getByTestId("plo-active")).toHaveText("BB");
    expect(await overflow(page)).toEqual({ x: 0, y: 0 });

    await page.goto(`/solutions/plo?solve=${FLOP_SOLVE}&flop_actions=Q`);
    await expect(page.getByTestId("plo-spot-error")).toBeVisible();
    expect(await overflow(page)).toEqual({ x: 0, y: 0 });
  });

  test("the table shows the spot: both seats, what is in front of them, the pot and the board", async ({ page }) => {
    await open(page, { url: `/solutions/plo?solve=${SOLVE}&river_actions=X-R0.5` });
    await expect(frequency(page, "C")).toHaveText("66.7%");
    const table = page.getByTestId("plo-table");
    await expect(table).toContainText("OOP");
    await expect(table).toContainText("IP");
    // IP bet half the pot: 0.5 in front of it, 2.5 behind, and 1.5 in all.
    await expect(table).toContainText("0.5 bb");
    await expect(table).toContainText("2.5 bb");
    await expect(table).toContainText("Pot 1.5 bb");
    await expect(table.getByLabel("Board Ah Kd 7c 4s 2d")).toBeVisible();
  });
});

test("the old address still opens a spot: /plo redirects, with the line it named", async ({ page }) => {
  await open(page, { url: `/plo?solve=${SOLVE}&river_actions=X` });
  await expect(page).toHaveURL(new RegExp(`/solutions/plo\\?solve=${SOLVE}&river_actions=X$`));
  await expect(page.getByTestId("plo-active")).toHaveText("IP");
  await expect(frequency(page, "X")).toHaveText("77.1%");
});

test("Hold'em is one click away, and the navbar keeps Solutions lit", async ({ page }) => {
  await open(page);
  await expect(frequency(page, "X")).toHaveText("100.0%");
  await expect(page.getByTestId("plo-to-holdem")).toHaveAttribute("href", "/solutions");
  await expect(
    page.getByRole("group", { name: "Tools" }).getByRole("button", { name: "Solutions", exact: true })
  ).toHaveAttribute("aria-current", "page");
});
