import { expect, type Page } from "@playwright/test";

/**
 * The solution box at the head of the line strip, on /solutions and on
 * /solutions/plo (src/pages/solver/SolutionBox.tsx).
 *
 * From Tailwind's `sm` it is a panel with its controls on it. On a phone it
 * is one narrow card, and the controls are in the drawer the card opens. A
 * spec that wants a control says so through these, and so runs on both.
 */
export const solutionBox = (page: Page) => page.locator('[data-testid="sim-box"], [data-testid="plo-solve"]');

export const solutionDrawer = (page: Page) => page.getByTestId("solution-drawer");

/** Puts the box's controls on screen: nothing to do on the panel, a tap on
 *  the card on a phone. */
export const openSolutionBox = async (page: Page, timeout = 45_000) => {
  const box = solutionBox(page);
  await expect(box).toBeVisible({ timeout });
  if ((await box.getAttribute("data-layout")) !== "card") return;
  if ((await solutionDrawer(page).count()) > 0) return;
  await box.click();
  await expect(solutionDrawer(page)).toBeVisible();
};

/** Shuts the phone's drawer again, so the page under it can be clicked. */
export const closeSolutionBox = async (page: Page) => {
  if ((await solutionDrawer(page).count()) === 0) return;
  await page.keyboard.press("Escape");
  await expect(solutionDrawer(page)).toHaveCount(0);
};

/** Opens the Solution Library from wherever the box keeps its button. */
export const openSolutionLibrary = async (page: Page) => {
  await openSolutionBox(page);
  await page.getByRole("button", { name: /solution library/i }).click();
};
