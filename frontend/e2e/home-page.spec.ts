import { existsSync } from "node:fs";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { HERO, MORE_TOOLS, TOOLS } from "../src/pages/home/content";
import { FLOP_DEAL, HERO_MEDIA, TOOL_ART } from "../src/pages/home/media";
import { DEVICE_SPEED_KEY, type DeviceSpeed } from "../src/lib/deviceSpeed";

/**
 * The homepage's art (src/pages/home/media.ts, ASSETS.md): what each kind of
 * visitor is sent. Also its sections, which follow the navbar, and the numbers
 * and words on it that are facts about poker.
 */

async function openHome(page: Page): Promise<string[]> {
  const media: string[] = [];
  page.on("request", (r) => {
    const { pathname } = new URL(r.url());
    if (pathname.startsWith("/home/")) media.push(pathname);
  });
  // The warm-up request has nothing to do with this page's looks (Homepage.tsx).
  await page.addInitScript(() => {
    window.localStorage.setItem("ht_sql_warmup_last_hit_v1", String(Date.now()));
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  return media;
}

/** What the browser remembers about its own machine, so a spec does not depend
 *  on how busy the one running it is. */
const rememberSpeed = (page: Page, speed: DeviceSpeed) =>
  page.addInitScript(
    ([key, value]) => window.localStorage.setItem(key, JSON.stringify({ speed: value, at: Date.now() })),
    [DEVICE_SPEED_KEY, speed],
  );

/** The CSS animations on the page that run for as long as it is open. */
const endless = (page: Page) =>
  page.evaluate(() =>
    document
      .getAnimations()
      .filter((a) => a.playState === "running" && a.effect?.getComputedTiming().iterations === Infinity)
      .map((a) => (a.effect as KeyframeEffect).target)
      .filter((el) => el?.closest("main"))
      .map((el) => el!.getAttribute("class")),
  );

const isMobile = (page: Page) => page.viewportSize()!.width < 768;

// The flop deal is off the page but kept for use elsewhere, frames and all.
test("every file the media config names is there", () => {
  const sets = [FLOP_DEAL.desktop, FLOP_DEAL.mobile];
  const urls = [
    HERO_MEDIA.video.src,
    ...[HERO_MEDIA.poster, FLOP_DEAL.still].flatMap((s) => [s.desktop.src, s.mobile.src]),
    ...Object.values(TOOL_ART).map((a) => a.src),
    ...sets.flatMap((s) => Array.from({ length: s.count }, (_, i) => s.frame(i))),
  ];
  const missing = urls.filter((u) => !existsSync(path.join("public", u.split("?")[0])));
  expect(missing).toEqual([]);
});

test("the numbered sections are the navbar's tools, in its order", async ({ page }) => {
  await openHome(page);
  const main = page.getByRole("main");
  expect(TOOLS.map((t) => t.route)).toEqual(["/bankroll", "/hand-history", "/players", "/solver"]);
  await expect(main.locator("section > span[aria-hidden]")).toHaveText(["01", "02", "03", "04"]);
  await expect(main.locator("section h2")).toHaveText([...TOOLS.map((t) => t.name), "More tools", /second look/]);
  for (const tool of TOOLS) {
    await expect(main.getByRole("link", { name: tool.cta })).toHaveAttribute("href", tool.route);
  }
  await expect(main.getByRole("link", { name: "Browse Solutions" })).toHaveAttribute("href", "/solutions/nlh");
  for (const tool of MORE_TOOLS) {
    await expect(main.getByRole("link", { name: tool.cta })).toHaveAttribute("href", tool.route);
  }
});

test("the replayed hand's pot is the sum of its bets", async ({ page }) => {
  // Reduced motion (this project's default) rests the card on the river.
  await openHome(page);
  const card = page.getByText("Hand replay").locator("xpath=ancestor::div[2]");
  await expect(card.getByText("BTN bets 14bb")).toBeAttached();
  // 0.5 (SB) + 2.5 + 2.5 before the flop, 1.8 twice on it, 6 twice on the turn;
  // the river bet is not called.
  const pot = 0.5 + 2.5 * 2 + 1.8 * 2 + 6 * 2;
  await expect(card.getByText(`${pot.toFixed(1)}bb`)).toBeAttached();
});

test("169 is a count of starting hands", async ({ page }) => {
  await openHome(page);
  await expect(page.getByText("169 starting hands")).toBeVisible();
  await expect(page.getByText("Starting hands", { exact: true })).toBeVisible();
  await expect(page.getByText(/169 combos|preflop combos/i)).toHaveCount(0);
});

test("the headline's gradient is painted down to its descenders", async ({ page }) => {
  await openHome(page);
  const short = await page.locator("h1 span").evaluateAll((words) => {
    const ctx = document.createElement("canvas").getContext("2d")!;
    return words
      .filter((w) => getComputedStyle(w).webkitTextFillColor === "rgba(0, 0, 0, 0)")
      .map((w) => {
        const style = getComputedStyle(w);
        ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
        const m = ctx.measureText(w.textContent ?? "");
        const line = parseFloat(style.lineHeight);
        const below = line - (line - m.fontBoundingBoxAscent - m.fontBoundingBoxDescent) / 2 - m.fontBoundingBoxAscent;
        const room = below + parseFloat(style.paddingBottom);
        return { word: w.textContent, spare: room - m.actualBoundingBoxDescent };
      });
  });
  expect(short.length).toBe(HERO.titleAccent.split(" ").length);
  for (const { word, spare } of short) expect(spare, word ?? "").toBeGreaterThanOrEqual(0);
});

test("reduced motion gets stills: no loop, and nothing of the flop deal", async ({ page }) => {
  const media = await openHome(page);
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
  await expect(page.getByRole("link", { name: "Start the Course" })).toBeVisible();
  await expect(page.locator("main video, main canvas")).toHaveCount(0);
  expect(media.filter((u) => /\.mp4$|flop-deal/.test(u))).toEqual([]);
});

test("the art is hidden from assistive technology", async ({ page }) => {
  await openHome(page);
  const exposed = await page
    .locator('main img[src*="/home/"], main video, main canvas')
    .evaluateAll((els) => els.filter((e) => !e.closest('[aria-hidden="true"]')).length);
  expect(exposed).toBe(0);
});

test.describe("with motion", () => {
  test.use({ contextOptions: { reducedMotion: "no-preference" } });

  test("the hero loop is for desktops, and holds still once the page is scrolled", async ({ page }) => {
    await rememberSpeed(page, "ok");
    const media = await openHome(page);
    const video = page.getByTestId("hero-backdrop").locator("video");
    if (isMobile(page)) {
      await page.waitForLoadState("load");
      await page.waitForTimeout(2500);
      await expect(video).toHaveCount(0);
      expect(media.filter((u) => u.endsWith(".mp4"))).toEqual([]);
      expect(media.filter((u) => u.includes("hero-poster-desktop"))).toEqual([]);
      return;
    }
    const paused = () => video.evaluate((v: HTMLVideoElement) => v.paused);
    await expect.poll(paused).toBe(false);
    await page.evaluate(() => window.scrollTo({ top: 200, behavior: "instant" }));
    await expect.poll(paused).toBe(true);
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    await expect.poll(paused).toBe(false);
  });

  test("a phone or a slow computer rests; a computer that keeps up does not", async ({ page }) => {
    if (!isMobile(page)) {
      await rememberSpeed(page, "ok");
      await openHome(page);
      await expect.poll(async () => (await endless(page)).length).toBeGreaterThan(0);
      await rememberSpeed(page, "weak");
    }
    const media = await openHome(page);
    await page.waitForLoadState("load");
    // Longer than the loop's wait for an idle page and the grid's swap.
    const caption = page.getByText("169 starting hands").locator("xpath=preceding-sibling::div");
    const before = await caption.innerText();
    await page.waitForTimeout(4500);
    expect(await caption.innerText()).toBe(before);
    expect(await endless(page)).toEqual([]);
    expect(media.filter((u) => u.endsWith(".mp4"))).toEqual([]);
    // The word strip is a row to swipe instead.
    const strip = page.locator("main .marquee-mask");
    expect(await strip.evaluate((el) => el.scrollWidth > el.clientWidth && getComputedStyle(el).overflowX)).toBe("auto");
  });

  test("a computer that cannot keep up is noticed, and remembered", async ({ page }) => {
    test.skip(isMobile(page), "phones rest without being measured");
    // Twenty frames a second, whatever the machine running this can do.
    await page.addInitScript(() => {
      window.requestAnimationFrame = (cb) => window.setTimeout(() => cb(performance.now()), 50);
      window.cancelAnimationFrame = (id) => window.clearTimeout(id);
    });
    await openHome(page);
    const video = page.getByTestId("hero-backdrop").locator("video");
    await expect(video).toHaveCount(1);
    await expect(video).toHaveCount(0);
    expect(await endless(page)).toEqual([]);
    const stored = await page.evaluate((key) => window.localStorage.getItem(key), DEVICE_SPEED_KEY);
    expect(JSON.parse(stored!).speed).toBe("weak");
  });
});
