import { test, expect } from "./fixtures/readOnly";

/**
 * The Players page against the account's real roster: a player opens in place
 * at /players/:playerId with their hands listed, and their photo enlarges.
 *
 * The routing, the two layouts and the hand selection are pinned hermetically
 * in e2e/players-page.spec.ts. What only this lane can reach is real data:
 * hands recorded by the real recorder rather than a fixture payload, and a
 * photo, which sits behind an [Authorize] endpoint the mocked suite does not
 * serve. Real data drifts, so assertions stay loose - the hands section
 * settles into a list or its empty state (never a stuck spinner), and the
 * lightbox is only exercised when the first player happens to have a photo.
 */
test("a player opens in place with their hands, and their photo enlarges", async ({
  page,
}) => {
  // The address the page used to live at still resolves.
  await page.goto("/hand-history/players");
  await expect(page).toHaveURL(/\/players$/);

  const firstRow = page.getByRole("navigation", { name: "Players" }).getByRole("link").first();
  await expect(firstRow).toBeVisible({ timeout: 20_000 });
  await firstRow.click();

  // The selection is the URL, and the editor is the page - not a dialog.
  await expect(page).toHaveURL(/\/players\/[^/]+$/);
  const details = page.getByRole("region", { name: "Player details" });
  await expect(details).toBeVisible();
  await expect(details.getByLabel("Name", { exact: true })).not.toHaveValue("");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // The hands section resolves to rows or to one of its empty notes.
  const hands = page.getByRole("region", { name: "Hands" });
  await expect(hands).toBeVisible();
  await expect(
    hands
      .getByTestId("player-hand")
      .first()
      .or(hands.getByText(/No hands (link|where) /))
  ).toBeVisible({ timeout: 20_000 });

  // The filter is always offered, and narrowing can only shorten the list.
  const rows = hands.getByTestId("player-hand");
  const all = await rows.count();
  await hands.getByRole("switch", { name: "Showed cards only" }).click();
  await expect(async () => expect(await rows.count()).toBeLessThanOrEqual(all)).toPass();

  const view = details.getByRole("button", { name: "View photo" });
  if ((await view.count()) === 0) {
    // No photo on this player: tapping the avatar is still the "add" path.
    await expect(details.getByRole("button", { name: "Add photo" })).toBeVisible();
    return;
  }

  await view.click();
  const lightbox = page.getByRole("dialog", { name: /, enlarged$/ });
  await expect(lightbox).toBeVisible();
  await expect(lightbox.locator("img")).toBeVisible();

  // Escape closes the lightbox and leaves the player where it was.
  await page.keyboard.press("Escape");
  await expect(lightbox).toBeHidden();
  await expect(details).toBeVisible();
  await expect(page).toHaveURL(/\/players\/[^/]+$/);
});
