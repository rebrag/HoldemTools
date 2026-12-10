import { test, expect, type Page } from "@playwright/test";
import { stubSolverApi, type ApiStub, type PresetCall } from "./fixtures/api";
import capabilities from "./fixtures/solver-capabilities.json" with { type: "json" };
import catalogueFixture from "./fixtures/range-presets.json" with { type: "json" };
import { presetsOffered, readCapabilities } from "../src/lib/solver/capabilities";
import {
  buildPloUpload,
  defaultPloDraft,
  ploDraftBlocker,
  readPloDraft,
  withKnownPresets,
} from "../src/lib/solver/ploStandalone";
import {
  nameFromFile,
  pickPreset,
  presetOptionLabel,
  presetTags,
  readPresetCatalogue,
  roleFromName,
  type RangePreset,
} from "../src/lib/solver/rangePresets";

/**
 * Preflop range presets: the catalogue, which preset a seat gets, and the
 * page they are pasted in on (/admin/plo-ranges).
 *
 * fixtures/range-presets.json is the API's own list response for four sample
 * presets (backend RangePresetTests writes it with UPDATE_FIXTURES=1), so the
 * reader and the page are held to a response the API actually sends.
 */

const catalogue = readPresetCatalogue(catalogueFixture)!;
const byName = (name: string) => catalogue.presets.find((p) => p.name === name)!;

test.describe("the catalogue", () => {
  test("is read field by field, and an entry this build cannot use is left out", () => {
    expect(catalogue.game).toBe("plo");
    expect(catalogue.canEdit).toBe(true);
    expect(catalogue.positions).toEqual(["SB", "BB", "UTG", "UTG1", "LJ", "HJ", "CO", "BTN"]);
    expect(catalogue.presets.map((p) => [p.id, p.name, p.role, p.position])).toEqual([
      ["preset00000001", "Raise 14%", "open", null],
      ["preset00000002", "Raise 23%", "open", "BTN"],
      ["preset00000003", "Call RFI", "flatCall", null],
      ["preset00000004", "Loose call RFI", "bbDefend", "BB"],
    ]);
    expect(presetTags(byName("Loose call RFI"))).toBe("Big blind defend · BB · 6-handed · 100bb");
    expect(presetTags(byName("Raise 14%"))).toBe("Raise first in");
    expect(presetOptionLabel({ ...byName("Raise 23%"), pctOfHands: 22.77 })).toBe("Raise 23% (22.8% of hands)");

    expect(readPresetCatalogue(null)).toBeNull();
    expect(readPresetCatalogue({ presets: "four" })).toBeNull();
    const odd = readPresetCatalogue({
      presets: [null, { id: "a" }, { id: "abcdefgh", name: "5-bet", role: "fiveBet" }, catalogueFixture.presets[0]],
    })!;
    expect(odd.presets.map((p) => p.name)).toEqual(["Raise 14%"]);
    expect(odd.canEdit).toBe(false);
  });

  test("is offered only while the capabilities say a worker resolves presets", () => {
    const caps = readCapabilities(capabilities);
    expect(presetsOffered(caps, "plo")).toBe(true);
    expect(presetsOffered(caps, "nlhe")).toBe(false);
    expect(presetsOffered(null, "plo")).toBe(false);
    expect(presetsOffered({ ...caps, available: false }, "plo")).toBe(false);
    // An API from before the key.
    const older = structuredClone(capabilities) as Record<string, unknown>;
    delete older.rangePresets;
    expect(presetsOffered(readCapabilities(older), "plo")).toBe(false);
  });
});

