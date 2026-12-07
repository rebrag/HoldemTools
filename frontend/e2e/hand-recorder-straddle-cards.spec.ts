import { test, expect, type Page } from "@playwright/test";
import { stubSolverApi, type ApiStub } from "./fixtures/api";
import { handText } from "./shareHands";

/**
 * Three things on the recorder's setup table.
 *
 * The straddle chip: an outlined chip where a seat's bet goes, which posts
 * that seat's straddle in one tap, where it used to take opening the seat's
 * sheet and ticking a box. Once posted there is no chip: the posted chips are
 * the button, and a tap on them takes the straddle back.
 *
 * The rock: an "Auto 3rd blind" that is not a position. Whoever won the last
 * pot posts it, so a table set up from the last saved hand already has it on
 * that hand's winner; on a first hand the same chip hands it to a seat. Once
 * a seat holds it, the others straddle past it like any other 3rd blind.
 *
 * The card-entry style: Keypad (the default), Grid or Type, one remembered
 * choice shared by the seat sheet and the board sheet.
 */

let api: ApiStub;

const open = async (page: Page, opts: Parameters<typeof stubSolverApi>[1] = {}) => {
  api = await stubSolverApi(page, opts);
  await page.goto("/hand-history/create");
  await expect(page.getByRole("button", { name: /quick setup/i })).toBeVisible();
};

const controls = (page: Page) => page.locator('[data-testid="hh-controls"]');
const chipsOn = (page: Page) => page.locator('[data-seat-chip="on"]');

test.afterEach(() => {
  if (api) expect(api.unhandled).toEqual([]);
});

