import { test, expect, type Page } from "@playwright/test";
import { stubSolverApi, type ApiStub } from "./fixtures/api";

/**
 * On a phone the recorder's controls column is docked to the bottom of the
 * viewport the same way the replayer docks its transport bar: a full-height
 * flex column with `mt-auto` on the last child, not a `fixed` overlay. Both
 * phases dock - the setup form and the action panel are the same column.
 *
 * From `lg` that column is beside the table rather than under it, and stays
 * top-aligned with the felt; bottom-docking a side column would only move the
 * dead space from below it to above it.
 *
 * The action panel's sizing row is deliberately short: 1/2 and Pot are the only
 * pot fractions worth a permanent button, All in sits beside them, and any other
 * size is typed (the - / + nudgers are gone).
 *
 * Snap and Tank are two pills in the Undo / Forward row. One tags the NEXT
 * action only: the buttons read "Snap call" while it is armed, and it clears
 * once that action is recorded.
 */

let api: ApiStub;

/** Distance from the controls column's bottom edge to the page container's, in
 *  CSS pixels - i.e. how far the panel sits off the bottom of the page. */
const dockGap = (page: Page) =>
  page.evaluate(() => {
    const controls = document.querySelector('[data-testid="hh-controls"]')!;
    const root = controls.closest(".max-w-6xl")!;
    const pad = parseFloat(getComputedStyle(root).paddingBottom);
    return root.getBoundingClientRect().bottom - pad - controls.getBoundingClientRect().bottom;
  });

test.beforeEach(async ({ page }) => {
  api = await stubSolverApi(page);
  await page.goto("/hand-history/create");
  await expect(page.getByRole("button", { name: /quick setup/i })).toBeVisible();
});

test.afterEach(() => {
  if (api) expect(api.unhandled).toEqual([]);
});

test("the setup panel is docked to the bottom of the page", async ({ page, isMobile }) => {
  test.skip(!isMobile, "single-column layout only; lg puts the panel beside the table");

  expect(await dockGap(page)).toBeLessThanOrEqual(1);
});

test("the action panel is docked to the bottom too", async ({ page, isMobile }) => {
  test.skip(!isMobile, "single-column layout only; lg puts the panel beside the table");

  await page.getByRole("button", { name: /Start/ }).click();
  await expect(page.getByRole("button", { name: "Fold" })).toBeVisible();

  expect(await dockGap(page)).toBeLessThanOrEqual(1);
});

test("on desktop the panel stays beside the table, top-aligned", async ({ page, isMobile }) => {
  test.skip(!!isMobile, "desktop-only counterpart to the docking assertions");

  const boxes = await page.evaluate(() => {
    const controls = document.querySelector('[data-testid="hh-controls"]')!;
    const table = controls.previousElementSibling!;
    const c = controls.getBoundingClientRect();
    const t = table.getBoundingClientRect();
    return { cTop: c.top, cLeft: c.left, tTop: t.top, tRight: t.right };
  });
  expect(boxes.cLeft).toBeGreaterThan(boxes.tRight - 1); // side by side
  expect(Math.abs(boxes.cTop - boxes.tTop)).toBeLessThanOrEqual(1); // not pushed down
});

test("a refused bet is explained on the panel's first line, and the panel does not grow", async ({
  page,
}) => {
  await page.getByRole("button", { name: /Start/ }).click();
  await expect(page.getByRole("button", { name: "Fold" })).toBeVisible();

  const controls = async () => {
    const b = (await page.getByTestId("hh-controls").boundingBox())!;
    return [b.x, b.y, b.width, b.height].map(Math.round).join(",");
  };
  const undo = async () => Math.round((await page.getByRole("button", { name: /Undo/ }).boundingBox())!.y);
  const before = { controls: await controls(), undo: await undo() };
  await expect(page.getByText(/^Stack /)).toBeVisible();

  // Less than the big blind is not a raise.
  await page.getByLabel("Raise to").fill("0.01");
  await page.getByRole("button", { name: /^Raise/ }).click();
  const refused = page.getByRole("alert").filter({ hasText: "Invalid bet" });
  await expect(refused).toBeVisible();
  await expect(page.getByLabel("Raise to")).toHaveAttribute("aria-invalid", "true");
  // It lies over the stack and pot, which keep their room unseen.
  await expect(page.getByText(/^Stack /)).toBeHidden();
  expect({ controls: await controls(), undo: await undo() }).toEqual(before);

  // Editing the amount takes it away again, and still nothing has moved.
  await page.getByLabel("Raise to").fill("6");
  await expect(refused).toHaveCount(0);
  await expect(page.getByText(/^Stack /)).toBeVisible();
  expect({ controls: await controls(), undo: await undo() }).toEqual(before);
});