test.describe("which preset a seat gets", () => {
  // The catalogue as it starts out: four ranges named by what they are and
  // how wide, tagged with a role and nothing else.
  const range = (name: string, role: RangePreset["role"], pctOfHands: number): RangePreset => ({
    id: name.toLowerCase().replace(/[^a-z0-9]/g, "").padEnd(8, "0"),
    name,
    game: "plo",
    role,
    position: null,
    vsPosition: null,
    tableSize: null,
    stackBb: null,
    hands: Math.round(pctOfHands * 3000),
    combos: pctOfHands * 2707.25,
    pctOfHands,
    format: "monker_csv",
    updatedUtc: null,
  });
  const started = [
    range("Raise 14%", "open", 13.75),
    range("Raise 23%", "open", 22.77),
    range("Call RFI", "flatCall", 24.5),
    range("Loose Call RFI", "flatCall", 33.17),
  ];
  const pick = (presets: RangePreset[], role: RangePreset["role"], position: string, vs = "BB") =>
    pickPreset(presets, { role, position, vsPosition: vs, tableSize: 6, stackBb: 100 })?.name ?? null;

  test("with nothing but widths to go on, the seat decides: late seats and the big blind play wide", () => {
    for (const seat of ["UTG", "UTG1", "LJ", "HJ"]) expect(pick(started, "open", seat)).toBe("Raise 14%");
    for (const seat of ["CO", "BTN", "SB"]) expect(pick(started, "open", seat)).toBe("Raise 23%");
    // A caller in the big blind was closing the action; anyone else was not.
    expect(pick(started, "bbDefend", "BB", "BTN")).toBe("Loose Call RFI");
    expect(pick(started, "flatCall", "BTN", "CO")).toBe("Call RFI");
    expect(pick(started, "flatCall", "SB", "BTN")).toBe("Call RFI");
    // The answer never depends on the order of the list.
    expect(pick([...started].reverse(), "open", "BTN")).toBe("Raise 23%");
    expect(pick([...started].reverse(), "open", "UTG")).toBe("Raise 14%");
  });

  test("a role with no preset of its own takes the nearest thing, or nothing", () => {
    // A 3-bettor is tighter than any opener: the tightest raise, whatever the seat.
    expect(pick(started, "threeBet", "BTN", "CO")).toBe("Raise 14%");
    // Someone who called a 3-bet opened first: their own open.
    expect(pick(started, "threeBetCall", "BTN", "BB")).toBe("Raise 23%");
    expect(pick(started, "threeBetCall", "UTG", "BB")).toBe("Raise 14%");
    // Nothing here is a limping range, and a raise is not a stand-in for one.
    expect(pick(started, "limp", "BTN")).toBeNull();
    expect(pick([], "open", "BTN")).toBeNull();
    expect(pick(started.slice(0, 2), "bbDefend", "BB")).toBeNull();

    const withThreeBet = [...started, range("3-bet 6%", "threeBet", 6)];
    expect(pick(withThreeBet, "threeBet", "BTN", "CO")).toBe("3-bet 6%");
  });

  test("a tag is a statement: a match wins, and a range tagged for another seat loses", () => {
    // The fixture's catalogue: a raise tagged BTN, a call tagged BB at 100bb six-handed.
    const tagged = catalogue.presets;
    expect(pick(tagged, "open", "BTN")).toBe("Raise 23%");
    // Tagged for the button, so not the cutoff's, though the cutoff plays wide.
    expect(pick(tagged, "open", "CO")).toBe("Raise 14%");
    expect(pick(tagged, "open", "UTG")).toBe("Raise 14%");
    expect(pick(tagged, "bbDefend", "BB", "BTN")).toBe("Loose call RFI");
    expect(pick(tagged, "flatCall", "CO", "UTG")).toBe("Call RFI");

    // The seat outweighs everything after it; depth is given up first.
    const utg = { ...range("UTG 100bb", "open", 12), position: "UTG", stackBb: 100 };
    const utgDeep = { ...range("UTG 200bb", "open", 16), position: "UTG", stackBb: 200 };
    const anyDeep = { ...range("Any 200bb", "open", 20), stackBb: 200 };
    const want = (stackBb: number) =>
      pickPreset([utg, utgDeep, anyDeep], { role: "open", position: "UTG", stackBb })!.name;
    expect(want(100)).toBe("UTG 100bb");
    expect(want(110)).toBe("UTG 100bb"); // within a quarter
    expect(want(200)).toBe("UTG 200bb");
    // Neither depth fits 40bb: the seat still decides, then the width.
    expect(want(40)).toBe("UTG 100bb");
    expect(pickPreset([utgDeep, anyDeep], { role: "open", position: "BTN", stackBb: 200 })!.name).toBe("Any 200bb");

    const vsBtn = { ...range("BB vs BTN", "bbDefend", 40), position: "BB", vsPosition: "BTN" };
    const vsUtg = { ...range("BB vs UTG", "bbDefend", 25), position: "BB", vsPosition: "UTG" };
    expect(pick([vsBtn, vsUtg], "bbDefend", "BB", "UTG")).toBe("BB vs UTG");
    expect(pick([vsBtn, vsUtg], "bbDefend", "BB", "BTN")).toBe("BB vs BTN");
  });
});

