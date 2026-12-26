import { test, expect, type Page, type Route, type TestInfo } from "@playwright/test";
import { stubSolverApi, type ApiStub } from "./fixtures/api";
import { closeSolutionBox, openSolutionBox } from "./fixtures/solutionBox";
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
 * A spot may also hold "range": the whole range of the seat to act, which the
 * typed search runs over in the page. The river fixture has one for every
 * decision and the turn fixture for its turn decisions, as the worker
 * publishes them; where there is none the stub answers 404 as the API does.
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

type Spot = { next_actions: unknown; solution: unknown; players: unknown; range?: unknown };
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
  calls: {
    method: string;
    path: string;
    query: Record<string, string>;
    body: Record<string, unknown> | null;
    /** When the request reached the stub, in milliseconds. */
    at: number;
  }[];
  /** With `held`: let the held strategy and range report go, and hold the
   *  next decision's again. */
  release: () => void;
  hold: () => void;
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
    /** What a 202 names as `retry_after_ms`, by the round of asks it answers
     *  (the page asks for a decision's documents together; a round is one
     *  such set). Default 100, which the page raises to its own least wait. */
    retryAfterMs?: (round: number) => number;
    /** Serve range reports as an engine from before hand categories wrote
     *  them: without `hand_categories` and `draw_categories`. Such an engine
     *  has no whole-range document either. */
    noCategories?: boolean;
    /** Serve no whole range: a solve published before the typed search. */
    noRange?: boolean;
    /** Serve the solve as the engine before the typed search published it: no
     *  whole range, and the draws named in that engine's codes (`>FD`, `ND`). */
    oldCodes?: boolean;
    /** Hold a decision's strategy and range report back until the spec lets
     *  them go (`release`), so what the page draws while they are on the way
     *  can be looked at. Held, not delayed: a fixed delay is a race against
     *  however long the page takes to boot on the machine running it. */
    held?: boolean;
  } = {}
): Promise<PloStub> {
  const {
    url = "/solutions/plo",
    signedIn = true,
    solves = "ok",
    turn = false,
    flop = false,
    pendingAsks = 3,
    retryAfterMs = () => 100,
    noCategories = false,
    noRange = false,
    oldCodes = false,
    held = false,
  } = opts;
  let letGo = () => {};
  let gate: Promise<void> | null = null;
  const hold = () => {
    gate = new Promise<void>((done) => (letGo = done));
  };
  if (held) hold();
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
    calls.push({
      method: request.method(),
      path: pathname,
      query: Object.fromEntries(searchParams),
      body,
      at: Date.now(),
    });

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
              retry_after_ms: retryAfterMs(Math.ceil(asked / 3)),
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
    if (gate) await gate;
    if (pathname.endsWith("/api/plo/solutions")) return route.fulfill({ json: spot.solution });
    if (pathname.endsWith("/api/plo/solutions/range")) {
      return spot.range && !noRange && !noCategories && !oldCodes
        ? route.fulfill({ json: spot.range })
        : route.fulfill({
            status: 404,
            json: { error: "this decision was published without its whole range", code: "range_unpublished" },
          });
    }
    if (pathname.endsWith("/api/plo/solutions/players")) {
      if (oldCodes) {
        const old: Record<string, string> = { FD: ">FD", NFD1: "=NFD", SD: ">SD", "!(FD,SD)": "ND" };
        const text = JSON.stringify(spot.players).replace(
          /"filter_syntax":"([^"]+)"/g,
          (whole, code: string) => (old[code] ? `"filter_syntax":"${old[code]}"` : whole)
        );
        return route.fulfill({ contentType: "application/json", body: text });
      }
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
  return { api, calls, release: () => letGo(), hold };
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
/** The column headings of a hands list, narrow-column ones included: each is
 *  a button that sorts by its column, and its name is the column's. */
const headings = (list: ReturnType<Page["locator"]>) => list.locator('[role="columnheader"] [data-testid="plo-sort"]');
/** The solve's details (ranges, how it was solved): behind the box's "i" on
 *  the panel, and in the drawer the box opens on a phone. */
