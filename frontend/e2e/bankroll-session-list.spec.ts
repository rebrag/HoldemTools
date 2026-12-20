import { test, expect, type Page } from "@playwright/test";
import { stubSolverApi, type ApiStub } from "./fixtures/api";

/**
 * The Bankroll Tracker's session history on a phone.
 *
 * Under 640px the history is a list of two-line rows (`SessionList`), not the
 * eight-column table: in a phone's 340px the table left the date 25px, drew
 * it at 8px and still cut it ("12/1..."), and put the edit chip on top of the
 * profit. What is held here is what a reader needs from a row at 360, 375 and
 * 414px: the date, the hours and the result in full, at a size that can be
 * read, with nothing on top of anything, the whole row a tap that opens the
 * session and the bin beside it. Only a long location may be cut short.
 *
 * The table from 640px up, and the desktop deck that shares it, are not this
 * spec's: `desktop-viewport.spec.ts` holds the deck.
 */

test.skip(({ isMobile }) => !isMobile, "a phone's layout: the mobile project only");

const WIDTHS = [360, 375, 414] as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const START = Date.parse("2026-12-15T21:00:00.000Z");
const iso = (daysAgo: number, hours = 0) =>
  new Date(START - daysAgo * DAY_MS + hours * 60 * 60 * 1000).toISOString();

type Session = {
  id: string;
  userId: string;
  type: string;
  start: string | null;
  end: string | null;
  hours: number | null;
  location: string | null;
  game: string | null;
  blinds: string | null;
  buyIn: number | null;
  cashOut: number | null;
  profit: number;
};

const session = (i: number, over: Partial<Session>): Session => ({
  id: `sess-${i}`,
  userId: "dev",
  type: "Cash",
  start: iso(i),
  end: iso(i, 5.4),
  hours: 5.4,
  location: "Hard Rock Tampa",
  game: null,
  blinds: "2/5 NL",
  buyIn: 700,
  cashOut: 2200,
  profit: 1500,
  ...over,
});

const LONG_LOCATION = "Seminole Hard Rock Hotel & Casino Hollywood";

/** Newest first, which is the order the page lists them in. The first five
 *  are the cases; the rest make it a list. */
const SESSIONS: Session[] = [
  // An ordinary winning night.
  session(0, {}),
  // A loss, four figures.
  session(1, { location: "Aria", blinds: "5/10 NL", hours: 4, cashOut: 0, buyIn: 1234, profit: -1234 }),
  // The widest a row gets: a five-figure result with cents, five-figure
  // buy-in and cash-out, and a double-digit number of hours.
  session(2, { location: "Bellagio", blinds: "5/10 PLO", hours: 12.5, buyIn: 10000, cashOut: 22345.5, profit: 12345.5 }),
  // The same money beside a location and stakes that do not fit a phone.
  session(3, { location: LONG_LOCATION, blinds: "2/5 PLO 100 ante", hours: 10.75, buyIn: 10000, cashOut: 22345.5, profit: 12345.5 }),
  // A session with nothing on it but a day and a result.
  session(4, { location: null, blinds: null, hours: null, buyIn: null, cashOut: null, profit: 0, end: null }),
  ...Array.from({ length: 7 }, (_, k) =>
    session(5 + k, { location: k % 2 ? "Aria" : "Hard Rock Tampa", profit: k * 137 - 300, cashOut: 400 + k * 137 })
  ),
];

let api: ApiStub;

async function open(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 800 });
  await page.addInitScript(() => {
    try {
      window.localStorage.setItem("tourSeen", "1");
      // playwright.config compiles the dev auth bypass in; this flips its store.
      window.localStorage.setItem("ht_dev_signed_in", "true");
    } catch {
      /* the blank document a page starts on: not the app's yet */
    }
  });
  api = await stubSolverApi(page, { bankrollSessions: SESSIONS });
  await page.goto("/bankroll");
  await expect(page.getByTestId("session-row")).toHaveCount(SESSIONS.length);
}

test.afterEach(() => {
  if (api) expect(api.unhandled).toEqual([]);
});

/**
 * Everything wrong with the rows on screen, as sentences; an empty list is a
 * pass. One walk of the DOM rather than an assertion a cell, so a failure
 * names every row and part at once.
 */
