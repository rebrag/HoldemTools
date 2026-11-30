import { test, expect, type Page } from "@playwright/test";
import { stubSolverApi } from "./fixtures/api";

/**
 * The navbar's one arrangement, at every width: brand on the far left, the
 * tool pills on the right, the menu last.
 *
 * Five tools, a wordmark and a hamburger do not fit a 360px phone, so the
 * wordmark has to drop out - on its own, before anything overlaps or the bar
 * scrolls - leaving the logo. Nothing here depends on a breakpoint: the brand
 * takes whatever width the tools leave and the wordmark wraps out of a
 * fixed-height row when that is not enough. So these check the outcome at the
 * five widths that matter rather than a class name.
 */

/* Geometry, not pixels: one project is enough, and it sets its own viewport. */
test.skip(({ isMobile }) => !!isMobile, "sets its own viewport - desktop project only");

const WIDTHS = [360, 390, 768, 1024, 1440] as const;
const TOOLS = ["Bankroll Tracker", "Hand Histories", "Players", "Solutions", "Solver"];

async function openAt(page: Page, width: number, path = "/") {
  await page.setViewportSize({ width, height: 800 });
  await page.addInitScript(() => window.localStorage.setItem("tourSeen", "1"));
  await stubSolverApi(page);
  await page.goto(path);
  await expect(page.getByRole("group", { name: "Tools" })).toBeVisible();
}

const box = async (page: Page, selector: string) => {
  const b = await page.locator(selector).first().boundingBox();
  if (!b) throw new Error(`${selector} has no box`);
  return b;
};

/** Is the element actually painted inside its clipping ancestors? A wordmark
 *  that wrapped out of the brand's fixed-height row still "exists" and still
 *  has a box - it is just below the row's clip. */
const paintedInside = (page: Page, testId: string, clipTestId: string) =>
  page.evaluate(
    ([id, clipId]) => {
      const el = document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect();
      const clip = document.querySelector(`[data-testid="${clipId}"]`)!.getBoundingClientRect();
      return el.top >= clip.top - 0.5 && el.bottom <= clip.bottom + 0.5 && el.right <= clip.right + 0.5;
    },
    [testId, clipTestId]
  );

for (const width of WIDTHS) {
  test(`${width}px: brand left, five tools, menu last - nothing overlaps or scrolls`, async ({ page }) => {
    await openAt(page, width);

    const nav = await box(page, "nav");
    const brand = await box(page, '[data-testid="nav-brand"]');
    const logo = await box(page, '[data-testid="nav-brand"] img');
    const tools = await box(page, '[role="group"][aria-label="Tools"]');
    const menu = await box(page, 'button[aria-label="Open menu"]');

    // Order, left to right: brand, tools, menu.
    expect(brand.x).toBeLessThan(tools.x);
    expect(logo.x + logo.width).toBeLessThanOrEqual(tools.x);
    expect(tools.x + tools.width).toBeLessThanOrEqual(menu.x);
    // The logo is at the far left and the menu at the far right.
    expect(logo.x).toBeLessThan(32);
    expect(nav.width - (menu.x + menu.width)).toBeLessThan(32);

    // All five tools, in order, each a real target that is on screen.
    const buttons = page.getByRole("group", { name: "Tools" }).getByRole("button");
    await expect(buttons).toHaveCount(5);
    const xs: number[] = [];
    for (let i = 0; i < 5; i++) {
      await expect(buttons.nth(i)).toHaveAccessibleName(TOOLS[i]);
      const b = (await buttons.nth(i).boundingBox())!;
      expect(b.x).toBeGreaterThanOrEqual(0);
      expect(b.x + b.width).toBeLessThanOrEqual(width);
      expect(b.width).toBeGreaterThanOrEqual(32);
      xs.push(b.x);
    }
    expect([...xs].sort((a, b) => a - b)).toEqual(xs);

    // Nothing scrolls sideways: not the page, and not the bar.
    const overflow = await page.evaluate(() => ({
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      nav: (() => {
        const row = document.querySelector("nav > div")!;
        return row.scrollWidth - row.clientWidth;
      })(),
    }));
    expect(overflow.page).toBeLessThanOrEqual(0);
    expect(overflow.nav).toBeLessThanOrEqual(0);

    // The wordmark: whole or absent, never half, and never under the tools.
    const wordmarkShown = await paintedInside(page, "nav-wordmark", "nav-brand");
    if (width === 360) {
      // By arithmetic it cannot fit here; the logo stands alone.
      expect(wordmarkShown).toBe(false);
    }
    if (width >= 768) expect(wordmarkShown).toBe(true);
    if (wordmarkShown) {
      const word = await box(page, '[data-testid="nav-wordmark"]');
      expect(word.x).toBeGreaterThanOrEqual(logo.x + logo.width);
      expect(word.x + word.width).toBeLessThanOrEqual(tools.x);
    }

    // Labels: icon-only below lg, icon plus label from lg up.
    const label = buttons.nth(0).locator("span", { hasText: "Bankroll Tracker" });
    if (width >= 1024) await expect(label).toBeVisible();
    else await expect(label).toBeHidden();
  });
}