const openDetails = async (page: Page) => {
  const box = page.getByTestId("plo-solve");
  if ((await box.getAttribute("data-layout")) === "card") await openSolutionBox(page);
  else await box.getByRole("button", { name: "Solution info" }).click();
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
    // How good the solve is, on the page: a badge on the panel, and on a
    // phone the card's one line of fact, with the badge in its drawer.
    if (isPhone(testInfo)) {
      await expect(page.getByTestId("solution-box-note")).toContainText("% of pot");
      await openSolutionBox(page);
    }
    await expect(page.getByTestId("plo-accuracy")).toContainText("% of pot");
    await closeSolutionBox(page);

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
    // And a card is the way back to its own decision: the strip has no Back.
    await goTo(page, 1);
    await expect(page.getByTestId("plo-active")).toHaveText("OOP");
    expect(riverLine(page)).toBeNull();
    await expect(page.getByTestId("plo-back")).toHaveCount(0);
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

    await goTo(page, 1);
    await expect(page.getByTestId("plo-active")).toHaveText("OOP");
    expect(riverLine(page)).toBeNull();
    await expect(frequency(page, "X")).toHaveText("100.0%");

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

/* The range grouped by what its hands are on the board, and the search that
   makes some of its hands the strategy's subject: a kind of hand from a row or
   the list, or anything typed in the hand search's language. Every number is
   the fixture's, which is `engine spot`'s own output. */
const category = (page: Page, syntax: string) =>
  page.locator(`[data-testid="plo-category-row"][data-syntax="${syntax}"]`);
const filterBy = (page: Page, syntax: string) => category(page, syntax).getByTestId("plo-category-filter");
const expand = (page: Page, syntax: string) => category(page, syntax).getByTestId("plo-category-expand");
/** The name of the kind of hand the search is, when it is exactly one. */
const chip = (page: Page) => page.getByTestId("plo-filter-chip");
const searchBox = (page: Page) => page.getByTestId("plo-filter-input");
/** What the box has to say about the search: that it cannot be read, or that
 *  it cannot be run here. */
const problem = (page: Page) => page.getByTestId("plo-filter-problem");
const rangeAsks = (calls: PloStub["calls"]) => calls.filter((c) => c.path.endsWith("/api/plo/solutions/range"));

test.describe("hand types and the search", () => {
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
    // Each row's syntax is a search the box reads: a flush draw is FD, no draw
    // is "neither a flush draw nor a straight draw".
    await expect(category(page, "FD")).toContainText("Flush Draw");
    await expect(category(page, "FD")).toContainText("20.8");
    await expect(category(page, "!(FD,SD)")).toContainText("No Draw");
    await expand(page, "SD").click();
    await expect(category(page, "WRAP")).toContainText("Wrap");
    await expect(category(page, "GS")).toContainText("Gutshot");
  });

  test("a row's filter narrows the strategy to that kind of hand, and is in the URL", async ({ page }) => {
    const { api, calls } = await open(page, { url: `/solutions/plo?solve=${SOLVE}&river_actions=X-R0.5` });
    await expect(frequency(page, "F")).toHaveText("33.3%");
    await expect(frequency(page, "C")).toHaveText("66.7%");
    // Nothing has asked for the whole range: no search is on.
    expect(rangeAsks(calls)).toEqual([]);
    const asked = calls.length;

    // Sets alone: they fold more than the range does, and there are 21 of its 27 combos.
    await filterBy(page, "SET").click();
    await expect(filterBy(page, "SET")).toHaveAttribute("aria-pressed", "true");
    await expect(chip(page)).toHaveText("Set");
    await expect(searchBox(page)).toHaveValue("SET");
    expect(param(page, "filter")).toBe("SET");
    await expect(frequency(page, "F")).toHaveText("42.9%");
    await expect(frequency(page, "C")).toHaveText("57.1%");
    await expect(action(page, "F")).toContainText("9 combos");
    await expect(page.getByTestId("plo-combos")).toHaveText("Combos: 77.8% (21 / 27)");
    const folds = await hands(page, "F");
    await expect(folds.getByTestId("plo-hand-row")).toHaveCount(21);
    await expect(handsFooter(page, "F", "plo-hands-count")).toHaveText("21 of 21");
    // One request, for the whole range of the seat to act, which every search
    // at this decision then runs over in the page.
    expect(calls.length).toBe(asked + 1);
    expect(rangeAsks(calls).map((c) => c.body)).toEqual([
      { solve: SOLVE, flop_actions: "", turn_actions: "", river_actions: "X-R0.5", board: "" },
    ]);

    // A kind under it, from its own row: middle set only ever folds here.
    await expand(page, "SET").click();
    await filterBy(page, "SETM").click();
    await expect(chip(page)).toHaveText("Set: Middle Set");
    expect(param(page, "filter")).toBe("SETM");
    await expect(frequency(page, "F")).toHaveText("100.0%");
    await expect(frequency(page, "C")).toHaveText("0.0%");
    const calls_ = await hands(page, "C");
    await expect(calls_.getByTestId("plo-hands-none")).toHaveText("No Set: Middle Set takes this action here.");

    // The same button takes it off again, and so does the box's.
    await filterBy(page, "SETM").click();
    await expect(chip(page)).toHaveCount(0);
    await expect(searchBox(page)).toHaveValue("");
    expect(param(page, "filter")).toBeNull();
    await expect(frequency(page, "F")).toHaveText("33.3%");
    await filterBy(page, "STR").click();
    await expect(frequency(page, "C")).toHaveText("100.0%");
    await page.getByTestId("plo-filter-clear").click();
    await expect(chip(page)).toHaveCount(0);
    await expect(frequency(page, "C")).toHaveText("66.7%");
    expect(calls.length).toBe(asked + 1);
    expect(api.unhandled).toEqual([]);
  });

  test("a typed search: ranks, operators and shapes, applied as it is typed", async ({ page }) => {
    const { api, calls } = await open(page, { url: `/solutions/plo?solve=${SOLVE}&river_actions=X-R0.5` });
    await expect(frequency(page, "F")).toHaveText("33.3%");
    await expect(page.getByTestId("plo-combos")).toHaveText("Combos: 27");

    // OOP holds AAQQ, 7766 and 5533 on AhKd7c4s2d. Hands with two aces are top
    // set: 18 of the 27 combos, which fold a third of the time.
    const input = searchBox(page);
    await input.click();
    await input.pressSequentially("AA");
    await expect(page.getByTestId("plo-combos")).toHaveText("Combos: 66.7% (18 / 27)");
    expect(param(page, "filter")).toBe("AA");
    await expect(frequency(page, "F")).toHaveText("33.3%");
    await expect(action(page, "F")).toContainText("6 combos");
    await expect(action(page, "C")).toContainText("12 combos");
    await expect(handsFooter(page, "F", "plo-hands-count")).toHaveText("18 of 18");
    // Not a kind of hand by name, so no name beside it.
    await expect(chip(page)).toHaveCount(0);

    // Lowercase ranks read the same, and a comma is "or": aces or sevens are the sets.
    await input.fill("aa,77");
    await expect(page.getByTestId("plo-combos")).toHaveText("Combos: 77.8% (21 / 27)");
    await expect(frequency(page, "F")).toHaveText("42.9%");
    expect(param(page, "filter")).toBe("aa,77");

    // "!" takes hands away, ":" asks for both, and a $ word is a shape of the cards.
    await input.fill("!AA");
    await expect(page.getByTestId("plo-combos")).toHaveText("Combos: 33.3% (9 / 27)");
    await input.fill("77:$ds");
    await expect(page.getByTestId("plo-combos")).toHaveText("Combos: 11.1% (3 / 27)");
    await expect(frequency(page, "F")).toHaveText("100.0%");
    await expect((await hands(page, "C")).getByTestId("plo-hands-none")).toHaveText(
      "No hand of this search takes this action here."
    );
    // A hand type is a word of the same language, and joins the rest of it.
    await input.fill(">SET!SETT");
    await expect(page.getByTestId("plo-combos")).toHaveText("Combos: 33.3% (9 / 27)");
    await input.fill("SETM");
    await expect(chip(page)).toHaveText("Set: Middle Set");
    // Nothing in the range: said once, for every action.
    await input.fill("KK");
    await expect(page.getByTestId("plo-combos")).toHaveText("Combos: 0.0% (0 / 27)");
    await expect((await hands(page, "F")).getByTestId("plo-hands-none")).toHaveText(
      "No hand in this range matches the search."
    );

    // Every one of those ran in the page, over the one range it asked for.
    expect(rangeAsks(calls)).toHaveLength(1);
    expect(api.unhandled).toEqual([]);
  });

  test("a search that cannot be read says why, and the last search stays on", async ({ page }) => {
    await open(page, { url: `/solutions/plo?solve=${SOLVE}&river_actions=X-R0.5&filter=AA` });
    await expect(page.getByTestId("plo-combos")).toHaveText("Combos: 66.7% (18 / 27)");
    const input = searchBox(page);
    await expect(input).toHaveValue("AA");

    await input.fill("AAZ");
    await expect(problem(page)).toHaveAttribute("data-tone", "error");
    await expect(problem(page)).toContainText("Invalid character: Z at position 3");
    await expect(problem(page)).toContainText("Showing your last search.");
    await expect(input).toHaveAttribute("aria-invalid", "true");
    // The strategy and the link are still the search that read.
    expect(param(page, "filter")).toBe("AA");
    await expect(page.getByTestId("plo-combos")).toHaveText("Combos: 66.7% (18 / 27)");

    await input.fill("AKQJT");
    await expect(problem(page)).toContainText("Can't have 5 cards in hand in PLO4");
    await input.fill("A[KQ]");
    await expect(problem(page)).toContainText("separate the choices with commas");
    await input.fill("SDB");
    await expect(problem(page)).toContainText("SDB is not a hand type this page can search for yet");

    // Fixing it clears the message; clearing from the message clears the search.
    await input.fill("77");
    await expect(problem(page)).toHaveCount(0);
    await expect(page.getByTestId("plo-combos")).toHaveText("Combos: 11.1% (3 / 27)");
    await input.fill("77#");
    await expect(problem(page)).toBeVisible();
    await page.getByTestId("plo-filter-problem-clear").click();
    await expect(input).toHaveValue("");
    expect(param(page, "filter")).toBeNull();
    await expect(page.getByTestId("plo-combos")).toHaveText("Combos: 27");
  });

  test("the reference lists every operator and word, and writes one into the box", async ({ page }) => {
    await open(page, { url: `/solutions/plo?solve=${SOLVE}&river_actions=X-R0.5` });
    await expect(frequency(page, "F")).toHaveText("33.3%");
    await page.getByTestId("plo-filter-help").click();
    const help = page.getByTestId("plo-search-help");
    await expect(help).toBeVisible();
    await expect(help).toContainText("Operators & macros");
    const rows = help.getByTestId("plo-search-help-row");
    const row = (token: string) => help.locator(`[data-testid="plo-search-help-row"][data-token="${token}"]`);
    await expect(row("$ds")).toContainText("Double suited");
    await expect(row(">")).toContainText("that or better");

    // It can be searched, and narrowed to one group.
    await help.getByTestId("plo-search-help-input").fill("top set");
    await expect(rows).toHaveCount(1);
    await expect(row("SETT")).toBeVisible();
    await help.getByTestId("plo-search-help-input").fill("");
    await help.locator('[data-testid="plo-search-help-group"][data-group="draw"]').click();
    await expect(row("WRAP")).toBeVisible();
    await expect(row("SETT")).toHaveCount(0);
    await help.locator('[data-testid="plo-search-help-group"][data-group="draw"]').click();

    // A click writes the word in, and the search is on; the next one joins it.
    await row("SETT").click();
    await expect(searchBox(page)).toHaveValue("SETT");
    await expect(page.getByTestId("plo-combos")).toHaveText("Combos: 66.7% (18 / 27)");
    await row("$ds").click();
    await expect(searchBox(page)).toHaveValue("SETT:$ds");
    expect(param(page, "filter")).toBe("SETT:$ds");

    await page.getByTestId("plo-search-help-close").click();
    await expect(help).toHaveCount(0);
  });

  test("the box offers the last searches again", async ({ page }) => {
    await open(page, { url: `/solutions/plo?solve=${SOLVE}&river_actions=X-R0.5` });
    await expect(frequency(page, "F")).toHaveText("33.3%");
    const input = searchBox(page);
    await input.fill("AA:$ds");
    await expect(page.getByTestId("plo-combos")).toContainText("/ 27)");
    // A search that stood is remembered on this browser.
    await expect
      .poll(() => page.evaluate(() => window.localStorage.getItem("ht.plo.searches")), { timeout: 5000 })
      .toBe(JSON.stringify(["AA:$ds"]));
    await page.getByTestId("plo-filter-clear").click();
    await expect(page.getByTestId("plo-combos")).toHaveText("Combos: 27");
    const recent = page.getByTestId("plo-filter-recent");
    await expect(recent).toHaveText(["AA:$ds"]);
    await recent.first().click();
    await expect(input).toHaveValue("AA:$ds");
    expect(param(page, "filter")).toBe("AA:$ds");
  });

  test("the box finds a kind of hand by name", async ({ page }) => {
    await open(page, { flop: true });
    await expect(frequency(page, "X")).toHaveText("58.8%");
    const input = searchBox(page);
    await input.click();
    // Everything the range holds here, made hands then draws, each with the
    // search it is written as.
    const options = page.getByTestId("plo-filter-option");
    await expect(options.first()).toContainText("Set");
    await expect(page.locator('[data-testid="plo-filter-option"][data-syntax="FD"]')).toContainText("20.8%");

    await input.fill("nut flush");
    await expect(options).toHaveCount(1);
    await expect(options.first()).toHaveText(/Flush Draw: Nut Flush Draw\s*NFD1\s*9\.4%/);
    // A name is not a search, and is not called a mistake while the list offers it.
    await expect(problem(page)).toHaveCount(0);
    await input.press("Enter");
    await expect(input).toHaveValue("NFD1");
    await expect(chip(page)).toHaveText("Flush Draw: Nut Flush Draw");
    expect(param(page, "filter")).toBe("NFD1");
    await expect(frequency(page, "X")).toHaveText("33.6%");
    await expect(frequency(page, "R5.63")).toHaveText("66.4%");
  });

  test("a decision without its whole range searches by the listed hand types only", async ({ page }) => {
    // A flop here is published without ranges (as a solve from before the
    // search is): a hand type still narrows the strategy, from the range
    // report's own listing, and anything else is said to be out of reach.
    const { calls } = await open(page, { flop: true, url: `/solutions/plo?solve=${FLOP_SOLVE}&filter=NFD1` });
    await expect(chip(page)).toHaveText("Flush Draw: Nut Flush Draw");
    await expect(frequency(page, "X")).toHaveText("33.6%");
    // A kind's list is its fifty best hands an action; the count says of how many.
    await expect(handsFooter(page, "X", "plo-hands-count")).toHaveText("50 of 1,403");
    await expect(page.getByTestId("plo-hands-more")).toHaveCount(0);
    await expect(problem(page)).toHaveCount(0);
    expect(rangeAsks(calls)).toHaveLength(1);

    const input = searchBox(page);
    await input.fill("AA");
    await expect(problem(page)).toHaveAttribute("data-tone", "note");
    await expect(problem(page)).toContainText("only the hand types in the list can be searched here");
    // The whole range is shown, not a guess at the search.
    await expect(frequency(page, "X")).toHaveText("58.8%");
    await expect(chip(page)).toHaveCount(0);
    // The reference says which words are in reach here.
    await page.getByTestId("plo-filter-help").click();
    const help = page.getByTestId("plo-search-help");
    await expect(help.locator('[data-testid="plo-search-help-row"][data-token="SETT"]')).toBeVisible();
    await expect(help.locator('[data-testid="plo-search-help-row"][data-off="yes"]').first()).toContainText(
      "only the hand types in the list"
    );
    // Asked once: a 404 is an answer.
    expect(rangeAsks(calls)).toHaveLength(1);
  });

  test("a solve published before the search still filters by its hand types, in the codes it has", async ({ page }) => {
    // The engine before the typed search wrote "no draw" as ND and the nut
    // flush draw as =NFD, neither of which is a search. Such a solve has no
    // whole range either, so its kinds are picked, not typed, and a pick is
    // taken as it stands.
    await open(page, { flop: true, oldCodes: true });
    await expect(frequency(page, "X")).toHaveText("58.8%");
    const input = searchBox(page);
    await input.fill("no draw");
    await expect(page.getByTestId("plo-filter-option")).toHaveCount(1);
    await input.press("Enter");
    await expect(chip(page)).toHaveText("No Draw");
    expect(param(page, "filter")).toBe("ND");
    await expect(page.getByTestId("plo-combos")).toContainText("Combos: 58.8%");
    await expect(problem(page)).toHaveCount(0);
    // And from its row in the report, as before.
    if (await page.getByTestId("plo-report-tab-draws").count()) await page.getByTestId("plo-report-tab-draws").click();
    await expand(page, ">FD").click();
    await filterBy(page, "=NFD").click();
    await expect(chip(page)).toHaveText("Flush Draw: Nut Flush Draw");
    await expect(frequency(page, "X")).toHaveText("33.6%");
    await expect(problem(page)).toHaveCount(0);
  });

  test("a search stays on down the line, and says where the range holds none of it", async ({ page }) => {
    await open(page, { url: `/solutions/plo?solve=${SOLVE}&filter=STR` });
    // A searched decision is a link: it opens searched.
    await expect(chip(page)).toHaveText("Straight");
    await expect(frequency(page, "X")).toHaveText("100.0%");
    await expect(action(page, "X")).toContainText("6 combos");

    // OOP checks; IP's straights always bet, where its range mostly checks.
    await play(page, "X").click();
    await expect(page.getByTestId("plo-active")).toHaveText("IP");
    expect(param(page, "filter")).toBe("STR");
    await expect(chip(page)).toHaveText("Straight");
    await expect(searchBox(page)).toHaveValue("STR");
    await expect(frequency(page, "X")).toHaveText("0.0%");
    await expect(frequency(page, "R0.5")).toHaveText("100.0%");

    // IP has no top set here: the search stays, and nothing is listed.
    await page.goto(`/solutions/plo?solve=${SOLVE}&river_actions=X&filter=SETT`);
    await expect(searchBox(page)).toHaveValue("SETT");
    await expect(page.getByTestId("plo-combos")).toContainText("Combos: 0.0% (0 /");
    await expect(frequency(page, "X")).toHaveText("0.0%");
    await expect(frequency(page, "R0.5")).toHaveText("0.0%");
    await expect((await hands(page, "R0.5")).getByTestId("plo-hands-none")).toBeVisible();
    // A value outside the search's alphabet is not kept...
    await page.goto(`/solutions/plo?solve=${SOLVE}&filter=${encodeURIComponent('AA"onload=')}`);
    await expect(frequency(page, "X")).toHaveText("100.0%");
    await expect(searchBox(page)).toHaveValue("");
    // ...and one inside it that is no search is shown as typed, with what is wrong.
    await page.goto(`/solutions/plo?solve=${SOLVE}&filter=<script>`);
    await expect(frequency(page, "X")).toHaveText("100.0%");
    await expect(searchBox(page)).toHaveValue("<script>");
    await expect(problem(page)).toHaveAttribute("data-tone", "error");
    await expect(action(page, "X")).toContainText("27 combos");
  });

  test("a turn solve's rivers have no whole range, and its turn does", async ({ page }) => {
    const { calls } = await open(page, { turn: true, url: `/solutions/plo?solve=${TURN_SOLVE}&filter=AA` });
    // On the turn the search runs over the range.
    await expect(page.getByTestId("plo-combos")).toContainText("Combos:");
    await expect(page.getByTestId("plo-combos")).toContainText("%");
    await expect(problem(page)).toHaveCount(0);
    // On a river of it, it cannot, and the box says so.
    await page.goto(`/solutions/plo?solve=${TURN_SOLVE}&turn_actions=X-X&board=${TURN_BOARD}2h&filter=AA`);
    await expect(problem(page)).toHaveAttribute("data-tone", "note");
    await expect(problem(page)).toContainText("was not published for this decision");
    expect(rangeAsks(calls).length).toBeGreaterThan(0);
  });

  test("a solve from before hand types and the search says so", async ({ page }, testInfo) => {
    await open(page, { noCategories: true, url: `/solutions/plo?solve=${SOLVE}&filter=SET` });
    // The search in the link cannot run: the whole range is shown.
    await expect(frequency(page, "X")).toHaveText("100.0%");
    await expect(action(page, "X")).toContainText("27 combos");
    await expect(chip(page)).toHaveCount(0);
    await expect(problem(page)).toHaveAttribute("data-tone", "note");
    await expect(problem(page)).toContainText("from before the search");
    await expect(page.getByTestId("plo-by-category")).toHaveCount(0);
    await expect(page.getByTestId("plo-card-row")).toHaveCount(13);
    if (!isPhone(testInfo)) {
      await expect(page.getByTestId("plo-report-tab-categories")).toHaveCount(0);
      await expect(page.getByTestId("plo-no-categories")).toBeVisible();
    }
  });
});

