import { test, expect, type Page, type Route, type TestInfo } from "@playwright/test";
import { stubSolverApi, type ApiStub } from "./fixtures/api";
import { closeSolutionBox, openSolutionBox } from "./fixtures/solutionBox";
import fixture from "./fixtures/plo-multiway-spots.json" with { type: "json" };

/**
 * /solutions/plo on a solved Pot-Limit Omaha flop of THREE players, against a
 * stubbed API.
 *
 * It is the page a heads-up PLO flop is read on, and the spec holds what a
 * third seat changes there and nothing else: three seats on the felt and in
 * the seats' table, an EV for the seat to act only (past two seats a solve
 * keeps one where the seat itself decides, so the others show a dash and the
 * page says why), and a street that ends when the third seat has acted.
 *
 * The documents are the API's real ones: fixtures/plo-multiway-spots.json is
 * written by the backend's own test (PloMultiwaySolveTests) from what api/plo
 * served for the worker's published fixture, which is real `engine spot`
 * output for a real three-way solve. Its spots are keyed "flop line|turn
 * card|turn line|river card|river line": the flop, one turn and one river,
 * and the API's 202 for a street nobody has dealt yet.
 */

type Spot = { next_actions: unknown; solution: unknown; players: unknown };
const SPOTS = fixture.spots as Record<string, Spot>;
const SOLVE = fixture.solves.solves[0].id;
const BOARD = "Kh9h4c";

type Stub = {
  api: ApiStub;
  calls: { path: string; query: Record<string, string>; body: Record<string, unknown> | null }[];
};

async function open(page: Page, opts: { url?: string; pendingAsks?: number } = {}): Promise<Stub> {
  const { url = "/solutions/plo", pendingAsks = 3 } = opts;
  const streetAsks = new Map<string, number>();
  await page.addInitScript(() => {
    try {
      window.localStorage.setItem("tourSeen", "1");
      window.localStorage.setItem("ht_dev_signed_in", "true");
    } catch {
      /* not the app's document yet */
    }
  });

  const api = await stubSolverApi(page);
  const calls: Stub["calls"] = [];

  await page.route("**/api/plo/**", async (route: Route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const body = request.method() === "POST" ? (request.postDataJSON() as Record<string, unknown>) : null;
    calls.push({ path: pathname.slice(pathname.indexOf("/api/")), query: Object.fromEntries(searchParams), body });

    if (pathname.endsWith("/api/plo/solves")) return route.fulfill({ json: fixture.solves });

    const field = (name: string) => String(body ? (body[name] ?? "") : (searchParams.get(name) ?? ""));
    const board = field("board");
    const dealt = board.startsWith(BOARD) ? board.slice(BOARD.length) : board ? "??" : "";
    const [turnCard, riverCard] = [dealt.slice(0, 2), dealt.slice(2, 4)];
    // A street dealt after the solve is published when first asked for.
    if (turnCard) {
      const street = riverCard
        ? `${field("flop_actions")}|${turnCard}|${field("turn_actions")}|${riverCard}`
        : `${field("flop_actions")}|${turnCard}`;
      const asked = (streetAsks.get(street) ?? 0) + 1;
      streetAsks.set(street, asked);
      if (asked <= pendingAsks) {
        return route.fulfill({ status: 202, json: { ...fixture.pending, retry_after_ms: 100 } });
      }
    }
    const spot =
      SPOTS[`${field("flop_actions")}|${turnCard}|${field("turn_actions")}|${riverCard}|${field("river_actions")}`];
    if (!spot) return route.fulfill({ status: 400, json: { error: 'flop "X-X" is not a decision in this solve' } });
    if (pathname.endsWith("/api/plo/next-actions")) return route.fulfill({ json: spot.next_actions });
    if (pathname.endsWith("/api/plo/solutions")) return route.fulfill({ json: spot.solution });
    if (pathname.endsWith("/api/plo/solutions/players")) return route.fulfill({ json: spot.players });
    // The fixture is published without whole ranges.
    return route.fulfill({
      status: 404,
      json: { error: "this decision was published without its whole range", code: "range_unpublished" },
    });
  });

  await page.goto(url);
  return { api, calls };
}

const action = (page: Page, code: string) => page.locator(`[data-testid="plo-action"][data-code="${code}"]`);
const frequency = (page: Page, code: string) => action(page, code).getByTestId("plo-action-frequency");
const play = (page: Page, code: string) => action(page, code).getByTestId("plo-play");
const follow = (page: Page, code: string) => action(page, code).getByTestId("plo-follow");
const seat = (page: Page, position: string) =>
  page.locator(`[data-testid="plo-report-seat"][data-position="${position}"]`);
const dealCard = (page: Page, code: string) =>
  page.getByTestId("plo-deal").getByRole("button", { name: code, exact: true });
const param = (page: Page, name: string) => new URL(page.url()).searchParams.get(name);
const isPhone = (testInfo: TestInfo) => testInfo.project.name === "mobile";

