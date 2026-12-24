// The shared toast: the queue (`src/lib/toast.ts`, pure) and the viewport that
// draws it (`src/components/Toaster.tsx`, mounted once in App.tsx).
//
// What this file holds it to is frontend/CLAUDE.md's "UI: no layout shift": a
// toast arriving or leaving moves nothing on the page, hangs centred below the
// navbar without covering it, and is announced to a screen reader. `src/lib/failureReason.ts`, the line under a failure toast, is held
// here too.
import { test, expect, type Page } from "@playwright/test";
import {
  TOAST_DURATION_MS,
  TOAST_LIMIT,
  getToasts,
  subscribeToasts,
  toast,
} from "../src/lib/toast";
import { failureReason, httpFailure } from "../src/lib/failureReason";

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

/* ---------------------------------------------------- a failure's reason */

test.describe("the line under a failure", () => {
  test.skip(({ isMobile }) => !!isMobile, "pure logic - desktop project only");

  test("an error status is one sentence everywhere", () => {
    expect(failureReason(httpFailure(500))).toBe("The server returned an error (500).");
  });

  test("a request that never got an answer is reworded", () => {
    for (const text of ["Failed to fetch", "Load failed", "NetworkError when attempting to fetch resource."]) {
      expect(failureReason(new TypeError(text))).toBe(
        "The server could not be reached. Check your connection and try again.",
      );
    }
    // A TypeError that is a bug, not the network, is not blamed on the network.
    expect(failureReason(new TypeError("x is not a function"))).toBe("X is not a function.");
  });

  test("the server's own sentence gets a capital and a full stop", () => {
    expect(failureReason(new Error("name is required."))).toBe("Name is required.");
    expect(failureReason(new Error("Photo must be 5 MB or smaller"))).toBe("Photo must be 5 MB or smaller.");
  });

  test("a body that is not prose is left out", () => {
    expect(failureReason(new Error('{"type":"https://tools.ietf.org/html/rfc9110","status":404}'))).toBeUndefined();
    expect(failureReason(new Error("<!DOCTYPE html><html>"))).toBeUndefined();
    expect(failureReason(new Error("x".repeat(201)))).toBeUndefined();
    expect(failureReason(new Error(""))).toBeUndefined();
    expect(failureReason("a string")).toBeUndefined();
    expect(failureReason(null)).toBeUndefined();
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
    // The pointer is parked on the navbar throughout: a card under a toast
    // draws a hover line when the pointer that dismissed the toast is left
    // resting on it, which is the pointer's doing and not the toast's.
    const park = () => page.mouse.move(300, 24);
    await park();
    const before = await boxes();
    expect(before.out.length).toBeGreaterThan(30);

    await show(page, "success", "Session saved", { description: "3h 20m at 1/3 NL" });
    await show(page, "error", "Could not reach the server");
    await expect(toasts(page)).toHaveCount(2);
    expect(await boxes()).toEqual(before);

    await toasts(page).first().getByRole("button", { name: "Dismiss" }).click();
    await expect(toasts(page)).toHaveCount(1);
    await park();
    await expect.poll(boxes).toEqual(before);
  });

  test("it is announced: an error as an alert, anything else as a status", async ({ page }) => {
    await openPage(page);
    await expect(page.getByRole("region", { name: /Notifications/ })).toBeAttached();
    await show(page, "success", "Link copied");
    await show(page, "error", "Could not copy the link");
    await expect(page.getByRole("status").filter({ hasText: "Link copied" })).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "Could not copy the link" })).toBeVisible();
    await expect(toasts(page).nth(0)).toHaveAttribute("data-tone", "success");
    await expect(toasts(page).nth(1)).toHaveAttribute("data-tone", "error");
  });

  test("it hangs centred below the navbar, and never over it", async ({ page, isMobile }) => {
    await openPage(page);
    await show(page, "info", "First");
    await show(page, "error", "Could not save the session", {
      description: "The server returned an error (500).",
    });
    await expect(toasts(page)).toHaveCount(2);
    const first = (await toasts(page).filter({ hasText: "First" }).boundingBox())!;
    const second = (await toasts(page).filter({ hasText: "Could not save" }).boundingBox())!;
    const nav = (await page.locator("nav").first().boundingBox())!;
    const navBottom = nav.y + nav.height;
    const view = page.viewportSize()!;

    for (const box of [first, second]) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(view.width);
      // Centred, at every width.
      expect(Math.abs(box.x + box.width / 2 - view.width / 2)).toBeLessThan(2);
    }
    // Hung from the top, newest on top, and the whole navbar left clear.
    expect(second.y).toBeLessThan(first.y);
    const gap = second.y - navBottom;
    if (isMobile) {
      // Close under it on a phone, where every row counts.
      expect(gap).toBeGreaterThanOrEqual(6);
      expect(gap).toBeLessThanOrEqual(12);
    } else {
      // Spaced down from it on a desktop.
      expect(gap).toBeGreaterThanOrEqual(24);
      expect(gap).toBeLessThanOrEqual(40);
    }
    // In the top part of the window, not over its middle.
    expect(first.y + first.height).toBeLessThan(view.height / 2);
  });

  test("the navbar stays usable while a toast is up", async ({ page }) => {
    await openPage(page);
    await show(page, "success", "Session saved", { durationMs: 60_000 });
    await expect(toasts(page)).toHaveCount(1);
    await page.getByRole("button", { name: "Open menu" }).click();
    await expect(page.getByRole("dialog", { name: "Menu" })).toBeVisible();
  });

  test("a tap on a toast takes it down", async ({ page }) => {
    await openPage(page);
    await show(page, "success", "Tap me", { durationMs: 60_000 });
    await toasts(page).getByText("Tap me").click();
    await expect(toasts(page)).toHaveCount(0);
  });

  test("F8 goes to the newest toast's button", async ({ page, isMobile }) => {
    test.skip(!!isMobile, "a keyboard key");
    await openPage(page);
    await expect(page.getByRole("region", { name: "Notifications (F8)" })).toBeAttached();
    await show(page, "info", "Older", { durationMs: 60_000 });
    await show(page, "success", "Hand deleted", { action: "Undo", durationMs: 60_000 });
    await page.keyboard.press("F8");
    await expect(toasts(page).filter({ hasText: "Hand deleted" }).getByRole("button", { name: "Undo" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(toasts(page)).toHaveCount(1);
    expect(await page.evaluate(() => (window as unknown as { __toastActions?: number }).__toastActions)).toBe(1);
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