test.describe("a draft that names a preset", () => {
  const draft = { ...defaultPloDraft(), board: "Ah Kd 7c 4s 2d" };

  test("uploads the id in place of the range, and needs no typed range for that seat", () => {
    const named = { ...draft, oopRange: "", oopPreset: "preset00000004" };
    expect(ploDraftBlocker({ ...draft, oopRange: "" })).toBe("BB needs a range.");
    expect(ploDraftBlocker(named)).toBeNull();
    expect(buildPloUpload(named).engineTree.players).toEqual([
      { seat: "BB", stack: 8000, preset: "preset00000004" },
      { seat: "BTN", stack: 8000, range: "*" },
    ]);
  });

  test("is read back from storage, and only as an id the API could have minted", () => {
    const saved = JSON.parse(JSON.stringify({ ...draft, oopPreset: "preset00000004", ipPreset: "../index" }));
    const read = readPloDraft(saved);
    expect(read.oopPreset).toBe("preset00000004");
    expect(read).not.toHaveProperty("ipPreset");
    expect(readPloDraft(JSON.parse(JSON.stringify(draft)))).not.toHaveProperty("oopPreset");
  });

  test("falls back to its typed range when the preset is not there to send", () => {
    const named = { ...draft, oopRange: "AA", oopPreset: "preset00000004", ipPreset: "preset00000002" };
    const known = new Set(["preset00000002"]);
    expect(withKnownPresets(named, new Set(["preset00000004", "preset00000002"]))).toBe(named);
    const some = withKnownPresets(named, known);
    expect(some).not.toHaveProperty("oopPreset");
    expect(some.ipPreset).toBe("preset00000002");
    expect(some.oopRange).toBe("AA");
    // Presets not offered at all: every seat is typed.
    const none = withKnownPresets(named, null);
    expect(buildPloUpload(none).engineTree.players.map((p) => "range" in p && p.range)).toEqual(["AA", "*"]);
    expect(withKnownPresets(draft, null)).toBe(draft);
  });
});

test("a file's name is a starting point for the preset's name and role", () => {
  expect(nameFromFile("Raise14percent.txt")).toBe("Raise 14%");
  expect(nameFromFile("Raise23percent.txt")).toBe("Raise 23%");
  expect(nameFromFile("CallRFI.txt")).toBe("Call RFI");
  expect(nameFromFile("LooseCallRFI.txt")).toBe("Loose Call RFI");
  expect(nameFromFile("C:\\ranges\\btn_3bet_vs_co.csv")).toBe("btn 3bet vs co");
  expect(roleFromName("Raise14percent.txt")).toBe("open");
  expect(roleFromName("CallRFI.txt")).toBe("flatCall");
  expect(roleFromName("LooseCallRFI.txt")).toBe("flatCall");
  expect(roleFromName("BB defend vs BTN.txt")).toBe("bbDefend");
  expect(roleFromName("btn_3bet_vs_co.csv")).toBe("threeBet");
  expect(roleFromName("call 3bet.txt")).toBe("threeBetCall");
  expect(roleFromName("limp.txt")).toBe("limp");
  expect(roleFromName("ranges.txt")).toBeNull();
});

/* ------------------------------------------------------------ the page */

