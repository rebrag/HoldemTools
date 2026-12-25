import { test, expect, type Page, type Route } from "@playwright/test";
import { stubSolverApi } from "./fixtures/api";

/**
 * A pane whose data could not be loaded says so IN its own slot - where the
 * spinner was and where the chart or the list would be (`LoadFailure`,
 * src/components/LoadFailure.tsx) - and never as a banner above it.
 *
 * What is held here is frontend/CLAUDE.md's "UI: no layout shift" for the three
 * tools that used to draw that banner: the failure is there, it offers the way
 * to ask again, and neither it arriving nor the data replacing it moves what
 * was already on the page. Solutions has no pane of its own to put it in (its
 * view goes on drawing the sim it has), so there it is on the solution box's
 * line of facts.
 */

const SESSION = {
  id: "11111111-1111-1111-1111-111111111111",
  userId: "dev-user",
  type: "Cash",
  start: "2026-07-07T21:00:00.000Z",
  end: "2026-07-08T01:00:00.000Z",
  hours: 4,
  location: "Hard Rock Tampa",
  game: null,
  blinds: "2/5 NL",
  buyIn: 500,
  cashOut: 900,
  profit: 400,
};

const failure = (page: Page) => page.getByTestId("load-failure");

/** Answers a list's GET with a 500 until `heal()` is called, then with `body`.
 *  A page route runs ahead of the context's catch-all stub. */
async function failingList(page: Page, pattern: RegExp, body: unknown) {
  let healed = false;
  await page.route(pattern, async (route: Route) => {
    if (route.request().method() !== "GET") return route.fallback();
    if (!healed) return route.fulfill({ status: 500, json: { title: "boom" } });
    return route.fulfill({ json: body });
  });
  return {
    heal: () => {
      healed = true;
    },
  };
}

const box = async (page: Page, testId: string) => {
  const b = await page.getByTestId(testId).first().boundingBox();
  expect(b, testId).not.toBeNull();
  return [b!.x, b!.y, b!.width, b!.height].map(Math.round).join(",");
};

test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    window.localStorage.setItem("tourSeen", "1");
    window.localStorage.setItem("ht_dev_signed_in", "true");
  });
  await stubSolverApi(context);
});

test("bankroll: a failed load is in the chart's slot, and Retry moves nothing", async ({
  page,
  isMobile,
}) => {
  const list = await failingList(page, /\/api\/bankroll(\?|$)/, [SESSION]);
  await page.goto("/bankroll");

  await expect(failure(page)).toContainText("We couldn't load your bankroll sessions yet.");
  await expect(failure(page)).toContainText("(500)");
  // The card under the chart: where it sits with the failure showing...
  const history = () =>
    page
      .getByRole("heading", { name: "Session history" })
      .first()
      .boundingBox()
      .then((b) => [b!.x, b!.y].map(Math.round).join(","));
  const whileFailed = await history();
  const pageWhileFailed = await box(page, "bankroll-page");

  list.heal();
  await failure(page).getByRole("button", { name: "Retry" }).click();
  await expect(failure(page)).toHaveCount(0);
  await expect(page.getByText(/1 session logged/)).toBeVisible();

  // ...is where it sits with the chart drawn.
  expect(await history()).toBe(whileFailed);
  if (!isMobile) expect(await box(page, "bankroll-page")).toBe(pageWhileFailed);
});

test("hand histories: a failed load is in the list's slot, and Retry brings the list", async ({
  page,
}) => {
  const list = await failingList(page, /\/api\/handhistory$/, [
    { id: 7, rawText: "Hero raises to 6 and takes the blinds.", createdAt: "2026-07-09T21:00:00.000Z" },
  ]);
  await page.goto("/hand-history");

  await expect(failure(page)).toContainText("We couldn't load your hand histories yet. (500)");
  // The page's own first row, above the list.
  const create = () =>
    page
      .getByRole("button", { name: /Create HH/i })
      .first()
      .boundingBox()
      .then((b) => [b!.x, b!.y, b!.width, b!.height].map(Math.round).join(","));
  const whileFailed = await create();

  list.heal();
  await failure(page).getByRole("button", { name: "Retry" }).click();
  await expect(failure(page)).toHaveCount(0);
  await expect(page.getByTestId("hand-history-list")).toBeVisible();
  expect(await create()).toBe(whileFailed);
});

test("solutions: a failed load is said on the solution box's own line, and nothing moves", async ({
  page,
  isMobile,
}) => {
  const simBox = page.getByTestId("sim-box");
  const boxes = async () => {
    const out: string[] = [];
    for (const locator of [simBox, page.getByTestId("line-card").first()]) {
      const b = (await locator.boundingBox())!;
      out.push([b.x, b.y, b.width, b.height].map(Math.round).join(","));
    }
    return out;
  };

  // With the sims: where the solution box and the line strip beside it sit.
  await page.goto("/solutions/nlh");
  await expect(simBox).toBeVisible();
  await expect(page.getByTestId("line-card").first()).toBeVisible();
  await expect(failure(page)).toHaveCount(0);
  const loaded = await boxes();

  // Without them: the same boxes, with the reason on the box's line of facts
  // (a panel) or its note (a phone's card).
  await page.route(/\/api\/Files\/foldersWithMetadata/, (route) =>
    route.fulfill({ status: 500, json: { title: "boom" } }),
  );
  await page.reload();
  await expect(simBox.getByTestId("load-failure")).toHaveText(/Error fetching folders/);
  await expect(page.getByTestId("line-card").first()).toBeVisible();
  expect(await boxes()).toEqual(loaded);

  // The way out: on the panel itself, and in the drawer the phone's card opens.
  if (isMobile) {
    await simBox.click();
    const drawer = page.getByTestId("solution-drawer");
    await expect(drawer.getByTestId("load-failure")).toContainText("Error fetching folders");
    await expect(drawer.getByRole("button", { name: "Reload" })).toBeVisible();
  } else {
    await expect(simBox.getByRole("button", { name: "Reload" })).toBeVisible();
  }
});