test.describe("the hands table's headings", () => {
  /** A heading of the hands listed for an action. */
  const heading = (list: ReturnType<Page["locator"]>, field: string) =>
    list.locator(`[data-testid="plo-sort"][data-field="${field}"]`);
  /** One column of a hands list, as numbers, top to bottom. */
  const column = async (list: ReturnType<Page["locator"]>, nth: number) =>
    (await list.locator(`[data-testid="plo-hand-row"] [role="cell"]:nth-child(${nth})`).allTextContents()).map(Number);
  const handsListed = (list: ReturnType<Page["locator"]>) =>
    list.getByTestId("plo-hand-row").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-hand")));
  const rising = (xs: number[]) => xs.every((x, i) => i === 0 || xs[i - 1] <= x);
  const falling = (xs: number[]) => xs.every((x, i) => i === 0 || xs[i - 1] >= x);
  const rangeAsks = (calls: PloStub["calls"]) => calls.filter((c) => c.path.endsWith("/solutions/range")).length;

  test("a click sorts every action's hands by that column: lowest first, highest first, then off", async ({
    page,
  }, testInfo) => {
    const { calls } = await open(page, { url: `/solutions/plo?solve=${SOLVE}&river_actions=X` });
    await expect(frequency(page, "X")).toHaveText("77.1%");
    const checks = await hands(page, "X");
    await expect(checks.getByTestId("plo-hand-row").first()).toBeVisible();
    const asListed = await handsListed(checks);
    // Nothing is sorted, nothing was searched: the whole range was not asked for.
    expect(rangeAsks(calls)).toBe(0);
    await expect(heading(checks, "ev")).toHaveAttribute("data-direction", "none");

    // Lowest EV first. The order is made over the whole range, which is asked
    // for once, and the heading says which way it runs.
    await heading(checks, "ev").click();
    await expect(heading(checks, "ev")).toHaveAttribute("data-direction", "asc");
    await expect(checks.locator('[role="columnheader"][aria-sort="ascending"]')).toHaveCount(1);
    await expect.poll(async () => rising(await column(checks, 3))).toBe(true);
    await expect.poll(() => rangeAsks(calls)).toBe(1);
    // (The dashboard says what the order is; a phone's heading already does.)
    if (!isPhone(testInfo)) await expect(page.getByTestId("plo-sort-note")).toHaveAttribute("data-exact", "yes");
    expect(await handsListed(checks)).not.toEqual(asListed);

    // The same heading again: highest first.
    await heading(checks, "ev").click();
    await expect(heading(checks, "ev")).toHaveAttribute("data-direction", "desc");
    await expect.poll(async () => falling(await column(checks, 3))).toBe(true);

    // One order for the page: the other action's list is in it too.
    const bets = await hands(page, "R0.5");
    await expect(heading(bets, "ev")).toHaveAttribute("data-direction", "desc");
    await expect.poll(async () => falling(await column(bets, 3))).toBe(true);

    // Another column takes the order over, from its own lowest.
    await heading(bets, "frequency").click();
    await expect(heading(bets, "frequency")).toHaveAttribute("data-direction", "asc");
    await expect(heading(bets, "ev")).toHaveAttribute("data-direction", "none");
    await expect.poll(async () => rising(await column(bets, 2))).toBe(true);

    // A third click on a heading puts the list back as the solver ranked it,
    // and none of it asked for the range again.
    await heading(bets, "frequency").click();
    await heading(bets, "frequency").click();
    await expect(heading(bets, "frequency")).toHaveAttribute("data-direction", "none");
    const back = await hands(page, "X");
    await expect.poll(() => handsListed(back)).toEqual(asListed);
    await expect(page.getByTestId("plo-sort-note")).toHaveCount(0);
    expect(rangeAsks(calls)).toBe(1);
  });

  test("the order stays on as the line is walked, and the hand column sorts by rank", async ({ page }) => {
    await open(page);
    await expect(frequency(page, "X")).toHaveText("100.0%");
    const checks = await hands(page, "X");
    await heading(checks, "hand").click();
    await expect(heading(checks, "hand")).toHaveAttribute("data-direction", "asc");
    // Lowest ranks first: the root's range is aces and kings with queens and
    // jacks, so the list no longer opens on aces.
    await expect.poll(async () => (await handsListed(checks))[0]?.[0]).not.toBe("A");
    await heading(checks, "hand").click();
    await expect.poll(async () => (await handsListed(checks))[0]?.[0]).toBe("A");

    await play(page, "X").click();
    await expect(frequency(page, "X")).toHaveText("77.1%");
    const next = await hands(page, "X");
    await expect(heading(next, "hand")).toHaveAttribute("data-direction", "desc");
    const highCard = (hand: string | null) => Math.max(...[0, 2, 4, 6].map((i) => "23456789TJQKA".indexOf(hand![i])));
    await expect.poll(async () => falling((await handsListed(next)).map(highCard))).toBe(true);
    expect((await handsListed(next)).length).toBeGreaterThan(3);
  });

  test("where a decision has no whole range, the listed hands are sorted and the page says so", async ({ page }) => {
    await open(page, { noRange: true });
    await expect(frequency(page, "X")).toHaveText("100.0%");
    const checks = await hands(page, "X");
    await expect(checks.getByTestId("plo-hand-row")).toHaveCount(27);
    await heading(checks, "frequency").click();
    await expect(heading(checks, "frequency")).toHaveAttribute("data-direction", "asc");
    const note = page.getByTestId("plo-sort-note").first();
    await expect(note).toBeVisible();
    await expect(note).toHaveAttribute("data-exact", "no");
    // Still every hand that was listed, in the order asked for.
    await expect(checks.getByTestId("plo-hand-row")).toHaveCount(27);
    await expect(handsFooter(page, "X", "plo-hands-count")).toHaveText("27 of 27");
  });

  test("a heading explains its column on hover; the hand's needs no explaining", async ({ page }, testInfo) => {
    test.skip(isPhone(testInfo), "a finger has no hover: a tap sorts");
    await open(page);
    await expect(frequency(page, "X")).toHaveText("100.0%");
    const checks = await hands(page, "X");
    const tip = page.getByTestId("plo-column-tip");
    await expect(tip).toHaveCount(0);

    await heading(checks, "ev").hover();
    await expect(tip).toBeVisible();
    await expect(tip).toContainText("Expected value");
    // Over its heading, and inside the window.
    const [tipBox, headBox] = await Promise.all([tip.boundingBox(), heading(checks, "ev").boundingBox()]);
    expect(tipBox!.y + tipBox!.height).toBeLessThanOrEqual(headBox!.y);
    expect(tipBox!.x).toBeGreaterThanOrEqual(0);

    await heading(checks, "frequency").hover();
    await expect(tip).toContainText("How often");
    await heading(checks, "hand").hover();
    await expect(tip).toHaveCount(0);

    // Reachable without a mouse: focus shows it, and it is the button's description.
    await heading(checks, "frequency").focus();
    await expect(heading(checks, "frequency")).toHaveAccessibleDescription(/How often/);
  });
});

