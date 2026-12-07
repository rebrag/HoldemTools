import { test, expect } from "@playwright/test";
import { handText } from "./shareHands";

/**
 * A recorded action may be tagged a snap or a tank. The replay says so in the
 * caption ("BTN tank raises to $6") and paces autoplay by it: a tank is waited
 * for - with a time bank draining under the caption, so the wait does not read
 * as a stall - and a snap lands almost at once.
 *
 * Opened through the shared-link route because it needs no session: one
 * anonymous fetch for the hand, answered here.
 */

const TOKEN = "tempotoken0123456789ab";

// Three-handed 1/2. BTN tanks and opens, the SB snap-calls, the BB folds; on
// the flop the SB checks, the BTN snap-bets and the SB tank-folds.
const HAND = handText({
  sb: "1",
  bb: "2",
  button: 0,
  hero: 0,
  seats: [
    ["", "200", ["As", "Kh"]],
    ["", "200", [null, null]],
    ["", "200", [null, null]],
  ],
  board: ["Ks", "7c", "2d"],
  actions: [
    ["raise", 6, "tank"],
    ["call", undefined, "snap"],
    ["fold"],
    ["check"],
    ["bet", 8, "snap"],
    ["fold", undefined, "tank"],
  ],
});

test.beforeEach(async ({ page }) => {
  await page.route("**/api/**", async (route) => {
    const body = route.request().url().includes("/api/shared/")
      ? JSON.stringify({ rawText: HAND })
      : "[]";
    await route.fulfill({ status: 200, contentType: "application/json", body });
  });
  await page.goto(`/hand-history/shared/${TOKEN}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: /^Seat BTN/ })).toBeVisible({ timeout: 15_000 });
});

test("stepping through shows the tag in each caption", async ({ page }) => {
  const next = page.getByRole("button", { name: "Next action" });
  const seen: string[] = [];
  for (const text of [
    "BTN tank raises to $6",
    "SB snap calls $5",
    "BB folds",
  ]) {
    await next.click();
    await expect(page.getByText(text, { exact: true })).toBeVisible();
    seen.push(text);
  }
  expect(seen).toHaveLength(3);
  // Nothing is waiting on anybody while the replay is paused.
  await expect(page.getByTestId("replay-tank")).toHaveCount(0);
});

test("autoplay waits out a tank, with a time bank, and a snap lands at once", async ({ page }) => {
  const tank = page.getByTestId("replay-tank");
  await expect(tank).toHaveCount(0);

  // A snap's caption is on screen for a third of a second, which a polling
  // assertion can miss: the page itself notes when each caption first shows.
  const CAPTIONS = ["BTN tank raises to $6", "SB snap calls $5", "BB folds"];
  await page.evaluate((captions) => {
    const seen: Record<string, number> = {};
    (window as unknown as { __seen: Record<string, number> }).__seen = seen;
    const look = () => {
      const text = document.body.innerText;
      for (const c of captions) if (!(c in seen) && text.includes(c)) seen[c] = performance.now();
    };
    new MutationObserver(look).observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }, CAPTIONS);

  const playedAt = await page.evaluate(() => performance.now());
  // Exact: the navbar's "Players" would answer to a loose "Play".
  await page.getByRole("button", { name: "Play", exact: true }).click();
  // The first action is the button's tank: the wait is shown as theirs.
  await expect(tank).toBeVisible();
  await expect(tank).toContainText("BTN is thinking");

  await page.waitForFunction(
    () => "BB folds" in (window as unknown as { __seen: Record<string, number> }).__seen,
    null,
    { timeout: 12_000 }
  );
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  const seen = await page.evaluate(
    () => (window as unknown as { __seen: Record<string, number> }).__seen
  );
  const [raise, call, fold] = CAPTIONS.map((c) => seen[c]);

  // A tank is held about three seconds where an ordinary step is one...
  expect(raise - playedAt).toBeGreaterThan(2_500);
  // ...a snap lands well inside that second...
  expect(call - raise).toBeLessThan(800);
  // ...and an untagged action still takes it.
  expect(fold - call).toBeGreaterThan(800);
  expect(fold - call).toBeLessThan(1_800);

  // Paused: no timer, and no time bank left behind.
  await expect(tank).toHaveCount(0);
});