const rowProblems = (page: Page) =>
  page.evaluate(() => {
    const problems: string[] = [];
    const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="session-row"]')];
    const EPS = 0.5;

    /** The box the element's own text takes, which is what a reader sees. */
    const textBox = (el: Element) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getBoundingClientRect();
    };
    /** What is painted of a part. The location is clipped to its own box (its
     *  text runs on past it, unseen); every other part is its text. */
    const painted = (el: HTMLElement) =>
      el.dataset.testid === "session-location" ? el.getBoundingClientRect() : textBox(el);
    const overlap = (a: DOMRect, b: DOMRect) =>
      a.left < b.right - EPS && b.left < a.right - EPS && a.top < b.bottom - EPS && b.top < a.bottom - EPS;

    rows.forEach((row, i) => {
      const part = (id: string) => row.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      const say = (what: string) => problems.push(`row ${i}: ${what}`);

      /* Not cut: the part is as wide as its text, and no box between it and
         the row clips that text (a part can be whole and still be hidden by
         an ancestor that hides its overflow). */
      const whole = (id: string) => {
        const el = part(id);
        if (!el) return;
        if (el.scrollWidth > el.clientWidth) say(`${id} is cut (${el.scrollWidth} > ${el.clientWidth})`);
        const text = textBox(el);
        for (let box: HTMLElement | null = el; box && box !== row.parentElement; box = box.parentElement) {
          const b = box.getBoundingClientRect();
          if (text.left < b.left - EPS || text.right > b.right + EPS) {
            say(`${id} sticks out of <${box.tagName.toLowerCase()} ${box.dataset.testid ?? box.className}>`);
            break;
          }
        }
      };
      const legible = (id: string) => {
        const el = part(id);
        if (!el) return;
        const size = parseFloat(getComputedStyle(el).fontSize);
        if (size < 11) say(`${id} is ${size}px`);
      };

      const texts = ["session-date", "session-location", "session-blinds", "session-money", "session-profit", "session-hours"];
      texts.forEach(legible);
      // Every part but the location, which is the one that gives way.
      texts.filter((id) => id !== "session-location").forEach(whole);

      if (!part("session-date")?.textContent?.trim()) say("has no date");
      if (!part("session-profit")?.textContent?.trim()) say("has no result");

      /* Nothing on top of anything: the facts on the left, the figures on the
         right and the bin are three separate things. */
      const left = ["session-date", "session-location", "session-blinds", "session-money"];
      const right = ["session-profit", "session-hours"];
      const bin = part("session-delete")!.getBoundingClientRect();
      for (const id of [...left, ...right]) {
        const el = part(id);
        if (el && overlap(painted(el), bin)) say(`the bin is on top of ${id}`);
      }
      for (const l of left) {
        for (const r of right) {
          const a = part(l);
          const b = part(r);
          if (a && b && overlap(painted(a), painted(b))) say(`${l} runs into ${r}`);
        }
      }

      // Both things a finger can do to a row are big enough to hit.
      for (const id of ["session-edit", "session-delete"]) {
        const b = part(id)!.getBoundingClientRect();
        if (b.width < 24 || b.height < 24) say(`${id} is ${Math.round(b.width)}x${Math.round(b.height)}`);
      }
      // Between them they are the whole row.
      const edit = part("session-edit")!.getBoundingClientRect();
      const rowBox = row.getBoundingClientRect();
      if (Math.abs(edit.width + bin.width - rowBox.width) > 1) say("the row has a part that is not a button");
      if (rowBox.right > window.innerWidth + EPS) say("the row runs off the screen");
    });

    if (document.documentElement.scrollWidth > window.innerWidth) problems.push("the page scrolls sideways");
    return problems;
  });

