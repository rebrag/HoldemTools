// The shared toast: the queue (`src/lib/toast.ts`, pure) and the viewport that
// draws it (`src/components/Toaster.tsx`, mounted once in App.tsx).
//
// What this file holds it to is frontend/CLAUDE.md's "UI: no layout shift": a
// toast arriving or leaving moves nothing on the page, sits where it covers no
// primary control, and is announced to a screen reader.
import { test, expect, type Page } from "@playwright/test";
import {
  TOAST_DURATION_MS,
  TOAST_LIMIT,
  getToasts,
  subscribeToasts,
  toast,
} from "../src/lib/toast";

/* ------------------------------------------------------------------ queue */

test.describe("the queue", () => {
  /* Pure logic: once, not per browser project. */
  test.skip(({ isMobile }) => !!isMobile, "pure logic - desktop project only");
  test.beforeEach(() => toast.dismiss());

  test("a toast carries its tone, its text and a duration for that tone", () => {
    toast.success("Session saved");
    toast.error("Could not save", { description: "The server did not answer." });
    expect(getToasts()).toMatchObject([
      { tone: "success", message: "Session saved", durationMs: TOAST_DURATION_MS.success },
      {
        tone: "error",
        message: "Could not save",
        description: "The server did not answer.",
        durationMs: TOAST_DURATION_MS.error,
      },
    ]);
    // An error is read more slowly than a confirmation.
    expect(TOAST_DURATION_MS.error).toBeGreaterThan(TOAST_DURATION_MS.success);
  });

  test("the same notice twice is one toast, shown again", () => {
    toast.success("Link copied");
    toast.success("Link copied");
    expect(getToasts()).toHaveLength(1);
    expect(getToasts()[0].revision).toBe(1);
    // A different tone is a different notice.
    toast.error("Link copied");
    expect(getToasts()).toHaveLength(2);
  });

  test("an id replaces the toast in place", () => {
    toast.info("First");
    toast.info("Saving", { id: "save" });
    toast.info("Last");
    toast.success("Saved", { id: "save" });
    expect(getToasts().map((t) => t.message)).toEqual(["First", "Saved", "Last"]);
    expect(getToasts()[1]).toMatchObject({ tone: "success", revision: 1 });
  });

  test("one more than the limit pushes the oldest out", () => {
    for (let i = 0; i <= TOAST_LIMIT; i++) toast.info(`Notice ${i}`);
    expect(getToasts().map((t) => t.message)).toEqual(
      Array.from({ length: TOAST_LIMIT }, (_, i) => `Notice ${i + 1}`),
    );
  });

  test("a toast with a button stays up long enough to reach it", () => {
    toast.success("Hand deleted", { action: { label: "Undo", onClick: () => {} } });
    expect(getToasts()[0].durationMs).toBeGreaterThan(TOAST_DURATION_MS.success);
    toast.success("Short", { durationMs: 1200, action: { label: "Undo", onClick: () => {} } });
    expect(getToasts()[1].durationMs).toBe(1200);
  });

  test("dismiss takes one down, or all; subscribers hear only real changes", () => {
    let calls = 0;
    const unsubscribe = subscribeToasts(() => calls++);
    const a = toast.info("A");
    toast.info("B");
    expect(calls).toBe(2);
    toast.dismiss("not-there");
    expect(calls).toBe(2);
    toast.dismiss(a);
    expect(getToasts().map((t) => t.message)).toEqual(["B"]);
    toast.dismiss();
    expect(getToasts()).toEqual([]);
    expect(calls).toBe(4);
    unsubscribe();
    toast.info("C");
    expect(calls).toBe(4);
  });

  test("the snapshot keeps its identity until something changes", () => {
    toast.info("A");
    const before = getToasts();
    toast.dismiss("not-there");
    expect(getToasts()).toBe(before);
    toast.info("B");
    expect(getToasts()).not.toBe(before);
  });
});

/* --------------------------------------------------------------- viewport */

type Tone = "success" | "error" | "info";
type Shown = { description?: string; durationMs?: number; id?: string; action?: string };

/** Shows a toast through the app's own module instance. The dev server serves
 *  `@/lib/toast` at this URL, so this is the queue the mounted Toaster reads.
 *  An `action` is a label; pressing it counts on `window.__toastActions`. */
async function show(page: Page, tone: Tone, message: string, options: Shown = {}) {
  await page.evaluate(
    async ([tone, message, options]) => {
      const mod = await new Function('return import("/src/lib/toast.ts")')();
      const w = window as unknown as { __toastActions?: number };
      const { action, ...rest } = options;
      mod.toast[tone](message, {
        ...rest,
        action: action
          ? { label: action, onClick: () => (w.__toastActions = (w.__toastActions ?? 0) + 1) }
          : undefined,
      });
    },
    [tone, message, options] as const,
  );
}

const toasts = (page: Page) => page.getByTestId("toast");

/** A public page with real content under the navbar. */
async function openPage(page: Page) {
  await page.goto("/equity");
  await expect(page.getByTestId("toast-viewport")).toBeAttached();
  // The viewport is in App.tsx and mounts before the route's own chunk does.
  await expect(page.getByText(/seat 1/i).first()).toBeVisible();
}