test("there is one brand element, and it links home", async ({ page }) => {
  await openAt(page, 1440);
  await expect(page.getByRole("link", { name: "HoldemTools Home" })).toHaveCount(1);
  await expect(page.getByTestId("nav-brand")).toHaveAttribute("href", "/");
  await expect(page.locator('nav img[src="/logo-icon.png"]')).toHaveCount(1);
});

for (const width of [360, 1440] as const) {
  test(`${width}px: the menu opens under the hamburger, anchored right`, async ({ page }) => {
    await openAt(page, width);
    const menu = await box(page, 'button[aria-label="Open menu"]');
    await page.getByRole("button", { name: "Open menu" }).click();

    const panel = page.getByRole("dialog", { name: "Menu" });
    await expect(panel).toBeVisible();
    const p = (await panel.boundingBox())!;
    // Below the bar, its right edge on the hamburger's, and wholly on screen.
    expect(p.y).toBeGreaterThanOrEqual(menu.y + menu.height);
    expect(Math.abs(p.x + p.width - (menu.x + menu.width))).toBeLessThanOrEqual(2);
    expect(p.x).toBeGreaterThanOrEqual(0);

    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  });
}

test("Players and Solver are their own sections, and Solver is no longer Solutions", async ({ page }) => {
  await openAt(page, 1440, "/solver");
  const tool = (name: string) => page.getByRole("group", { name: "Tools" }).getByRole("button", { name });

  // /solver used to redirect to /solutions and light the Solutions pill.
  await expect(page).toHaveURL(/\/solver$/);
  await expect(tool("Solver")).toHaveAttribute("aria-current", "page");
  await expect(tool("Solutions")).not.toHaveAttribute("aria-current", "page");

  await tool("Players").click();
  await expect(page).toHaveURL(/\/players$/);
  await expect(tool("Players")).toHaveAttribute("aria-current", "page");
  await expect(tool("Hand Histories")).not.toHaveAttribute("aria-current", "page");

  await tool("Solutions").click();
  await expect(page).toHaveURL(/\/solutions$/);
  await expect(tool("Solutions")).toHaveAttribute("aria-current", "page");
  await expect(tool("Solver")).not.toHaveAttribute("aria-current", "page");

  await tool("Solver").click();
  await expect(page).toHaveURL(/\/solver$/);
});

test("the old roster URL lands on /players", async ({ page }) => {
  await openAt(page, 1024, "/hand-history/players");
  await expect(page).toHaveURL(/\/players$/);
  await expect(
    page.getByRole("group", { name: "Tools" }).getByRole("button", { name: "Players" })
  ).toHaveAttribute("aria-current", "page");
});