test.describe("the straddle chip", () => {
  test("posts a seat's straddle in one tap, without opening the seat", async ({ page }) => {
    await open(page);
    await expect(chipsOn(page)).toHaveCount(0);
    await expect(page.getByText(/^Str [\d.]+$/)).toHaveCount(0);

    await page.getByRole("button", { name: "Straddle from UTG", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(page.getByText(/^Str [\d.]+$/)).toBeVisible();
    // The posted chips are the button now, and the outlined chip is gone.
    const on = page.getByRole("button", { name: "Remove UTG's straddle", exact: true });
    await expect(on).toHaveAttribute("aria-pressed", "true");
    await expect(on).toContainText(/Str [\d.]+/);
    await expect(chipsOn(page)).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Straddle from UTG", exact: true })).toHaveCount(0);

    // The seat's own sheet agrees: its box is already ticked.
    await page.getByRole("button", { name: "Seat UTG", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByLabel("Posts a 3rd blind")).toBeChecked();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    // And one more tap takes it back.
    await on.click();
    await expect(chipsOn(page)).toHaveCount(0);
    await expect(page.getByText(/^Str [\d.]+$/)).toHaveCount(0);
  });

  test("is only there while the table is being set up", async ({ page }) => {
    await open(page);
    await expect(page.locator("[data-seat-chip]").first()).toBeVisible();
    await page.getByRole("button", { name: /Start/ }).click();
    await expect(controls(page).getByRole("button", { name: "Fold" })).toBeVisible();
    await expect(page.locator("[data-seat-chip]")).toHaveCount(0);
  });
});

test.describe("the rock", () => {
  test("on a first hand a seat's chip hands it over, and the others straddle past it", async ({
    page,
  }) => {
    await open(page);
    await page.getByLabel("Auto 3rd blind").selectOption("rock");
    await expect(page.getByTestId("rock-hint")).toBeVisible();
    await expect(page.getByText(/^Rock [\d.]+$/)).toHaveCount(0);

    await page.getByRole("button", { name: "Give CO the rock", exact: true }).click();
    await expect(page.getByTestId("rock-hint")).toBeHidden();
    await expect(page.getByText(/^Rock [\d.]+$/)).toHaveCount(1);
    // The rock's chips are named for what a tap on them does.
    await expect(chipsOn(page)).toHaveAttribute("aria-label", "Take the rock off CO");

    // Held: the other seats are offered a straddle over it, not the rock.
    await expect(page.getByRole("button", { name: "Give BTN the rock", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Straddle from BTN", exact: true }).click();
    await expect(page.getByText(/^Rock [\d.]+$/)).toHaveCount(1);
    await expect(page.getByText(/^2Str [\d.]+$/)).toHaveCount(1);
    await expect(chipsOn(page)).toHaveCount(2);

    // Taken off its holder it is nobody's again: the straddle behind it moves
    // up, and the hint is back until another seat is handed it.
    await page.getByRole("button", { name: "Take the rock off CO", exact: true }).click();
    await expect(page.getByText(/^Rock [\d.]+$/)).toHaveCount(0);
    await expect(page.getByText(/^Str [\d.]+$/)).toHaveCount(1);
    await expect(page.getByTestId("rock-hint")).toBeVisible();
    await page.getByRole("button", { name: "Give HJ the rock", exact: true }).click();
    await expect(page.getByText(/^Rock [\d.]+$/)).toHaveCount(1);
    await expect(page.getByText(/^2Str [\d.]+$/)).toHaveCount(1);
    await expect(page.getByTestId("rock-hint")).toBeHidden();
  });

  test("a table set up from the last hand has it on that hand's winner", async ({ page }) => {
    // Four-handed 1/2, the rock on seat 3. Left of it acts first: the button
    // folds, the SB (seat 1) raises and everyone folds. Seat 1 won the pot.
    const last = handText({
      sb: "1",
      bb: "2",
      button: 0,
      hero: 0,
      seats: [
        ["", "200", [null, null]],
        ["", "200", [null, null]],
        ["", "200", [null, null]],
        ["", "200", [null, null]],
      ],
      board: [],
      setup: (s) => {
        s.autoThirdBlind = "rock";
        s.rockSeat = 3;
      },
      actions: [["fold"], ["raise", 15], ["fold"], ["fold"]],
    });
    // Signed in, so the newest saved hand comes from the (stubbed) API.
    await page.addInitScript(() => window.localStorage.setItem("ht_dev_signed_in", "true"));
    await open(page, {
      handHistories: [{ id: 1, rawText: last, createdAt: new Date().toISOString() }],
    });

    // The button moved on to seat 1, which also won: the button posts the rock.
    await expect(page.getByLabel("Auto 3rd blind")).toHaveValue("rock");
    await expect(chipsOn(page)).toHaveAttribute("aria-label", "Take the rock off BTN");
    await expect(page.getByText(/^Rock 5$/)).toBeVisible();
    await expect(page.getByTestId("rock-hint")).toBeHidden();

    // The rock acts last, so the hand starts on its left: the small blind,
    // where an ordinary four-handed hand starts under the gun.
    const saved = page.waitForRequest(
      (r) => r.method() === "POST" && new URL(r.url()).pathname.endsWith("/api/handhistory")
    );
    await page.getByRole("button", { name: /Start/ }).click();
    const panel = controls(page);
    await expect(panel).toContainText("(SB)");
    await panel.getByRole("button", { name: "Snap", exact: true }).click();
    await panel.getByRole("button", { name: "Snap fold", exact: true }).click();
    await panel.getByRole("button", { name: "Fold", exact: true }).click();
    await panel.getByRole("button", { name: "Tank", exact: true }).click();
    await panel.getByRole("button", { name: "Tank fold", exact: true }).click();

    // The saved text names the rock and each tagged action.
    const text: string = (await saved).postDataJSON().rawText;
    expect(text).toContain("posts the rock $5");
    expect(text).toContain("SB snap folds");
    expect(text).toContain("tank folds");
  });
});

test.describe("card entry", () => {
  test("the board takes cards from the keypad, the grid or the keyboard", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Edit board" }).click();
    const dialog = page.getByRole("dialog");
    const mode = dialog.getByRole("radiogroup", { name: "Card entry" });
    await expect(mode.getByRole("radio", { name: "Keypad" })).toBeChecked();

    // Keypad: a rank, then a suit.
    await dialog.getByRole("button", { name: "A", exact: true }).click();
    await dialog.getByRole("button", { name: "suit ♥" }).click();
    await expect(dialog.getByRole("button", { name: "Remove Ah" })).toBeVisible();

    // Grid: one tap a card, and the card already placed is spoken for.
    await mode.getByRole("radio", { name: "Grid" }).click();
    await expect(dialog.getByRole("button", { name: "Ah", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    await dialog.getByRole("button", { name: "Kd", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Remove Kd" })).toBeVisible();

    // Typed: the whole board restated, in order.
    await mode.getByRole("radio", { name: "Type" }).click();
    const typed = dialog.getByLabel("Board cards");
    await expect(typed).toHaveValue("AhKd");
    await expect(dialog).toContainText("Type the flop card.");
    await typed.fill("ahkd7c");
    await expect(dialog.getByRole("button", { name: "Remove 7c" })).toBeVisible();
    // A half-typed card waits; a card that is not one says so.
    await typed.fill("ahkd7c2");
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await typed.fill("ahkd7cxx");
    await expect(dialog.getByRole("alert")).toBeVisible();
    await typed.fill("ahkd7c2s");
    await expect(dialog.getByRole("button", { name: "Remove 2s" })).toBeVisible();

    // Enter is Done.
    await typed.press("Enter");
    await expect(dialog).toBeHidden();
  });

  test("the choice is remembered and shared with the seat sheet", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: "Edit board" }).click();
    let dialog = page.getByRole("dialog");
    await dialog.getByRole("radiogroup", { name: "Card entry" }).getByRole("radio", { name: "Type" }).click();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();

    await page.reload();
    await expect(page.getByRole("button", { name: /quick setup/i })).toBeVisible();

    await page.getByRole("button", { name: "Seat BTN", exact: true }).click();
    dialog = page.getByRole("dialog");
    const mode = dialog.getByRole("radiogroup", { name: "Card entry" });
    await expect(mode.getByRole("radio", { name: "Type" })).toBeChecked();
    const typed = dialog.getByLabel("BTN hole cards");
    await typed.fill("AsKs");
    await expect(dialog.getByRole("button", { name: "Remove As" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Remove Ks" })).toBeVisible();
    // A third card is one too many for a hold'em hand.
    await typed.fill("AsKsQs");
    await expect(dialog.getByRole("alert")).toContainText("At most 2 cards");

    // The grid, here too.
    await mode.getByRole("radio", { name: "Grid" }).click();
    await dialog.getByRole("button", { name: "As", exact: true }).click(); // take it back
    await expect(dialog.getByRole("button", { name: "Remove As" })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Qh", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Remove Qh" })).toBeVisible();
  });
});
