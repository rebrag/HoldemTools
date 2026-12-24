import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import {
  stubSolverApi,
  type ApiStub,
  type HandHistoryFixture,
  type PlayerFixture,
} from "./fixtures/api";
import type { ReplayData } from "../src/pages/handhistory/create/replay";

/**
 * /players is a roster and, for the selected player, an in-place editor plus
 * every hand that links them to a seat.
 *
 * What is pinned here is the part that lives in the URL and the layout, which
 * no component can assert on its own:
 *
 *  - the selection IS the path (/players/:playerId), so it is linkable and a
 *    reload lands on the same player with the same hands;
 *  - desktop shows roster and player side by side, while a phone shows one or
 *    the other and its back button returns to the roster - by popping the
 *    history entry the roster pushed, or by replacing a deep-linked one;
 *  - a player's hands are a client-side selection over the single
 *    /api/handhistory list (Seat.playerId in each replay payload), newest
 *    first, with "Showed cards only" narrowing to seats that have a recorded
 *    hole card. There is no per-player endpoint, and `unhandled` staying empty
 *    is what proves none was asked for.
 */

const ALICE = "p-alice";
const BOB = "p-bob";
const CARA = "p-cara";

const PLAYERS: PlayerFixture[] = [
  { id: ALICE, name: "Alice", notes: "Limps everything" },
  { id: BOB, name: "Bob" },
  { id: CARA, name: "Cara" },
];

type Villain = { name?: string; playerId?: string; cards?: [string, string] };

/**
 * A saved hand with a real replay payload: three-handed, Hero on the button
 * raises and both blinds fold. The payload is what the page reads the player
 * links from, so it is built here rather than faked as plain text - a hand
 * without one links nobody.
 */
function hand(id: number, createdAt: string, sb: Villain, bb: Villain): HandHistoryFixture {
  const seat = (v: Villain) => ({
    occupied: true,
    name: v.name ?? "",
    ...(v.playerId ? { playerId: v.playerId } : {}),
    stack: "200",
    holeCards: v.cards ?? [null, null],
  });
  const data: ReplayData = {
    v: 1,
    state: {
      tableSize: 3,
      game: "Holdem",
      smallBlind: "1",
      bigBlind: "2",
      ante: "0",
      straddles: [],
      numBoards: 1,
      comment: "",
      buttonSeat: 0,
      heroSeat: 0,
      seats: [
        { occupied: true, name: "", stack: "200", holeCards: ["Ah", "Kh"] },
        seat(sb),
        seat(bb),
      ],
      board: [null, null, null, null, null],
      board2: [null, null, null, null, null],
    },
    actions: [{ kind: "raise", to: 6 }, { kind: "fold" }, { kind: "fold" }],
    winners: [0],
    winners2: null,
  };
  const payload = Buffer.from(JSON.stringify(data), "utf8").toString("base64");
  return { id, createdAt, rawText: `Hand ${id}\n\n<!--HT_REPLAY:v1:${payload}-->` };
}

/** Deliberately not in date order: the page sorts, the fixture does not. */
const HANDS: HandHistoryFixture[] = [
  // Alice linked but her cards were never seen; Bob showed queens.
  hand(
    102,
    "2026-07-08T21:00:00.000Z",
    { name: "Alice", playerId: ALICE },
    { name: "Bob", playerId: BOB, cards: ["Qs", "Qd"] }
  ),
  // Bob linked, and a named seat nobody has linked yet (the banner's one name).
  hand(103, "2026-07-07T21:00:00.000Z", { name: "Bob", playerId: BOB }, { name: "Dave" }),
  // Alice showed kings.
  hand(101, "2026-07-09T21:00:00.000Z", { name: "Alice", playerId: ALICE, cards: ["Ks", "Kd"] }, {}),
];

const replayHref = (id: number) => `/hand-history/replay/${id}`;

async function signIn(context: BrowserContext) {
  await context.addInitScript(() => {
    window.localStorage.setItem("tourSeen", "1");
    window.localStorage.setItem("ht_dev_signed_in", "true");
  });
}

const roster = (page: Page) => page.getByRole("navigation", { name: "Players" });
const handsOf = (page: Page) => page.getByRole("region", { name: "Hands" });
const replayLinks = (page: Page) => handsOf(page).getByRole("link", { name: "Replay hand" });
const replayHrefs = (page: Page) =>
  replayLinks(page).evaluateAll((links) => links.map((a) => a.getAttribute("href")));

let api: ApiStub;

