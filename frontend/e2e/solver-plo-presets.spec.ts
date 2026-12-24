import { test, expect, type Page } from "@playwright/test";
import { stubSolverApi, type ApiStub } from "./fixtures/api";
import capabilities from "./fixtures/solver-capabilities.json" with { type: "json" };
import catalogue from "./fixtures/range-presets.json" with { type: "json" };
import defaultUpload from "./fixtures/solver-plo-upload.json" with { type: "json" };

/**
 * A range preset on /solver: a seat of a Pot-Limit Omaha tree names a whole
 * preflop range from the catalogue instead of typing one.
 *
 * Both responses the page is driven by are the API's real ones.
 * fixtures/solver-capabilities.json says a worker resolves presets (its
 * `rangePresets` block, from the worker's real report), and
 * fixtures/range-presets.json is the catalogue GET /api/ranges/presets
 * answers for four sample presets (backend RangePresetTests writes it).
 *
 * The upload is pinned without a file of its own: it is the page's default
 * river (fixtures/solver-plo-upload.json) with each seat's `range` replaced by
 * `preset: <id>`. The backend suite posts exactly that against the same four
 * presets (PloPresetSolveTests), and what the API then stores is the job the
 * worker's suite solves with a real engine (watcher/tests/test_range_presets.py).
 */

const RAISE_23 = "preset00000002";
const LOOSE_CALL = "preset00000004";
const JOB_ID = "5d0c9b1a-6e2f-4a3b-8c7d-0e1f2a3b4c5d";

const UPLOAD_OK = {
  body: {
    ok: true,
    jobId: JOB_ID,
    deduped: false,
    solver: "htsolver",
    typicalSeconds: null,
    kind: "standalone",
    game: "plo",
    label: "BTN vs BB, river",
    resultStacks: "80BB_80BTN",
    board: "AhKd7c4s2d",
  },
};

const LIMITS = {
  unlimited: false,
  maxOpenJobs: 1,
  dailyCap: 10,
  openJobs: 0,
  usedToday: 0,
  nextSlotUtc: null,
  refusal: null,
  refusalCode: null,
};

type Opts = Parameters<typeof stubSolverApi>[1];

async function open(page: Page, opts: Opts = {}, draft?: Record<string, unknown>): Promise<ApiStub> {
  await page.addInitScript((saved) => {
    try {
      window.localStorage.setItem("tourSeen", "1");
      window.localStorage.setItem("ht_dev_signed_in", "true");
      if (saved && !window.sessionStorage.getItem("seeded")) {
        window.sessionStorage.setItem("seeded", "1");
        window.localStorage.setItem("ht.solver.game.v1", "plo");
        window.localStorage.setItem("ht.solver.plo.draft.v1", JSON.stringify(saved));
      }
    } catch {
      /* not the app's document yet */
    }
  }, draft ?? null);
  const api = await stubSolverApi(page, {
    rangePresets: catalogue,
    ...opts,
    solver: { capabilities, standalone: { jobs: [], limits: LIMITS }, upload: UPLOAD_OK, ...opts.solver },
  });
  await page.goto("/solver");
  return api;
}

const pickPlo = (page: Page) => page.getByTestId("solver-games").locator('[data-option="plo"]').click();

/** The page's default river, as the fixture holds it, with presets for seats. */
const withPresets = (oop: string | null, ip: string | null) => {
  const body = structuredClone(defaultUpload) as unknown as {
    engineTree: { players: Record<string, unknown>[] };
  } & Record<string, unknown>;
  const name = (seat: number, id: string | null) => {
    if (!id) return;
    const { range: _range, ...rest } = body.engineTree.players[seat];
    void _range;
    body.engineTree.players[seat] = { ...rest, preset: id };
  };
  name(0, oop);
  name(1, ip);
  return body;
};

test("a seat can name a preset, and the upload carries its id in place of a range", async ({ page }) => {
  const api = await open(page);
  await pickPlo(page);
  await page.getByTestId("solver-name").fill("BTN vs BB, river");
  await page.getByLabel("Board").fill("Ah Kd 7c 4s 2d");

  // Typed is where a seat starts, and the text says a preset is an option.
  await expect(page.getByTestId("plo-form")).toContainText("or pick a preset");
  await expect(page.getByTestId("plo-range-mode-oop-typed")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("plo-range-oop")).toHaveValue("*");

  // The list is the catalogue's, each range named with its width.
  await page.getByTestId("plo-range-mode-oop-preset").click();
  const oop = page.getByTestId("plo-preset-oop");
  await expect(oop.locator("option")).toHaveText(
    catalogue.presets.map((p) => `${p.name} (${p.pctOfHands.toFixed(1)}% of hands)`)
  );
  await expect(page.getByTestId("plo-range-oop")).toHaveCount(0);
  await oop.selectOption(LOOSE_CALL);
  await expect(page.getByTestId("plo-preset-oop-detail")).toHaveText(
    "Big blind defend · BB · 6-handed · 100bb · 6 hands, from a preflop solver."
  );

  await page.getByTestId("plo-range-mode-ip-preset").click();
  await page.getByTestId("plo-preset-ip").selectOption(RAISE_23);
  await expect(page.getByTestId("plo-preset-ip-detail")).toContainText("Raise first in · BTN");

  await page.getByTestId("solver-submit").click();
  await expect(page.getByTestId("toast")).toContainText("Solve queued");
  expect(api.gameTrees).toEqual([withPresets(LOOSE_CALL, RAISE_23)]);
});

