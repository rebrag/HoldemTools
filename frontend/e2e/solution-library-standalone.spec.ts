import { test, expect, type Page } from "@playwright/test";
import { stubSolverApi, type ApiStub } from "./fixtures/api";
import { openSolutionLibrary } from "./fixtures/solutionBox";
import fixture from "./fixtures/postflop.json" with { type: "json" };

/**
 * A board solved from a tree built on /solver has no preflop sim and no line
 * behind it - nothing was raised or called to get there. What says which spot
 * it is, is the name its author typed, so that name has to be what the library
 * lists it under and what the open board shows.
 *
 * The name and the "standalone" source are attached per viewer by the API
 * (PostflopLibraryOverlay, from the SolveJobs row); here they are part of the
 * index fixture, which is exactly what the API sends the board's owner.
 */

const { stacks, board, index, manifest, flopBundle } = fixture;
const SIM_BOARD = "AsKdQc";
const LABEL = "BTN vs BB, single-raised pot";

const entry = (index.entries as Record<string, unknown>[])[0];
const libraryIndex = {
  ...index,
  entries: [
    { ...entry, source: "standalone", label: LABEL, solve_job_id: "job-1" },
    { ...entry, board: SIM_BOARD, source: "sim" },
  ],
};

let api: ApiStub;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem("tourSeen", "1");
    window.localStorage.setItem("singleRangeView", "1");
    window.localStorage.setItem("ht_dev_signed_in", "true");
  });
  api = await stubSolverApi(page, {
    postflop: { index: libraryIndex, manifest, streets: { "r.0": flopBundle }, stacks },
  });
});

test.afterEach(() => {
  if (api) expect(api.unhandled).toEqual([]);
});

const openLibrary = async (page: Page) => {
  await openSolutionLibrary(page);
  await expect(page.getByRole("heading", { name: "Solution Library" })).toBeVisible();
};

test("a custom solve is listed under its name, apart from the sim boards", async ({ page }) => {
  await page.goto("/solutions/nlh");
  await openLibrary(page);

  const custom = page.getByTestId("library-custom-section");
  await expect(custom).toContainText("From the solver");
  const row = custom.getByTestId("library-custom-solve");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(LABEL);
  await expect(row.locator(`[data-testid="library-board"][data-board="${board}"]`)).toBeVisible();

  // It is not also filed as a sim board under an "Unknown line" heading.
  const sims = page.getByTestId("library-sim-section");
  await expect(sims.locator(`[data-board="${SIM_BOARD}"]`)).toBeVisible();
  await expect(sims.locator(`[data-board="${board}"]`)).toHaveCount(0);
});

test("opening it by name shows the name ahead of the flop", async ({ page }) => {
  await page.goto("/solutions/nlh");
  await openLibrary(page);
  await page.getByTestId("library-custom-solve").getByText(LABEL).click();

  await expect(page.getByTestId("solve-label")).toHaveText(LABEL);
  await expect(page.getByText("FLOP", { exact: true }).first()).toBeVisible();
});

test("the link /solver gives a finished job opens the board, labelled", async ({ page }) => {
  // The same deep link lib/solver/standaloneSolve.ts jobSolutionUrl builds.
  const key = `${entry.stacks}|${entry.node_name}|${board}`;
  await page.goto(`/solutions/nlh?open=${encodeURIComponent(key)}`);
  await expect(page.getByTestId("solve-label")).toHaveText(LABEL);
});

test("a sim board carries no such label", async ({ page }) => {
  await page.goto("/solutions/nlh");
  await openLibrary(page);
  await page.locator(`[data-testid="library-board"][data-board="${SIM_BOARD}"]`).click();
  await expect(page.getByText("FLOP", { exact: true }).first()).toBeVisible();
  await expect(page.getByTestId("solve-label")).toHaveCount(0);
});