const CSV = "KhKs3s2s,0.03,1995\nAhAs3s2s,1,8023\nAhKh3s2s,0.02,-232\n";
const PREVIEW = {
  format: "monker_csv",
  formatLabel: "MonkerSolver CSV (hand, weight, EV)",
  hands: 3,
  combos: 1.05,
  pctOfHands: 0,
  zeroWeight: 0,
  sha256: "0".repeat(64),
};

async function open(page: Page, opts: Parameters<typeof stubSolverApi>[1] = {}, signedIn = true): Promise<ApiStub> {
  await page.addInitScript((isSignedIn) => {
    try {
      window.localStorage.setItem("tourSeen", "1");
      window.localStorage.setItem("ht_dev_signed_in", isSignedIn ? "true" : "false");
    } catch {
      /* not the app's document yet */
    }
  }, signedIn);
  const api = await stubSolverApi(page, { rangePresets: catalogueFixture, ...opts });
  await page.goto("/admin/plo-ranges");
  return api;
}

test.describe("/admin/plo-ranges", () => {
  test("lists the presets with their tags and widths", async ({ page }) => {
    await open(page);
    const rows = page.getByTestId("preset-row");
    await expect(rows).toHaveCount(4);
    await expect(rows.nth(1)).toContainText("Raise 23%");
    await expect(rows.nth(1)).toContainText("Raise first in · BTN · 0.0% of hands · 5 hands");
    await expect(rows.nth(3)).toContainText("Big blind defend · BB · 6-handed · 100bb");
  });

  test("a file is read by the API, named from the file, and saved with its tags", async ({ page }) => {
    let presets = catalogueFixture.presets;
    const saved = { ...catalogueFixture.presets[1], id: "preset00000005", name: "Raise 23%", position: "CO" };
    const api = await open(page, {
      rangePresets: () => ({ ...catalogueFixture, presets }),
      presetWrite: (call: PresetCall) =>
        call.dryRun ? { body: { ok: true, dryRun: true, preview: PREVIEW } } : { body: { ok: true, preset: saved, preview: PREVIEW } },
    });

    await page.getByTestId("presets-file").setInputFiles({
      name: "Raise23percent.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(CSV),
    });
    // Read at once, by the API: the page does not parse a range.
    await expect(page.getByTestId("presets-preview")).toHaveText(
      "MonkerSolver CSV (hand, weight, EV): 3 hands, 1.1 combos, 0.00% of all hands"
    );
    expect(api.presetCalls).toEqual([{ method: "POST", id: null, dryRun: true, body: { game: "plo", text: CSV } }]);
    await expect(page.getByTestId("presets-new-name")).toHaveValue("Raise 23%");
    await expect(page.getByTestId("presets-new-role")).toHaveValue("open");

    await page.getByTestId("presets-new-position").selectOption("CO");
    await page.getByTestId("presets-new-tableSize").selectOption("6");
    await page.getByTestId("presets-new-stackBb").fill("100");
    presets = [...catalogueFixture.presets, saved];
    await page.getByTestId("presets-save").click();

    await expect(page.getByTestId("presets-notice")).toContainText("Saved Raise 23%");
    expect(api.presetCalls[1]).toEqual({
      method: "POST",
      id: null,
      dryRun: false,
      body: {
        game: "plo",
        name: "Raise 23%",
        role: "open",
        position: "CO",
        vsPosition: null,
        tableSize: 6,
        stackBb: 100,
        text: CSV,
      },
    });
    // The list is the API's again, and the form is ready for the next range.
    await expect(page.getByTestId("preset-row")).toHaveCount(5);
    await expect(page.getByTestId("presets-text")).toHaveValue("");
    await expect(page.getByTestId("presets-new-name")).toHaveValue("");
  });

  test("a whole range is held and shown by its size, never put in the box", async ({ page }) => {
    const api = await open(page, {
      presetWrite: () => ({ body: { ok: true, dryRun: true, preview: { ...PREVIEW, hands: 2000 } } }),
    });
    const big = Array.from({ length: 2000 }, () => "AhAs3s2s,1,8023").join("\n");
    await page.getByTestId("presets-file").setInputFiles({
      name: "LooseCallRFI.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(big),
    });
    await expect(page.getByTestId("presets-held")).toContainText(
      `LooseCallRFI.txt: ${big.length.toLocaleString("en-US")} characters.`
    );
    await expect(page.getByTestId("presets-text")).toHaveCount(0);
    await expect(page.getByTestId("presets-preview")).toContainText("2,000 hands");
    await expect(page.getByTestId("presets-new-name")).toHaveValue("Loose Call RFI");
    await expect(page.getByTestId("presets-new-role")).toHaveValue("flatCall");
    expect((api.presetCalls[0].body as { text: string }).text).toBe(big);

    await page.getByRole("button", { name: "Clear" }).click();
    await expect(page.getByTestId("presets-text")).toHaveValue("");
    await expect(page.getByTestId("presets-preview")).toHaveCount(0);
  });

  test("a paste the API cannot read is said in its words, and nothing is saved", async ({ page }) => {
    const error = "line 2: AhAs3s2s is listed twice.";
    const api = await open(page, {
      presetWrite: () => ({ status: 400, body: { error, code: "range_text" } }),
    });
    await page.getByTestId("presets-text").fill("AhAs3s2s,1\nAhAs3s2s,1");
    await expect(page.getByTestId("presets-save")).toBeDisabled(); // no name yet
    await page.getByTestId("presets-check").click();
    await expect(page.getByTestId("presets-error")).toHaveText(error);
    await expect(page.getByTestId("presets-preview")).toHaveCount(0);

    await page.getByTestId("presets-new-name").fill("Twice");
    await page.getByTestId("presets-save").click();
    await expect(page.getByTestId("presets-error")).toHaveText(error);
    await expect(page.getByTestId("presets-text")).toHaveValue("AhAs3s2s,1\nAhAs3s2s,1");
    expect(api.presetCalls.map((c) => c.dryRun)).toEqual([true, false]);
  });

  test("a preset is retagged and deleted from its row", async ({ page }) => {
    const api = await open(page);
    const row = page.getByTestId("preset-row").nth(0);
    await row.getByTestId("presets-edit").click();
    await expect(row.getByTestId("presets-edit-name")).toHaveValue("Raise 14%");
    await row.getByTestId("presets-edit-name").fill("Early raise");
    await row.getByTestId("presets-edit-position").selectOption("UTG");
    await row.getByTestId("presets-edit-save").click();
    await expect(row.getByTestId("presets-edit-save")).toHaveCount(0);
    expect(api.presetCalls[0]).toEqual({
      method: "PUT",
      id: "preset00000001",
      dryRun: false,
      body: {
        game: "plo",
        name: "Early raise",
        role: "open",
        position: "UTG",
        vsPosition: null,
        tableSize: null,
        stackBb: null,
      },
    });

    // Deleting asks first, and says what it does not undo.
    await row.getByTestId("presets-delete").click();
    await expect(row).toContainText("Solves already queued keep their range.");
    expect(api.presetCalls).toHaveLength(1);
    await row.getByTestId("presets-delete-confirm").click();
    await expect(row.getByTestId("presets-delete-confirm")).toHaveCount(0);
    expect(api.presetCalls[1]).toEqual({ method: "DELETE", id: "preset00000001", dryRun: false, body: null });
  });

  test("an account that is not an admin reads the list and is offered nothing else", async ({ page }) => {
    const api = await open(page, { rangePresets: { ...catalogueFixture, canEdit: false } });
    await expect(page.getByTestId("preset-row")).toHaveCount(4);
    await expect(page.getByTestId("presets-read-only")).toBeVisible();
    await expect(page.getByTestId("presets-add")).toHaveCount(0);
    await expect(page.getByTestId("presets-edit")).toHaveCount(0);
    await expect(page.getByTestId("presets-delete")).toHaveCount(0);
    expect(api.presetCalls).toEqual([]);
  });

  test("signed out, it asks for a sign-in and requests nothing", async ({ page }) => {
    const requests: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("/api/ranges/")) requests.push(r.url());
    });
    await open(page, {}, false);
    await expect(page.getByTestId("presets-signed-out")).toBeVisible();
    expect(requests).toEqual([]);
  });
});
