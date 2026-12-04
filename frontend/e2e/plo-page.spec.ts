import { test, expect, type Page, type Route } from "@playwright/test";
import { stubSolverApi, type ApiStub } from "./fixtures/api";
import fixture from "./fixtures/plo-spots.json" with { type: "json" };

/**
 * /plo, against a stubbed API.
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
 */

type Spot = { next_actions: unknown; solution: unknown; players: unknown };
const SPOTS = fixture.spots as Record<string, Spot>;
const SOLVE = fixture.solves.solves[0].id;

/** What `engine spot` says to a line that is not in the tree, as the API relays it. */
const REFUSAL = "--river-actions: no action 'Q' after the root (available: X, R0.5)";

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
  } = {}
): Promise<PloStub> {
  const { url = "/plo", signedIn = true, solves = "ok" } = opts;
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
      return route.fulfill({ json: solves === "empty" ? { solves: [] } : fixture.solves });
    }

    const line = String(body ? (body.river_actions ?? "") : (searchParams.get("river_actions") ?? ""));
    const spot = SPOTS[line];
    if (!spot) return route.fulfill({ status: 400, json: { error: REFUSAL } });
    if (pathname.endsWith("/api/plo/next-actions")) return route.fulfill({ json: spot.next_actions });
    if (pathname.endsWith("/api/plo/solutions")) return route.fulfill({ json: spot.solution });
    if (pathname.endsWith("/api/plo/solutions/players")) return route.fulfill({ json: spot.players });
    return route.fulfill({ status: 404, body: "" });
  });

  await page.goto(url);
  return { api, calls };
}

