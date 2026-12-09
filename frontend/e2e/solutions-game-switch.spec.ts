import { test, expect, type Page } from "@playwright/test";
import { stubSolverApi } from "./fixtures/api";
import { openSolutionBox } from "./fixtures/solutionBox";
import ploFixture from "./fixtures/plo-spots.json" with { type: "json" };

/**
 * The Hold'em | PLO switch on /solutions.
 *
 * Solutions has two halves: Hold'em on /solutions, and the account's own
 * solved Pot-Limit Omaha spots on /solutions/plo. The PLO page always shows
 * the way back; the Hold'em page shows the way there only to an account that
 * has something there, because PLO is not open to every account and for one
 * with nothing solved the other side is an empty page. What decides it is one
 * request to api/plo/solves.
 *
 * It lives in the solution box at the head of the line strip, which is
 * measured: the desktop strip must still fit the window exactly with the
 * switch in it. On a phone the box is one narrow card, and the switch is at
 * the head of the drawer the card opens.
 */

const BOOT_TIMEOUT = 45_000;
const PLO_SOLVES = ploFixture.solves.solves;

const signIn = (page: Page) =>
  page.addInitScript(() => {
    window.localStorage.setItem("tourSeen", "1");
    window.localStorage.setItem("singleRangeView", "1");
    window.localStorage.setItem("ht_dev_signed_in", "true");
  });

const booted = (page: Page) =>
  expect(page.getByTestId("hand-cell").first()).toBeVisible({ timeout: BOOT_TIMEOUT });

const overflow = (page: Page) =>
  page.evaluate(() => {
    const de = document.documentElement;
    return { x: de.scrollWidth - de.clientWidth, y: de.scrollHeight - de.clientHeight };
  });

/** Every request the page made to api/plo/solves. */
const solvesRequests = (page: Page) => {
  const seen: string[] = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname.endsWith("/api/plo/solves")) seen.push(r.url());
  });
  return seen;
};

test("signed out: no switch, and nothing is asked", async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem("tourSeen", "1");
    window.localStorage.setItem("singleRangeView", "1");
  });
  const asked = solvesRequests(page);
  const api = await stubSolverApi(page, { ploSolves: PLO_SOLVES });
  await page.goto("/solutions");
  await booted(page);
  await expect(page.getByTestId("game-switch")).toHaveCount(0);
  await expect(page.getByTestId("holdem-to-plo")).toHaveCount(0);
  expect(asked).toEqual([]);
  expect(api.unhandled).toEqual([]);
});

test("an account with no PLO solve is not shown a way to an empty page", async ({ page }) => {
  await signIn(page);
  const asked = solvesRequests(page);
  const api = await stubSolverApi(page);
  await page.goto("/solutions");
  await booted(page);
  await expect.poll(() => asked.length).toBe(1);
  await expect(page.getByTestId("game-switch")).toHaveCount(0);
  // Not on a phone either, where it would be in the box's drawer.
  await openSolutionBox(page);
  await expect(page.getByTestId("game-switch")).toHaveCount(0);
  await expect(page.getByTestId("holdem-to-plo")).toHaveCount(0);
  expect(api.unhandled).toEqual([]);
});

test.describe("an account with a solved PLO spot", () => {
  test("desktop: the switch sits in the sim panel, Hold'em lit, and the page still fits", async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "the switch is the desktop form");
    await signIn(page);
    const asked = solvesRequests(page);
    const api = await stubSolverApi(page, { ploSolves: PLO_SOLVES });
    await page.goto("/solutions");
    await booted(page);

    const panel = page.locator('[data-intro-target="folder-selector"]');
    const gameSwitch = panel.getByTestId("game-switch");
    await expect(gameSwitch).toBeVisible();
    await expect(gameSwitch.locator('[aria-current="page"]')).toHaveText("Hold'em");
    const toPlo = gameSwitch.getByTestId("holdem-to-plo");
    await expect(toPlo).toHaveText("PLO");
    await expect(toPlo).toHaveAttribute("href", "/solutions/plo");

    // It took its room from the sim's name, not from the page: the panel is
    // the size it is without the switch, the name is still there beside it,
    // and nothing scrolls.
    const info = panel.getByRole("button", { name: "Solution info" });
    await expect(info).toBeVisible();
    const [switchBox, infoBox, panelBox] = await Promise.all([
      gameSwitch.boundingBox(),
      info.boundingBox(),
      panel.boundingBox(),
    ]);
    expect(panelBox!.width).toBe(248);
    expect(infoBox!.x + infoBox!.width).toBeLessThanOrEqual(switchBox!.x);
    expect(switchBox!.x + switchBox!.width).toBeLessThanOrEqual(panelBox!.x + panelBox!.width);
    const fit = await overflow(page);
    expect(fit.x).toBe(0);
    expect(fit.y).toBeLessThanOrEqual(1);

    // A yes is remembered, so the next load draws the switch without asking.
    expect(asked).toHaveLength(1);
    await page.reload();
    await booted(page);
    await expect(panel.getByTestId("game-switch")).toBeVisible();
    expect(asked).toHaveLength(1);
    expect(api.unhandled).toEqual([]);

    // And it goes where it says, to the page with the way back.
    await panel.getByTestId("holdem-to-plo").click();
    await expect(page).toHaveURL(/\/solutions\/plo(\?|$)/);
    await expect(page.getByTestId("plo-to-holdem")).toHaveAttribute("href", "/solutions");
  });

  test("phone: the box stays one narrow card, and the switch heads its drawer", async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "the drawer is the phone form");
    await signIn(page);
    const api = await stubSolverApi(page, { ploSolves: PLO_SOLVES });
    await page.goto("/solutions");
    await booted(page);

    const panel = page.locator('[data-intro-target="folder-selector"]');
    await expect(panel.getByTestId("game-switch")).toHaveCount(0);
    expect((await panel.boundingBox())!.width).toBe(96);
    expect((await overflow(page)).x).toBe(0);

    await openSolutionBox(page);
    const gameSwitch = page.getByTestId("solution-drawer").getByTestId("game-switch");
    await expect(gameSwitch.locator('[aria-current="page"]')).toHaveText("Hold'em");
    const toPlo = gameSwitch.getByTestId("holdem-to-plo");
    await expect(toPlo).toHaveText("PLO");
    await expect(toPlo).toHaveAttribute("href", "/solutions/plo");
    // A thing to tap, not a label: at least a thumb's height.
    expect((await toPlo.boundingBox())!.height).toBeGreaterThanOrEqual(28);
    expect(api.unhandled).toEqual([]);

    await toPlo.click();
    await expect(page).toHaveURL(/\/solutions\/plo(\?|$)/);
    // The drawer went with the page it belonged to, and the way back is in
    // this page's.
    await expect(page.getByTestId("solution-drawer")).toHaveCount(0);
    await openSolutionBox(page);
    await expect(page.getByTestId("plo-to-holdem")).toHaveAttribute("href", "/solutions");
  });
});