test("one seat on a preset and one typed; the swap moves both; Typed gives the text back", async ({ page }) => {
  const api = await open(page);
  await pickPlo(page);
  await page.getByTestId("solver-name").fill("BTN vs BB, river");
  await page.getByLabel("Board").fill("Ah Kd 7c 4s 2d");
  await page.getByTestId("plo-range-oop").fill("AA:xxyy");

  await page.getByTestId("plo-range-mode-oop-preset").click();
  await page.getByTestId("plo-preset-oop").selectOption(RAISE_23);
  // The typed text is kept under the preset, not thrown away.
  await page.getByTestId("plo-range-mode-oop-typed").click();
  await expect(page.getByTestId("plo-range-oop")).toHaveValue("AA:xxyy");
  await page.getByTestId("plo-range-mode-oop-preset").click();
  await page.getByTestId("plo-preset-oop").selectOption(RAISE_23);

  // Swapping the ranges takes the preset with them.
  await page.getByRole("button", { name: "Swap OOP and IP ranges" }).click();
  await expect(page.getByTestId("plo-preset-ip")).toHaveValue(RAISE_23);
  await expect(page.getByTestId("plo-range-oop")).toHaveValue("*");
  await expect(page.getByTestId("plo-range-mode-oop-typed")).toHaveAttribute("aria-pressed", "true");

  await page.getByTestId("solver-submit").click();
  await expect(page.getByTestId("toast")).toContainText("Solve queued");
  expect(api.gameTrees).toEqual([withPresets(null, RAISE_23)]);

  // The choice is part of the draft.
  await page.reload();
  await expect(page.getByTestId("plo-preset-ip")).toHaveValue(RAISE_23);
});

test("a seat on a preset needs no typed range", async ({ page }) => {
  await open(page);
  await pickPlo(page);
  await page.getByLabel("Board").fill("Ah Kd 7c 4s 2d");
  await page.getByTestId("plo-range-ip").fill("");
  await expect(page.getByTestId("solver-blocker")).toContainText("Player 0 needs a range.");
  await page.getByTestId("plo-range-mode-ip-preset").click();
  await expect(page.getByTestId("solver-blocker")).toHaveCount(0);
  await expect(page.getByTestId("solver-submit")).toBeEnabled();
});

test.describe("when presets are not on offer, every range is typed", () => {
  const SAVED = { street: "river", board: "Ah Kd 7c 4s 2d", label: "BTN vs BB, river", ipPreset: RAISE_23 };

  const noControl = async (page: Page) => {
    await expect(page.getByTestId("plo-form")).toBeVisible();
    // The plain heading, which says why on hover; no "or pick a preset".
    await expect(page.getByTestId("plo-form").getByTitle(/Ranges are typed/)).toBeVisible();
    await expect(page.getByTestId("plo-form")).not.toContainText("pick a preset");
    await expect(page.getByTestId("plo-range-mode-ip-preset")).toHaveCount(0);
    await expect(page.getByTestId("plo-range-ip")).toHaveValue("*");
  };

  test("an API from before presets: its capabilities name none", async ({ page }) => {
    const older = structuredClone(capabilities) as Record<string, unknown>;
    delete older.rangePresets;
    const api = await open(page, { solver: { capabilities: older } }, SAVED);
    await noControl(page);
    // A draft that named a preset is sent with the range it kept.
    await page.getByTestId("solver-submit").click();
    await expect(page.getByTestId("toast")).toContainText("Solve queued");
    expect(api.gameTrees).toEqual([defaultUpload]);
    // And the name is still in the draft for the day presets are back.
    const draft = await page.evaluate(() => JSON.parse(window.localStorage.getItem("ht.solver.plo.draft.v1")!));
    expect(draft.ipPreset).toBe(RAISE_23);
  });

  test("a worker that does not resolve them: the API says so and the page offers none", async ({ page }) => {
    const behind = structuredClone(capabilities);
    Object.assign(behind.rangePresets.games[0], {
      enabled: false,
      restrictedBy: ["worker"],
      reason: "The solver's worker has to be updated before a tree can name a range preset.",
    });
    await open(page, { solver: { capabilities: behind } }, SAVED);
    await noControl(page);
  });

  test("an empty catalogue, and a preset that has been deleted since", async ({ page }) => {
    const api = await open(page, { rangePresets: { ...catalogue, presets: [] } }, SAVED);
    await noControl(page);
    await page.getByTestId("solver-submit").click();
    await expect(page.getByTestId("toast")).toContainText("Solve queued");
    expect(api.gameTrees).toEqual([defaultUpload]);
  });

  test("a preset that is gone from a catalogue that has others reads as typed", async ({ page }) => {
    const rest = { ...catalogue, presets: catalogue.presets.filter((p) => p.id !== RAISE_23) };
    await open(page, { rangePresets: rest }, SAVED);
    await expect(page.getByTestId("plo-range-mode-ip-typed")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("plo-range-ip")).toHaveValue("*");
  });
});

test("a refusal at upload is shown in the API's words", async ({ page }) => {
  const error = "The range preset chosen for BTN is no longer in the catalogue. Pick another, or type the range.";
  await open(page, { solver: { upload: { status: 400, body: { error, code: "preset_unknown" } } } });
  await pickPlo(page);
  await page.getByLabel("Board").fill("Ah Kd 7c 4s 2d");
  await page.getByTestId("plo-range-mode-ip-preset").click();
  await page.getByTestId("solver-submit").click();
  await expect(page.getByTestId("toast")).toHaveAttribute("data-tone", "error");
  await expect(page.getByTestId("toast")).toContainText(error);
});