const action = (page: Page, code: string) => page.locator(`[data-testid="plo-action"][data-code="${code}"]`);
const frequency = (page: Page, code: string) => action(page, code).getByTestId("plo-action-frequency");
const play = (page: Page, code: string) => action(page, code).getByTestId("plo-play");
const step = (page: Page, n: number) => page.locator(`[data-testid="plo-line-step"][data-step="${n}"]`);
const riverLine = (page: Page) => new URL(page.url()).searchParams.get("river_actions");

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
  test("opens the newest solve at its root, and puts it in the URL", async ({ page }) => {
    const { api } = await open(page);

    await expect(page).toHaveURL(new RegExp(`/plo\\?solve=${SOLVE}$`));
    await expect(page.getByTestId("plo-board").locator("> *")).toHaveCount(5);
    await expect(page.getByTestId("plo-board")).toHaveAttribute("aria-label", "Board AhKd7c4s2d");
    await expect(page.getByTestId("plo-accuracy")).toContainText("% of pot");
    await expect(page.locator('[data-testid="plo-range"][data-position="OOP"]')).toContainText("AAQQ");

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

    // It opens on the action played most, with that action's hands.
    await expect(action(page, "X").getByTestId("plo-action-select")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("plo-hands")).toHaveAttribute("data-code", "X");
    await expect(page.getByTestId("plo-hand-row")).toHaveCount(27);
    await expect(page.getByTestId("plo-hands-count")).toHaveText("27 of 27");
    await expect(page.getByTestId("plo-hands-more")).toHaveCount(0);

    expect(api.unhandled).toEqual([]);
  });

  test("selecting an action shows its hands without moving down the tree", async ({ page }) => {
    await open(page);
    await action(page, "R0.5").getByTestId("plo-action-select").click();
    await expect(page.getByTestId("plo-hands")).toHaveAttribute("data-code", "R0.5");
    // Nothing bets here, and the page says so instead of drawing an empty table.
    await expect(page.getByTestId("plo-hands-none")).toBeVisible();
    await expect(page.getByTestId("plo-active")).toHaveText("OOP");
    expect(riverLine(page)).toBeNull();
  });

  test("the range report: an EV per seat, and the range by card for the seat to act", async ({ page }) => {
    await open(page);
    const seats = page.getByTestId("plo-report-seat");
    await expect(seats).toHaveCount(2);
    await expect(seats.filter({ hasText: "OOP" }).getByTestId("plo-report-ev")).toContainText("0.86");
    await expect(seats.filter({ hasText: "IP" }).getByTestId("plo-report-ev")).toContainText("0.14");
    // Thirteen ranks, ace first.
    await expect(page.getByTestId("plo-card-row")).toHaveCount(13);
    await expect(page.getByTestId("plo-card-row").first()).toHaveAttribute("data-card", "A");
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
    await expect(step(page, 1)).toContainText("Check");
    await expect(step(page, 1)).toHaveAttribute("aria-current", "step");
    await expect(frequency(page, "X")).toHaveText("77.1%");
    await expect(frequency(page, "R0.5")).toHaveText("22.9%");
    // Checking back ends the hand at showdown: there is no decision below it.
    await expect(play(page, "X")).toBeDisabled();
    await expect(play(page, "X")).toHaveText("Showdown");

    // IP bets half the pot: back to OOP, facing it.
    await play(page, "R0.5").click();
    await expect(page.getByTestId("plo-active")).toHaveText("OOP");
    expect(riverLine(page)).toBe("X-R0.5");
    await expect(step(page, 2)).toContainText("IP");
    await expect(step(page, 2)).toContainText("Bet 0.5");
    await expect(page.getByTestId("plo-pot")).toContainText("1.5 bb");
    await expect(page.getByTestId("plo-to-call")).toContainText("0.5 bb");
    await expect(page.getByTestId("plo-to-call")).toContainText("25% pot odds");
    await expect(frequency(page, "F")).toHaveText("33.3%");
    await expect(frequency(page, "C")).toHaveText("66.7%");
    await expect(action(page, "C")).toContainText("Call");
    await expect(play(page, "F")).toBeDisabled();
    await expect(play(page, "F")).toHaveText("Hand over");
    await expect(play(page, "C")).toBeDisabled();
    await expect(play(page, "C")).toHaveText("Showdown");
  });

  test("the line strip goes back, and so does the browser", async ({ page }) => {
    await open(page, { url: `/plo?solve=${SOLVE}&river_actions=X-R0.5` });
    await expect(page.getByTestId("plo-active")).toHaveText("OOP");
    await expect(frequency(page, "C")).toHaveText("66.7%");

    // A step is the decision that followed that action.
    await step(page, 1).click();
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
    await open(page, { url: `/plo?solve=${SOLVE}&river_actions=R0.5` });
    await expect(page.getByTestId("plo-active")).toHaveText("IP");
    await expect(step(page, 1)).toContainText("OOP");
    await expect(step(page, 1)).toContainText("Bet 0.5");
    await expect(frequency(page, "F")).toHaveText("79.3%");
    await expect(frequency(page, "C")).toHaveText("20.7%");
    await expect(page.locator('[data-testid="plo-report-seat"][data-position="IP"]')).toBeVisible();
  });

  test("a line the solve does not hold: the API's own sentence, and a way out", async ({ page }) => {
    await open(page, { url: `/plo?solve=${SOLVE}&river_actions=Q` });
    await expect(page.getByTestId("plo-spot-error")).toContainText(REFUSAL);
    await expect(page.getByTestId("plo-strategy")).toHaveCount(0);

    await page.getByRole("button", { name: "Back to the start" }).click();
    await expect(page.getByTestId("plo-active")).toHaveText("OOP");
    await expect(frequency(page, "X")).toHaveText("100.0%");
  });

  test("a solve that is not there opens the newest instead", async ({ page }) => {
    await open(page, { url: "/plo?solve=no_such_solve&river_actions=X" });
    await expect(page).toHaveURL(new RegExp(`/plo\\?solve=${SOLVE}$`));
    await expect(page.getByTestId("plo-active")).toHaveText("OOP");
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
    await expect(page).toHaveURL(new RegExp(`/plo\\?solve=${other}$`));
    // No name was given, so no heading is invented for it.
    await expect(page.getByTestId("plo-solve-name")).toHaveCount(0);
  });

  test("one that ran out of time is shown, and labelled with what it was aiming for", async ({ page }) => {
    await open(page, { solves: [published({ converged: false, exploitable_pct_pot: 0.47 })] });
    await expect(page.getByTestId("plo-stopped-early")).toContainText(
      "Stopped early: the target was 0.2% of the pot."
    );
    await expect(page.getByTestId("plo-accuracy")).toContainText("0.47% of pot");
    // Still the solver's strategy, still readable.
    await expect(frequency(page, "X")).toHaveText("100.0%");
  });
});

test("the requests are GTO Wizard's, with `solve` where theirs has gametype and depth", async ({ page }) => {
  const { calls } = await open(page, { url: `/plo?solve=${SOLVE}&river_actions=X` });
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
  await open(page, { url: `/plo?solve=${SOLVE}&river_actions=X-R0.5` });
  await expect(frequency(page, "C")).toHaveText("66.7%");
  await expect(page.getByTestId("plo-report")).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});