test("saving the layout is said in a toast, and the link keeps its words", async ({ page }) => {
  const save = page.getByRole("button", { name: "Save layout" });
  const width = (await save.boundingBox())!.width;
  await save.click();

  await expect(page.getByTestId("toast")).toContainText("Layout saved");
  // It used to turn into "Saved", a different width, and slide its neighbours.
  await expect(save).toHaveText("Save layout");
  expect((await save.boundingBox())!.width).toBe(width);
  await expect(page.getByRole("button", { name: "Load layout" })).toBeVisible();
});

test("sizing offers 1/2, Pot and All in, a typed amount, and no nudgers", async ({ page }) => {
  await page.getByLabel("Small blind").fill("2");
  await page.getByLabel("Big blind").fill("5");
  await page.getByRole("button", { name: /Start/ }).click();

  const panel = page.locator('[data-testid="hh-controls"]');
  await expect(panel.getByRole("button", { name: "1/2", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Pot", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "All in", exact: true })).toBeVisible();
  // The two fractions that were only ever a nudge away are gone.
  await expect(panel.getByRole("button", { name: "1/4", exact: true })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "3/4", exact: true })).toHaveCount(0);

  await expect(panel.getByLabel("Increase")).toHaveCount(0);
  await expect(panel.getByLabel("Decrease")).toHaveCount(0);

  const size = panel.getByLabel("Raise to");
  const read = async () => Number(await size.inputValue());
  // The smallest legal raise over a big blind of 5 is to 10.
  expect(await read()).toBe(10);

  // All in is the largest sizing on offer - strictly above a pot-sized bet.
  await panel.getByRole("button", { name: "Pot", exact: true }).click();
  const pot = await read();
  await panel.getByRole("button", { name: "All in", exact: true }).click();
  expect(await read()).toBeGreaterThan(pot);

  // Any other size is typed, and the raise button says what it will record.
  await size.fill("35");
  await expect(panel.getByRole("button", { name: /^Raise/ })).toContainText("35");
});

test("the minimum re-raise is the size of the last raise", async ({ page }) => {
  await page.getByLabel("Table size").selectOption("3");
  await page.getByLabel("Small blind").fill("1");
  await page.getByLabel("Big blind").fill("2");
  await page.getByRole("button", { name: /Start/ }).click();

  const panel = page.locator('[data-testid="hh-controls"]');
  const size = panel.getByLabel("Raise to");
  // BTN opens to 6 (a raise of 4), the SB folds, the BB makes it 18 (a raise
  // of 12): the button may now re-raise to 30, not to 18 plus the BB's 16 chips.
  await size.fill("6");
  await panel.getByRole("button", { name: /^Raise/ }).click();
  await panel.getByRole("button", { name: "Fold", exact: true }).click();
  await expect(size).toHaveValue("10");
  await size.fill("18");
  await panel.getByRole("button", { name: /^Raise/ }).click();
  await expect(size).toHaveValue("30");

  // Below the minimum is refused, with the range it has to be in.
  await size.fill("29");
  await panel.getByRole("button", { name: /^Raise/ }).click();
  await expect(panel.getByRole("alert")).toContainText("30");
});

test("Snap and Tank tag the next action and then clear", async ({ page }) => {
  await page.getByRole("button", { name: /Start/ }).click();

  const panel = page.locator('[data-testid="hh-controls"]');
  const snap = panel.getByRole("button", { name: "Snap", exact: true });
  const tank = panel.getByRole("button", { name: "Tank", exact: true });
  await expect(snap).toHaveAttribute("aria-pressed", "false");
  await expect(tank).toHaveAttribute("aria-pressed", "false");

  const fold = panel.getByRole("button", { name: "Fold", exact: true });
  const plainHeight = (await fold.boundingBox())!.height;

  // Armed: every action button says what it is about to record.
  await snap.click();
  await expect(snap).toHaveAttribute("aria-pressed", "true");
  // ...on one line, so the row under the thumb does not grow.
  const armed = (await panel.getByRole("button", { name: "Snap fold", exact: true }).boundingBox())!;
  expect(Math.abs(armed.height - plainHeight)).toBeLessThanOrEqual(1);
  await expect(panel.getByRole("button", { name: "Snap fold", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: /^Snap call/ })).toBeVisible();
  await expect(panel.getByRole("button", { name: /^Snap raise/ })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Fold", exact: true })).toHaveCount(0);

  // One at a time: Tank replaces Snap, and a second tap takes it off.
  await tank.click();
  await expect(snap).toHaveAttribute("aria-pressed", "false");
  await expect(panel.getByRole("button", { name: "Tank fold", exact: true })).toBeVisible();
  await tank.click();
  await expect(panel.getByRole("button", { name: "Fold", exact: true })).toBeVisible();

  // Spent by the action it was armed for: the next player's is ordinary.
  await tank.click();
  await panel.getByRole("button", { name: /^Tank call/ }).click();
  await expect(tank).toHaveAttribute("aria-pressed", "false");
  await expect(panel.getByRole("button", { name: "Fold", exact: true })).toBeVisible();
});