test.describe("the viewport", () => {
  test("a toast moves nothing on the page", async ({ page }) => {
    await openPage(page);
    // Every element's box, before and after: a toast in normal flow would push
    // at least one of them.
    const boxes = () =>
      page.evaluate(() => {
        const out: string[] = [];
        for (const el of document.querySelectorAll("#root *")) {
          if (el.closest("[data-testid='toast-viewport']")) continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          out.push([r.x, r.y, r.width, r.height].map((n) => Math.round(n)).join(","));
        }
        return {
          out,
          scrollHeight: document.documentElement.scrollHeight,
          scrollWidth: document.documentElement.scrollWidth,
        };
      });
    const before = await boxes();
    expect(before.out.length).toBeGreaterThan(30);

    await show(page, "success", "Session saved", { description: "3h 20m at 1/3 NL" });
    await show(page, "error", "Could not reach the server");
    await expect(toasts(page)).toHaveCount(2);
    expect(await boxes()).toEqual(before);

    await toasts(page).first().getByRole("button", { name: "Dismiss" }).click();
    await expect(toasts(page)).toHaveCount(1);
    expect(await boxes()).toEqual(before);
  });

  test("it is announced: an error as an alert, anything else as a status", async ({ page }) => {
    await openPage(page);
    await expect(page.getByRole("region", { name: "Notifications" })).toBeAttached();
    await show(page, "success", "Link copied");
    await show(page, "error", "Could not copy the link");
    await expect(page.getByRole("status").filter({ hasText: "Link copied" })).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "Could not copy the link" })).toBeVisible();
    await expect(toasts(page).nth(0)).toHaveAttribute("data-tone", "success");
    await expect(toasts(page).nth(1)).toHaveAttribute("data-tone", "error");
  });

  test("it hangs under the navbar on a phone and in the corner on a desktop", async ({
    page,
    isMobile,
  }) => {
    await openPage(page);
    await show(page, "info", "First");
    await show(page, "info", "Second");
    await expect(toasts(page)).toHaveCount(2);
    const first = (await toasts(page).filter({ hasText: "First" }).boundingBox())!;
    const second = (await toasts(page).filter({ hasText: "Second" }).boundingBox())!;
    const nav = (await page.locator("nav").first().boundingBox())!;
    const view = page.viewportSize()!;

    // Inside the window either way, and never over the navbar.
    for (const box of [first, second]) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(view.width);
      expect(box.y).toBeGreaterThanOrEqual(nav.y + nav.height);
      expect(box.y + box.height).toBeLessThanOrEqual(view.height);
    }
    if (isMobile) {
      // Top of the screen, centred, newest on top; the bottom half - where a
      // phone's primary controls are - stays clear.
      expect(second.y).toBeLessThan(first.y);
      expect(first.y + first.height).toBeLessThan(view.height / 2);
      expect(Math.abs(second.x + second.width / 2 - view.width / 2)).toBeLessThan(2);
    } else {
      // Bottom right, newest at the bottom.
      expect(second.y).toBeGreaterThan(first.y);
      expect(first.y).toBeGreaterThan(view.height / 2);
      expect(view.width - (second.x + second.width)).toBeLessThan(32);
    }
  });

  test("the strip it sits in lets clicks through", async ({ page }) => {
    await openPage(page);
    await show(page, "info", "Still usable");
    await expect(toasts(page)).toHaveCount(1);
    const viewport = (await page.getByTestId("toast-viewport").boundingBox())!;
    const card = (await toasts(page).boundingBox())!;
    // A point inside the strip but beside the toast belongs to the page.
    const beside = { x: Math.max(2, card.x - 6), y: viewport.y + viewport.height / 2 };
    test.skip(beside.x >= card.x, "the toast is as wide as the strip here");
    const hit = await page.evaluate(
      ({ x, y }) => !document.elementFromPoint(x, y)?.closest("[data-testid='toast-viewport']"),
      beside,
    );
    expect(hit).toBe(true);
  });

  test("it leaves on its own", async ({ page }) => {
    await openPage(page);
    await show(page, "success", "Gone soon", { durationMs: 400 });
    await expect(toasts(page)).toHaveCount(1);
    await expect(toasts(page)).toHaveCount(0);
  });

  test("it waits while the pointer is on it", async ({ page, isMobile }) => {
    test.skip(!!isMobile, "hover needs a pointer");
    await openPage(page);
    await show(page, "success", "Held", { durationMs: 400 });
    await toasts(page).hover();
    await page.waitForTimeout(1200);
    await expect(toasts(page)).toHaveCount(1);
    await page.mouse.move(2, 2);
    await expect(toasts(page)).toHaveCount(0);
  });

  test("its button runs the action and takes the toast down", async ({ page }) => {
    await openPage(page);
    await show(page, "success", "Hand deleted", { action: "Undo" });
    await toasts(page).getByRole("button", { name: "Undo" }).click();
    await expect(toasts(page)).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __toastActions?: number }).__toastActions)).toBe(1);
  });

  test("it is drawn over an open dialog", async ({ page }) => {
    await openPage(page);
    // The navbar's menu: a full-window overlay portaled to <body>, so it is
    // outside the app's root and beside the toast viewport, not under it.
    await page.getByRole("button", { name: "Open menu" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await show(page, "error", "Seen over the dialog");
    await expect(toasts(page)).toHaveCount(1);
    const box = (await toasts(page).boundingBox())!;
    const onTop = await page.evaluate(
      ({ x, y }) => !!document.elementFromPoint(x, y)?.closest("[data-testid='toast']"),
      { x: box.x + box.width / 2, y: box.y + box.height / 2 },
    );
    expect(onTop).toBe(true);
  });
});