test.describe("between decisions", () => {
  test("each panel keeps its shape while its numbers are on the way", async ({ page }, testInfo) => {
    const stub = await open(page, { held: true });
    // The tree is in, so the strategy's placeholder already names the actions.
    const loading = page.getByTestId("plo-strategy-loading");
    await expect(loading).toBeVisible();
    await expect(loading).toContainText("Check");
    await expect(loading).toContainText("Bet 0.5");
    await expect(page.getByTestId("plo-report-loading")).toBeVisible();
    if (!isPhone(testInfo)) {
      await expect(page.getByTestId("plo-seats-loading")).toBeVisible();
      // The table and the line are drawn from the tree: they do not wait.
      await expect(page.getByTestId("plo-table")).toBeVisible();
    }
    await expect(current(page)).toBeVisible();

    stub.release();
    await expect(frequency(page, "X")).toHaveText("100.0%");
    await expect(loading).toHaveCount(0);
    await expect(page.getByTestId("plo-report-loading")).toHaveCount(0);
    await expect(page.getByTestId("plo-seats-loading")).toHaveCount(0);

    // And again on the way to the next decision, whose actions it names.
    stub.hold();
    await play(page, "X").click();
    await expect(loading).toBeVisible();
    await expect(loading).toContainText("Bet 0.5");
    await expect(page.getByTestId("plo-report-loading")).toBeVisible();
    stub.release();
    await expect(frequency(page, "X")).toHaveText("77.1%");
    await expect(loading).toHaveCount(0);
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

    // The dealt card is the way back to the choice of it.
    await goTo(page, 3);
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
  test("opens on the flop, says it was sampled, and prints its groups' EVs as such", async ({ page }, testInfo) => {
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
    if (isPhone(testInfo)) await expect(page.getByTestId("solution-box-note")).toHaveText("Sampled");
    await openSolutionBox(page);
    await expect(page.getByTestId("plo-sampled")).toContainText("2 million sampled deals");
    await expect(page.getByTestId("plo-sampled")).toHaveAttribute("title", /accuracy is not measured/);
    await expect(page.getByTestId("plo-accuracy")).toHaveCount(0);
    await expect(page.getByTestId("plo-stopped-early")).toHaveCount(0);
    await closeSolutionBox(page);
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

  test("a waiting page asks again when the API says to: soon at first, later after, never while hidden", async ({
    page,
  }) => {
    // As the API schedules it: half a second for the first asks of a street,
    // then longer (backend PloStreetRequests.RetrySchedule). Real time, not a
    // stepped clock: what is held is the wait the page actually leaves.
    const { calls } = await open(page, {
      flop: true,
      pendingAsks: 1_000_000,
      retryAfterMs: (round) => (round <= 2 ? 500 : 2_000),
      url: `/solutions/plo?solve=${FLOP_SOLVE}&flop_actions=X-X&board=${FLOP_BOARD}2s`,
    });
    /** When each round of asks for the turn began: its tree request. */
    const rounds = () =>
      calls
        .filter((c) => c.path.endsWith("/api/plo/next-actions") && c.query.board === `${FLOP_BOARD}2s`)
        .map((c) => c.at);
    await expect(page.getByTestId("plo-pending")).toContainText("working out the turn");
    await expect.poll(() => rounds().length, { timeout: 20_000 }).toBeGreaterThanOrEqual(4);
    const [first, second, third, fourth] = rounds();
    // The first two rounds were told half a second: the page waits that long.
    const quick = [second - first, third - second];
    for (const gap of quick) expect(gap).toBeGreaterThanOrEqual(500);
    // The third was told two seconds, and the page follows the answer it was
    // given last, not the first one: that wait is the two seconds, and a
    // second and a half longer than the quick ones, whatever the machine
    // running this adds to each.
    expect(fourth - third).toBeGreaterThanOrEqual(2_000);
    expect(fourth - third - Math.max(...quick)).toBeGreaterThanOrEqual(1_000);

    // A hidden tab asks nothing, however long it stays hidden ...
    const setHidden = (hidden: boolean) =>
      page.evaluate((h) => {
        Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
        document.dispatchEvent(new Event("visibilitychange"));
      }, hidden);
    await setHidden(true);
    // (a round that was already on its way when the tab was hidden may land)
    await page.waitForTimeout(500);
    const asked = rounds().length;
    await page.waitForTimeout(5_000);
    expect(rounds().length).toBe(asked);
    // ... and takes the wait up again when it is looked at.
    await setHidden(false);
    await expect.poll(() => rounds().length, { timeout: 10_000 }).toBeGreaterThan(asked);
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
    await openSolutionBox(page);
    const options = page.getByTestId("plo-solve-picker").locator("option");
    await expect(options).toHaveText(["AhKd7c4s2d - BTN vs BB, river", "AhKd7c4s2d - Custom solve"]);
    await page.getByTestId("plo-solve-picker").selectOption(other);
    await expect(page).toHaveURL(new RegExp(`/solutions/plo\\?solve=${other}$`));
    // No name was given, so it is headed the way the list names it.
    await expect(page.getByTestId("plo-solve-name")).toHaveCount(0);
    await expect(page.getByTestId("plo-solve").getByTestId("solution-box-title")).toHaveText("Custom solve");
    // Picking is the drawer's work done, on a phone.
    await expect(page.getByTestId("solution-drawer")).toHaveCount(0);
  });

  test("one that ran out of time is shown, and labelled with what it was aiming for", async ({ page }, testInfo) => {
    await open(page, { solves: [published({ converged: false, exploitable_pct_pot: 0.47 })] });
    // A phone's card has one line for a fact, and this is the one it gets.
    if (isPhone(testInfo)) await expect(page.getByTestId("solution-box-note")).toHaveText("Stopped early");
    await openSolutionBox(page);
    await expect(page.getByTestId("plo-stopped-early")).toContainText("Stopped early");
    await expect(page.getByTestId("plo-stopped-early")).toContainText("target 0.2%");
    await expect(page.getByTestId("plo-stopped-early")).toHaveAttribute(
      "title",
      /Stopped early: the target was 0\.2% of the pot\./
    );
    await expect(page.getByTestId("plo-accuracy")).toContainText("0.47% of pot");
    await closeSolutionBox(page);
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

  test("the range report never scrolls sideways", async ({ page }) => {
    await open(page);
    await expect(frequency(page, "X")).toHaveText("100.0%");
    const report = page.getByTestId("plo-report");
    await expect(report.getByRole("tabpanel")).toBeVisible();
    for (const size of [
      { width: 1280, height: 800 },
      { width: 1024, height: 700 },
    ]) {
      await page.setViewportSize(size);
      const sideways = await report.evaluate((el) =>
        [el, ...el.querySelectorAll("*")].filter((n) => {
          const style = getComputedStyle(n);
          return style.overflowX !== "visible" && style.overflowX !== "hidden" && n.scrollWidth > n.clientWidth;
        }).length
      );
      expect(sideways, `at ${size.width}px`).toBe(0);
    }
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
  await openSolutionBox(page);
  await expect(page.getByTestId("plo-to-holdem")).toHaveAttribute("href", "/solutions/nlh");
  await closeSolutionBox(page);
  await expect(
    page.getByRole("group", { name: "Tools" }).getByRole("link", { name: "Solutions", exact: true })
  ).toHaveAttribute("aria-current", "page");
});
