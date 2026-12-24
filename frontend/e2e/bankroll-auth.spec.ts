import { test, expect } from "@playwright/test";
import { stubSolverApi } from "./fixtures/api";

/**
 * The API takes a bankroll's owner from the Firebase token and answers 401
 * without one, so every bankroll request has to carry it: the three pages that
 * list sessions, and the save (one call for new and edited) and delete on
 * /bankroll.
 */

const SESSION = {
  id: "11111111-1111-1111-1111-111111111111",
  userId: "dev-user",
  type: "Cash",
  start: "2026-07-07T21:00:00.000Z",
  end: "2026-07-08T01:00:00.000Z",
  hours: 4,
  location: "Hard Rock Tampa",
  game: null,
  blinds: "2/5 NL",
  buyIn: 500,
  cashOut: 900,
  profit: 400,
};

type Call = { method: string; path: string; auth: string | undefined };
let calls: Call[];

test.beforeEach(async ({ page, context }) => {
  await context.addInitScript(() => {
    window.localStorage.setItem("tourSeen", "1");
    window.localStorage.setItem("ht_dev_signed_in", "true");
  });
  await stubSolverApi(context, { bankrollSessions: [SESSION] });

  calls = [];
  // A page route runs ahead of the context's catch-all stub.
  await page.route(/\/api\/bankroll(\/|\?|$)/, async (route) => {
    const req = route.request();
    const method = req.method();
    if (method === "OPTIONS") return route.fallback();
    calls.push({
      method,
      // From /api on: the base URL before it depends on the checkout's .env.
      path: new URL(req.url()).pathname.replace(/^.*(?=\/api\/bankroll)/, ""),
      auth: req.headers()["authorization"],
    });
    if (method === "GET") return route.fulfill({ json: [SESSION] });
    if (method === "DELETE") return route.fulfill({ status: 204 });
    return route.fulfill({ json: { ...SESSION, ...req.postDataJSON() } });
  });
});

const TOKEN = "Bearer dev-token"; // mockDevUser's, in src/lib/devAuth.ts

for (const path of ["/bankroll", "/hand-history", "/players"]) {
  test(`${path} lists sessions with the caller's token`, async ({ page }) => {
    await page.goto(path);
    await expect.poll(() => calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c).toEqual({ method: "GET", path: "/api/bankroll", auth: TOKEN });
  });
}

test("editing and deleting a session carry the token", async ({ page }) => {
  page.on("dialog", (d) => void d.accept());
  await page.goto("/bankroll");

  // A table row from 640px wide, a list row on a phone: the same two actions.
  const row = page
    .locator('tr:visible, [data-testid="session-row"]:visible', { hasText: "Hard Rock Tampa" })
    .first();
  await row.click();
  await page.getByPlaceholder("520").fill("1000");
  await page.getByRole("button", { name: /^(Save|Update)/ }).click();
  await expect.poll(() => calls.find((c) => c.method === "PUT")).toEqual({
    method: "PUT",
    path: `/api/bankroll/${SESSION.id}`,
    auth: TOKEN,
  });
  await expect(page.getByPlaceholder("520")).toBeHidden();
  // The drawer closing is not an answer by itself; the toast is.
  await expect(page.getByTestId("toast")).toHaveText(/Session updated/);

  await row.getByRole("button", { name: /^Delete session/ }).click();
  await expect.poll(() => calls.find((c) => c.method === "DELETE")).toEqual({
    method: "DELETE",
    path: `/api/bankroll/${SESSION.id}`,
    auth: TOKEN,
  });
  await expect(row).toHaveCount(0);
});

test("a delete that fails says so in a toast, and moves nothing on the page", async ({ page }) => {
  page.on("dialog", (d) => void d.accept());
  // Registered after the beforeEach's route, so it is asked first.
  await page.route(/\/api\/bankroll\/[^/]+$/, (route) =>
    route.request().method() === "DELETE" ? route.fulfill({ status: 500 }) : route.fallback()
  );
  await page.goto("/bankroll");

  const row = page
    .locator('tr:visible, [data-testid="session-row"]:visible', { hasText: "Hard Rock Tampa" })
    .first();
  // In view first, so the click below does not scroll what is being measured.
  const bin = row.getByRole("button", { name: /^Delete session/ });
  await bin.scrollIntoViewIfNeeded();
  const before = await row.boundingBox();

  await bin.click();
  const notice = page.getByTestId("toast");
  await expect(notice).toHaveAttribute("data-tone", "error");
  await expect(notice).toContainText("Could not delete the session");
  await expect(notice).toContainText("The server returned an error (500).");

  // The session is still listed, exactly where it was: the failure is not a
  // banner above the page's content.
  expect(await row.boundingBox()).toEqual(before);
});