test.afterEach(() => {
  if (api) expect(api.unhandled).toEqual([]);
});

test.describe("with a roster", () => {
  test.beforeEach(async ({ context }) => {
    await signIn(context);
    api = await stubSolverApi(context, { handHistories: HANDS, players: PLAYERS });
  });

  test("the old /hand-history/players address lands on /players", async ({ page }) => {
    await page.goto("/hand-history/players");
    await expect(page).toHaveURL(/\/players$/);

    // The roster, with each player's hand count read off the same hand list.
    await expect(roster(page).getByRole("link")).toHaveCount(3);
    await expect(roster(page).getByRole("link", { name: /Alice/ })).toContainText("2 hands");
    await expect(roster(page).getByRole("link", { name: /Bob/ })).toContainText("2 hands");
    await expect(roster(page).getByRole("link", { name: /Cara/ })).toContainText("0 hands");

    // "Dave" sits in a hand unlinked, so the retro-link call-out is offered.
    await expect(page.getByTestId("players-link-callout")).toHaveText("1 unlinked name · Link past hands");
    await page.getByRole("button", { name: "Link past hands" }).click();
    await expect(page.getByRole("dialog", { name: "Link past hands to players" })).toBeVisible();
  });

  test("the link call-out takes the description's line, so the roster never moves", async ({
    page,
  }) => {
    const rosterTop = async () => Math.round((await roster(page).boundingBox())!.y);
    const addPlayer = async () => {
      const b = (await page.getByRole("button", { name: "+ Add player" }).boundingBox())!;
      return [b.x, b.y, b.width, b.height].map(Math.round).join(",");
    };

    // The scan found a name: the call-out is where the description was.
    await page.goto("/players");
    await expect(page.getByTestId("players-link-callout")).toBeVisible();
    await expect(page.getByText("The people you play against")).toBeHidden();
    const withCallout = { roster: await rosterTop(), add: await addPlayer() };

    // No recorded hands, so nothing to link: the description, and the roster
    // and the button exactly where they were.
    await page.route(/\/api\/handhistory$/, (route) => route.fulfill({ json: [] }));
    await page.reload();
    await expect(roster(page).getByRole("link")).toHaveCount(3);
    await expect(page.getByText("The people you play against")).toBeVisible();
    await expect(page.getByTestId("players-link-callout")).toHaveCount(0);
    expect({ roster: await rosterTop(), add: await addPlayer() }).toEqual(withCallout);
  });

  test("desktop: a player opens beside the roster, in the URL, and survives a reload", async ({
    page,
    isMobile,
  }) => {
    test.skip(!!isMobile, "a phone shows one pane at a time - see the mobile test");

    await page.goto("/players");
    await expect(page.getByText("Pick a player to see their notes")).toBeVisible();

    await roster(page).getByRole("link", { name: /Alice/ }).click();
    await expect(page).toHaveURL(/\/players\/p-alice$/);

    // Side by side: the roster is still there, with the selection marked.
    await expect(roster(page).getByRole("link", { name: /Alice/ })).toHaveAttribute(
      "aria-current",
      "page"
    );
    const rosterBox = (await roster(page).boundingBox())!;
    const handsBox = (await handsOf(page).boundingBox())!;
    expect(rosterBox.x + rosterBox.width).toBeLessThanOrEqual(handsBox.x);

    // The form is the player's, in place rather than in a dialog.
    const details = page.getByRole("region", { name: "Player details" });
    await expect(details.getByLabel("Name", { exact: true })).toHaveValue("Alice");
    await expect(details.getByLabel(/^Notes/)).toHaveValue("Limps everything");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // Every hand she is linked in, newest first - shown cards or not.
    await expect(replayLinks(page)).toHaveCount(2);
    expect(await replayHrefs(page)).toEqual([replayHref(101), replayHref(102)]);

    // The filter keeps only the hand where her cards were recorded.
    const showedOnly = page.getByRole("switch", { name: "Showed cards only" });
    await expect(showedOnly).toHaveAttribute("aria-checked", "false");
    await showedOnly.click();
    await expect(showedOnly).toHaveAttribute("aria-checked", "true");
    await expect(replayLinks(page)).toHaveCount(1);
    expect(await replayHrefs(page)).toEqual([replayHref(101)]);

    // The selection is the URL, so a reload is the same player and hands.
    await page.reload();
    await expect(page).toHaveURL(/\/players\/p-alice$/);
    await expect(details.getByLabel("Name", { exact: true })).toHaveValue("Alice");
    await expect(replayLinks(page)).toHaveCount(2);

    // Another row swaps the pane and the path.
    await roster(page).getByRole("link", { name: /Bob/ }).click();
    await expect(page).toHaveURL(/\/players\/p-bob$/);
    await expect(details.getByLabel("Name", { exact: true })).toHaveValue("Bob");
    await expect(replayLinks(page)).toHaveCount(2);
    expect(await replayHrefs(page)).toEqual([replayHref(102), replayHref(103)]);
  });

  test("mobile: the player is full-screen, survives a reload, and Back returns to the roster", async ({
    page,
    isMobile,
    viewport,
  }) => {
    test.skip(!isMobile, "desktop shows both panes - see the desktop test");

    await page.goto("/players");
    await expect(page.getByRole("button", { name: "Back to players" })).toHaveCount(0);

    await roster(page).getByRole("link", { name: /Alice/ }).click();
    await expect(page).toHaveURL(/\/players\/p-alice$/);

    // One pane at a time: the roster and its header are gone, the player and
    // her hands have the screen.
    await expect(roster(page)).toBeHidden();
    await expect(page.getByRole("heading", { name: "Players", exact: true })).toBeHidden();
    await expect(page.getByRole("heading", { name: "Alice" })).toBeVisible();
    await expect(replayLinks(page)).toHaveCount(2);
    expect(await replayHrefs(page)).toEqual([replayHref(101), replayHref(102)]);

    // The hand list runs edge to edge, without making the page scroll sideways.
    const list = (await handsOf(page).locator("ul").boundingBox())!;
    expect(list.x).toBeLessThanOrEqual(0.5);
    expect(list.width).toBeGreaterThanOrEqual(viewport!.width - 0.5);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 0.5)
    ).toBe(false);

    await page.reload();
    await expect(page).toHaveURL(/\/players\/p-alice$/);
    await expect(roster(page)).toBeHidden();
    await expect(replayLinks(page)).toHaveCount(2);

    await page.getByRole("button", { name: "Back to players" }).click();
    await expect(page).toHaveURL(/\/players$/);
    await expect(roster(page).getByRole("link")).toHaveCount(3);
    await expect(page.getByRole("region", { name: "Player details" })).toHaveCount(0);

    // It popped the entry the roster pushed rather than stacking a second
    // roster on top: Forward is the player again.
    await page.goForward();
    await expect(page).toHaveURL(/\/players\/p-alice$/);
  });

  test("mobile: Back from a deep link goes to the roster, not out of the app", async ({
    page,
    isMobile,
  }) => {
    test.skip(!isMobile, "the back button is the phone's; desktop keeps the roster on screen");

    // Opened cold, so there is no roster entry underneath to pop to.
    await page.goto("/players/p-bob");
    await expect(page.getByRole("heading", { name: "Bob" })).toBeVisible();
    await expect(roster(page)).toBeHidden();

    await page.getByRole("button", { name: "Back to players" }).click();
    await expect(page).toHaveURL(/\/players$/);
    await expect(roster(page).getByRole("link")).toHaveCount(3);
  });

  test("a player is renamed in place and deleted only after confirming", async ({
    page,
    isMobile,
  }) => {
    await page.goto("/players/p-cara");
    const details = page.getByRole("region", { name: "Player details" });
    const name = details.getByLabel("Name", { exact: true });
    await expect(name).toHaveValue("Cara");

    // Nothing to save until something changed.
    await expect(details.getByRole("button", { name: "Save changes" })).toBeDisabled();
    // No hands link her, and the page says so rather than showing a blank list.
    await expect(handsOf(page).getByText(/No hands link Cara to a seat yet/)).toBeVisible();

    await name.fill("Cara Delgado");
    await details.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByRole("heading", { name: "Cara Delgado" })).toBeVisible();
    await expect(details.getByRole("button", { name: "Saved" })).toBeDisabled();
    // The button is the notice: the form is still open, so nothing else says it.
    await expect(page.getByTestId("toast")).toHaveCount(0);
    expect(api.players.find((p) => p.id === CARA)?.name).toBe("Cara Delgado");
    // Still on the player: an in-place save does not navigate.
    await expect(page).toHaveURL(/\/players\/p-cara$/);
    if (!isMobile) {
      await expect(roster(page).getByRole("link", { name: /Cara Delgado/ })).toBeVisible();
    }

    // Declining the confirmation deletes nothing.
    page.once("dialog", (d) => void d.dismiss());
    await details.getByRole("button", { name: /Delete player/ }).click();
    await expect(page).toHaveURL(/\/players\/p-cara$/);
    expect(api.players).toHaveLength(3);

    let asked = "";
    page.once("dialog", (d) => {
      asked = d.message();
      void d.accept();
    });
    await details.getByRole("button", { name: /Delete player/ }).click();
    await expect(page).toHaveURL(/\/players$/);
    expect(asked).toContain("Delete Cara Delgado?");
    await expect(roster(page).getByRole("link")).toHaveCount(2);
    expect(api.players.map((p) => p.id)).toEqual([ALICE, BOB]);
    // The form went with the player, so a toast is what says it worked.
    await expect(page.getByTestId("toast")).toHaveText(/Player deleted/);
  });

  test("a save the server refuses is a toast, and the form does not move", async ({ page }) => {
    await page.goto("/players/p-cara");
    const details = page.getByRole("region", { name: "Player details" });
    const name = details.getByLabel("Name", { exact: true });
    await expect(name).toHaveValue("Cara");

    // Registered after the stub's own handler, so it answers first.
    await page.route("**/api/players/p-cara", (route) =>
      route.request().method() === "PUT"
        ? route.fulfill({
            status: 500,
            contentType: "text/plain",
            body: "the database did not answer.",
          })
        : route.fallback()
    );

    await name.fill("Cara Delgado");
    const save = details.getByRole("button", { name: "Save changes" });
    // The height, not the box: the pane is still easing into place.
    const before = (await details.boundingBox())!.height;
    await save.click();

    const notice = page.getByTestId("toast");
    await expect(notice).toHaveAttribute("data-tone", "error");
    await expect(notice).toContainText("Could not save the player");
    await expect(notice).toContainText("The database did not answer.");

    // Nothing was added to the form to say so: it is the size it was, with
    // what was typed still in it and Save ready to be pressed again.
    await expect(save).toBeEnabled();
    expect((await details.boundingBox())!.height).toBe(before);
    await expect(details.getByRole("alert")).toHaveCount(0);
    await expect(name).toHaveValue("Cara Delgado");
    expect(api.players.find((p) => p.id === CARA)?.name).toBe("Cara");
  });

  test("a link to a player who is gone says so and offers the roster", async ({ page }) => {
    await page.goto("/players/p-nobody");
    await expect(page.getByText(/isn't in your roster/)).toBeVisible();

    await page.getByRole("button", { name: "Back to players" }).click();
    await expect(page).toHaveURL(/\/players$/);
    await expect(roster(page).getByRole("link")).toHaveCount(3);
  });

  test("the hand list's player chip still opens the drawer, whose roster link goes to /players", async ({
    page,
  }) => {
    await page.goto("/hand-history");

    // Alice showed cards in hand 101, so her chip is on that row. Exact, because
    // the row's own expand toggle wraps the chip and so contains its name.
    await page.getByRole("button", { name: "Edit Alice", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "Edit player" });
    await expect(editor).toBeVisible();
    await expect(editor.getByLabel("Name", { exact: true })).toHaveValue("Alice");
    // The drawer keeps its own, narrower list: only the hand she showed.
    await expect(editor.getByRole("region", { name: "Showdown hands" })).toContainText("1 hand");

    await editor.getByRole("button", { name: /All players & link hands/ }).click();
    await expect(page).toHaveURL(/\/players$/);
    await expect(roster(page).getByRole("link")).toHaveCount(3);
  });
});

test("an empty roster offers the add-player drawer", async ({ page, context }) => {
  await signIn(context);
  api = await stubSolverApi(context);
  await page.goto("/players");

  await expect(page.getByText(/No players yet/)).toBeVisible();
  await page.getByRole("button", { name: "Add your first player" }).click();

  const drawer = page.getByRole("dialog", { name: "New player" });
  await expect(drawer).toBeVisible();
  // Save needs a name; Cancel closes without writing anything.
  await expect(drawer.getByRole("button", { name: "Save" })).toBeDisabled();
  await drawer.getByRole("button", { name: "Cancel" }).click();
  await expect(drawer).toBeHidden();
});

test("signed out, the page asks for a sign-in and requests nothing", async ({ page }) => {
  api = await stubSolverApi(page);
  await page.addInitScript(() => window.localStorage.setItem("tourSeen", "1"));
  await page.goto("/players/p-alice");

  await expect(page.getByText(/Sign in to build your player roster/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Players", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "+ Add player" })).toHaveCount(0);
});
