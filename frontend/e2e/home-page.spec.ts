import { existsSync } from "node:fs";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { evaluateCardCodes } from "phe";
import { FLOP_DEAL, HERO_MEDIA, TOOL_ART } from "../src/pages/home/media";
import { MATCHUPS, type Card } from "../src/pages/home/previews/equityMatchups";

/**
 * The homepage's art (src/pages/home/media.ts, ASSETS.md): what each kind of
 * visitor is sent, and that the scroll moment follows the scroll. Also the
 * numbers and words on it that are facts about poker.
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

const isMobile = (page: Page) => page.viewportSize()!.width < 768;

/** Scroll so `fraction` of the pinned section has gone by. */
async function scrollThroughDeal(page: Page, fraction: number): Promise<void> {
  await page.evaluate((f) => {
    const el = document.querySelector('[data-testid="flop-deal"]') as HTMLElement;
    const top = el.getBoundingClientRect().top + window.scrollY;
    window.scrollTo({ top: top + (el.offsetHeight - window.innerHeight) * f, behavior: "instant" });
  }, fraction);
}

const currentFrame = (page: Page) =>
  page.locator('[data-testid="flop-deal"] canvas').evaluate((c: HTMLCanvasElement) => Number(c.dataset.frame ?? -1));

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

test("the equity card's numbers are exact", ({}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "arithmetic: once is enough");
  test.setTimeout(120_000);
  // phe's numbering: rank * 4 + suit, both from 0 (src/types/phe.d.ts).
  const code = (c: Card): number => "23456789TJQKA".indexOf(c.rank) * 4 + "shdc".indexOf(c.suit);
  const deck = Array.from({ length: 52 }, (_, i) => i);

  for (const m of MATCHUPS) {
    const a = [...m.a, ...m.board].map(code);
    const b = [...m.b, ...m.board].map(code);
    const live = deck.filter((c) => !a.includes(c) && !b.includes(c));
    const known = a.length;
    let points = 0;
    let runouts = 0;
    const deal = (from: number, slot: number): void => {
      if (slot === 7) {
        const ra = evaluateCardCodes(a);
        const rb = evaluateCardCodes(b);
        // Lower is better in phe.
        points += ra < rb ? 1 : ra === rb ? 0.5 : 0;
        runouts++;
        return;
      }
      for (let i = from; i < live.length; i++) {
        a[slot] = b[slot] = live[i];
        deal(i + 1, slot + 1);
      }
      a.length = b.length = slot;
    };
    deal(0, known);
    expect(runouts, m.label).toBe(m.board.length ? 990 : 1_712_304);
    expect(Math.round((points / runouts) * 100), m.label).toBe(m.equityA);
  }
});

test("169 is a count of starting hands, and queens on A-7-2 are an underpair", async ({ page }) => {
  await openHome(page);
  await expect(page.getByText("169 starting hands")).toBeVisible();
  await expect(page.getByText("Starting hands", { exact: true })).toBeVisible();
  await expect(page.getByText(/169 combos|preflop combos/i)).toHaveCount(0);
  await expect(page.getByText("Top pair vs underpair")).toBeAttached();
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
  expect(short.length).toBe(4);
  for (const { word, spare } of short) expect(spare, word ?? "").toBeGreaterThanOrEqual(0);
});

test("reduced motion gets stills: no loop, no frames, no pinned section", async ({ page }) => {
  const media = await openHome(page);
  const deal = page.getByTestId("flop-deal");
  await expect(deal).toHaveAttribute("data-mode", "still");
  await deal.scrollIntoViewIfNeeded();
  await expect.poll(() => deal.locator("img").evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
  await expect(page.locator("main video, main canvas")).toHaveCount(0);
  expect(media.filter((u) => /\.mp4$|\/frame-/.test(u))).toEqual([]);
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

  test("the flop is dealt with the scroll, both ways, and moves nothing else", async ({ page }) => {
    const media = await openHome(page);
    const set = isMobile(page) ? FLOP_DEAL.mobile : FLOP_DEAL.desktop;
    const height = await page.evaluate(() => document.documentElement.scrollHeight);

    await scrollThroughDeal(page, 0.5);
    await expect.poll(() => currentFrame(page)).toBeGreaterThan(set.count * 0.25);
    const middle = await currentFrame(page);
    expect(middle).toBeLessThan(set.count * 0.85);

    await scrollThroughDeal(page, 1);
    await expect.poll(() => currentFrame(page)).toBe(set.count - 1);
    await scrollThroughDeal(page, -0.6);
    await expect.poll(() => currentFrame(page)).toBe(0);

    const other = isMobile(page) ? "/desktop/" : "/mobile/";
    expect(media.filter((u) => u.includes("flop-deal") && u.includes(other))).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(height);
  });
});