test("opens on a three-way flop: three seats, sampled, and an EV for the seat to act only", async ({
  page,
}, testInfo) => {
  const { api, calls } = await open(page);

  await expect(page).toHaveURL(new RegExp(`/solutions/plo\\?solve=${SOLVE}$`));
  await expect(page.getByTestId("plo-solve-name")).toHaveText("BTN vs CO vs BB");
  await expect(page.getByTestId("plo-board")).toHaveAttribute("aria-label", `Board ${BOARD}`);
  await expect(page.getByTestId("plo-active")).toHaveText("BB");
  await expect(frequency(page, "X")).toHaveText("61.4%");
  await expect(frequency(page, "R4.88")).toHaveText("38.6%");

  // Sampled deals over groups of hands, as any PLO flop: no accuracy claimed.
  await openSolutionBox(page);
  await expect(page.getByTestId("plo-sampled")).toContainText("3 million sampled deals");
  await expect(page.getByTestId("plo-accuracy")).toHaveCount(0);
  await closeSolutionBox(page);

  // Three seats in the order they act. The seat to act has an EV; the others
  // have a dash, never a number made up from the pot, and the page says why.
  const seats = page.getByTestId("plo-report-seat");
  await expect(seats).toHaveCount(3);
  await expect(seats.nth(0)).toHaveAttribute("data-position", "BB");
  await expect(seats.nth(1)).toHaveAttribute("data-position", "CO");
  await expect(seats.nth(2)).toHaveAttribute("data-position", "BTN");
  // (The dashboard's table marks the seat to act; the phone's list tints it.)
  if (!isPhone(testInfo)) await expect(seat(page, "BB")).toHaveAttribute("aria-current", "true");
  await expect(seat(page, "BB").getByTestId("plo-report-ev")).toContainText("1.76");
  await expect(seat(page, "CO").getByTestId("plo-report-ev")).toHaveCount(0);
  await expect(seat(page, "BTN").getByTestId("plo-report-ev")).toHaveCount(0);
  await expect(page.getByTestId("plo-seat-ev-note").first()).toContainText("seat to act only");

  // The felt has the three of them too (the dashboard draws it).
  if (!isPhone(testInfo)) {
    const table = page.getByRole("region", { name: "Table" });
    for (const position of ["BB", "CO", "BTN"]) await expect(table.getByText(position).first()).toBeVisible();
  }

  // It is the PLO page and the PLO API: nothing is asked of api/spots.
  expect(calls.every((c) => c.path.startsWith("/api/plo/"))).toBe(true);
  expect(api.unhandled).toEqual([]);
});

test("a street ends when the third seat has acted, and the turn is dealt then", async ({ page }) => {
  const { calls, api } = await open(page);

  // BB checks, CO checks: the flop is not over, the button is still to act.
  await play(page, "X").click();
  await expect(page.getByTestId("plo-active")).toHaveText("CO");
  await expect(follow(page, "X")).not.toHaveText("Deal the turn");
  await expect(seat(page, "CO").getByTestId("plo-report-ev")).toContainText("2.86");
  await expect(seat(page, "BB").getByTestId("plo-report-ev")).toHaveCount(0);
  await play(page, "X").click();
  await expect(page.getByTestId("plo-active")).toHaveText("BTN");
  await expect(follow(page, "X")).toHaveText("Deal the turn");
  expect(param(page, "flop_actions")).toBe("X-X");

  // The button's check deals the turn: a card, a wait while the solver reads
  // that street, then the turn's first decision.
  await play(page, "X").click();
  await expect(page.getByTestId("plo-deal")).toContainText("Deal the turn");
  await dealCard(page, "2s").click();
  await expect(page.getByTestId("plo-pending")).toContainText("working out the turn");
  await expect(page.getByTestId("plo-active")).toHaveText("BB");
  await expect(page.getByTestId("plo-pending")).toHaveCount(0);
  expect(param(page, "flop_actions")).toBe("X-X-X");
  expect(param(page, "board")).toBe(`${BOARD}2s`);
  await expect(frequency(page, "X")).toHaveText("71.4%");
  await expect(page.getByTestId("plo-report-seat")).toHaveCount(3);

  const asked = calls.filter((c) => c.path.endsWith("/api/plo/next-actions") && c.query.board === `${BOARD}2s`);
  expect(asked[0].query).toEqual({
    solve: SOLVE,
    flop_actions: "X-X-X",
    turn_actions: "",
    river_actions: "",
    board: `${BOARD}2s`,
  });
  expect(api.unhandled).toEqual([]);
});

test("a bet and a fold leave two players, and the line still reads seat by seat", async ({ page }) => {
  await open(page, { url: `/solutions/plo?solve=${SOLVE}&flop_actions=R4.88-F` });

  // BB bet, CO folded: the button decides, and its fold ends the hand.
  await expect(page.getByTestId("plo-active")).toHaveText("BTN");
  await expect(frequency(page, "F")).toHaveText("52.9%");
  await expect(frequency(page, "C")).toHaveText("47.1%");
  await expect(follow(page, "F")).toHaveText("Hand over");
  await expect(follow(page, "C")).toHaveText("Deal the turn");
  await expect(seat(page, "BTN").getByTestId("plo-report-ev")).toContainText("2.08");
});

test("fits a phone: nothing scrolls sideways", async ({ page }) => {
  await open(page);
  await expect(page.getByTestId("plo-active")).toHaveText("BB");
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  );
  expect(overflow).toBeLessThanOrEqual(1);
});