for (const width of WIDTHS) {
  test(`${width}px: every row says its date, hours and result in full, and nothing overlaps`, async ({ page }) => {
    await open(page, width);

    // The list, and not the table squeezed behind it.
    await expect(page.locator("table")).toHaveCount(0);
    expect(await rowProblems(page)).toEqual([]);

    // What the first row reads, in the reader's own date format.
    const first = page.getByTestId("session-row").first();
    const date = await page.evaluate(
      (start) => new Date(start).toLocaleDateString(undefined, { year: "2-digit", month: "numeric", day: "numeric" }),
      SESSIONS[0].start!
    );
    await expect(first.getByTestId("session-date")).toHaveText(date);
    await expect(first.getByTestId("session-location")).toHaveText("Hard Rock Tampa");
    await expect(first.getByTestId("session-blinds")).toHaveText("2/5 NL");
    await expect(first.getByTestId("session-money")).toHaveText("$700 \u2192 $2,200");
    await expect(first.getByTestId("session-profit")).toHaveText("+$1,500");
    await expect(first.getByTestId("session-hours")).toHaveText("5:24 hrs");

    // A loss carries its sign in front of the dollar, as the stat tiles do.
    await expect(page.getByTestId("session-row").nth(1).getByTestId("session-profit")).toHaveText("-$1,234");
    // The widest figures there are, whole (rowProblems has measured them).
    const widest = page.getByTestId("session-row").nth(2);
    await expect(widest.getByTestId("session-profit")).toHaveText("+$12,345.50");
    await expect(widest.getByTestId("session-hours")).toHaveText("12:30 hrs");
    await expect(widest.getByTestId("session-money")).toHaveText("$10,000 \u2192 $22,346");
  });

  test(`${width}px: a long location is the one thing cut short`, async ({ page }) => {
    await open(page, width);

    const row = page.getByTestId("session-row").nth(3);
    const location = row.getByTestId("session-location");
    await expect(location).toHaveText(LONG_LOCATION);
    const cut = await location.evaluate((el) => ({
      over: el.scrollWidth - el.clientWidth,
      how: getComputedStyle(el).textOverflow,
    }));
    expect(cut.over, "the name is longer than its room").toBeGreaterThan(0);
    expect(cut.how).toBe("ellipsis");

    // The date beside it and the figures across from it gave up nothing
    // (rowProblems, in the test above, measures them on this row too).
    await expect(row.getByTestId("session-profit")).toHaveText("+$12,345.50");
    await expect(row.getByTestId("session-hours")).toHaveText("10:45 hrs");
    await expect(row.getByTestId("session-blinds")).toHaveText("2/5 PLO 100 ante");
  });
}

test("a session with only a day and a result shows those, and no placeholders", async ({ page }) => {
  await open(page, 375);

  const row = page.getByTestId("session-row").nth(4);
  await expect(row.getByTestId("session-date")).not.toBeEmpty();
  await expect(row.getByTestId("session-profit")).toHaveText("$0");
  for (const id of ["session-location", "session-detail", "session-hours"]) {
    await expect(row.getByTestId(id)).toHaveCount(0);
  }
  expect(await row.innerText()).not.toMatch(/[\u2013\u2014]/);
});

test("a tap on a row opens the session to edit, and the bin deletes it", async ({ page }) => {
  await open(page, 375);

  const deleted: string[] = [];
  // Registered after the stub, so it is asked first.
  await page.route(/\/api\/bankroll\/[^/]+$/, async (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    deleted.push(new URL(route.request().url()).pathname.split("/").pop()!);
    return route.fulfill({ status: 204 });
  });
  const asked: string[] = [];
  page.on("dialog", (dialog) => {
    asked.push(dialog.message());
    void dialog.accept();
  });

  // The bin is its own button: it asks, deletes, and does not open the editor.
  const second = page.getByTestId("session-row").nth(1);
  await expect(second.getByRole("button", { name: /^Delete session/ })).toBeVisible();
  await second.getByTestId("session-delete").tap();
  await expect(page.getByTestId("session-row")).toHaveCount(SESSIONS.length - 1);
  expect(asked).toEqual(["Delete this session? This cannot be undone."]);
  expect(deleted).toEqual(["sess-1"]);
  await expect(page.getByText("Edit Session")).toHaveCount(0);

  // Anywhere else on the row is the session: here, on its location.
  const first = page.getByTestId("session-row").first();
  await expect(first.getByRole("button", { name: /^Edit session/ })).toBeVisible();
  await first.getByTestId("session-location").tap();
  await expect(page.getByText("Edit Session")).toBeVisible();
  await expect(page.getByPlaceholder("200")).toHaveValue("700");
  await expect(page.getByPlaceholder("520")).toHaveValue("2200");
});

test("the table takes over at 640px, and gives way again under it", async ({ page }) => {
  await open(page, 639);
  await expect(page.locator("table")).toHaveCount(0);

  await page.setViewportSize({ width: 640, height: 800 });
  await expect(page.getByTestId("session-row")).toHaveCount(0);
  await expect(page.getByRole("columnheader", { name: "Cashout" })).toBeVisible();
  await expect(page.locator("tbody tr")).toHaveCount(SESSIONS.length);

  await page.setViewportSize({ width: 639, height: 800 });
  await expect(page.getByTestId("session-row")).toHaveCount(SESSIONS.length);
  await expect(page.locator("table")).toHaveCount(0);
});
