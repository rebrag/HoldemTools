import { test, expect, type Page } from "@playwright/test";
import { stubSolverApi, type ApiStub } from "./fixtures/api";
import { openSolutionLibrary } from "./fixtures/solutionBox";
import pinned from "./fixtures/explain-digests.json" with { type: "json" };
import flopFixture from "./fixtures/postflop.json" with { type: "json" };
import turnFixture from "./fixtures/postflop-turn-root.json" with { type: "json" };
import riverFixture from "./fixtures/postflop-river-root.json" with { type: "json" };
import { computeActionAggregates } from "../src/lib/solver/aggregates";
import {
  buildActionCombos,
  buildComboDetail,
  comboKey,
  handClassOf,
} from "../src/lib/solver/comboDetail";
import { buildNodeStats } from "../src/lib/solver/nodeStats";
import {
  betPotPct,
  docToJsonData,
  formatPioAction,
  toSuffix,
} from "../src/lib/solver/postflopNode";
import type { PioSolutionDoc } from "../src/lib/solver/postflopClient";
import { combineDataByHand } from "../src/lib/solver/utils";

/**
 * "Ask about this solution", phase 0 (docs/ai-explanations-plan.md): the API
 * builds a digest of a solved decision, every number in it computed in C#
 * from the published street bundle. The page decodes the same bundle in
 * TypeScript. Two decoders can disagree about a convention - what a share of
 * the range is weighted by, how a bet is named, which unit an EV is in - and
 * an explanation that quotes one number beside a page that shows another is
 * worse than no explanation.
 *
 * fixtures/explain-digests.json is the digest of five decisions of the boards
 * the viewer's own specs are driven by, written by the backend's test
 * (backend/Tests/ExplainDigestTests.cs, UPDATE_FIXTURES=1 dotnet test). This
 * spec holds the page's decoding of those bundles to it:
 *
 *   - an action is named as the page names it, character for character
 *     (formatPioAction), and sized as the page sizes it (betPotPct);
 *   - a share of the range is the number the action summary prints, to the
 *     digit (computeActionAggregates over buildActionCombos);
 *   - a hand class's play and a combo's own row are the numbers the page's
 *     decoder gives (buildComboDetail), weighted by reach;
 *   - both ranges' combos, equity and EV are the page's (buildNodeStats), in
 *     the unit the page settles on;
 *   - and the seat panel and the action summary as they are DRAWN show those
 *     numbers.
 *
 * The summary did not, until this spec was written: see the last test.
 */

type Bundle = { hand_order: string[]; nodes: Record<string, PioSolutionDoc> };
type Manifest = {
  seats: { oop: string; ip: string };
  pot_chips?: number | null;
  effective_stack_chips?: number | null;
  chip_scale?: number | null;
};

const BOARDS: Record<string, { manifest: Manifest; streets: Record<string, Bundle> }> = {
  "postflop.json": {
    manifest: flopFixture.manifest as unknown as Manifest,
    streets: { "r.0": flopFixture.flopBundle as unknown as Bundle },
  },
  "postflop-turn-root.json": {
    manifest: turnFixture.manifest as unknown as Manifest,
    streets: turnFixture.streets as unknown as Record<string, Bundle>,
  },
  "postflop-river-root.json": {
    manifest: riverFixture.manifest as unknown as Manifest,
    streets: riverFixture.streets as unknown as Record<string, Bundle>,
  },
};

/** The rows under a heading, cells split on "|". Row 0 is the table's header. */
function table(text: string, headingStartsWith: string): string[][] {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.startsWith(headingStartsWith));
  expect(start, `no section "${headingStartsWith}"`).toBeGreaterThanOrEqual(0);
  const rows: string[][] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line || line.startsWith("# ")) break;
    rows.push(line.split("|"));
  }
  return rows;
}

/** A printed number is the page's number rounded to the digits it was printed with. */
function printed(cell: string, value: number, what: string) {
  const decimals = cell.includes(".") ? cell.length - cell.indexOf(".") - 1 : 0;
  const halfUnit = 0.5 / 10 ** decimals;
  expect(Math.abs(Number(cell) - value), `${what}: digest ${cell}, page ${value}`).toBeLessThanOrEqual(
    halfUnit + 1e-9
  );
}

test.describe("the digest is the page's own reading of the bundle", () => {
  test("the fixture holds the five decisions", () => {
    expect(pinned.version).toBe(1);
    expect(pinned.digests.map((d) => `${d.fixture} ${d.nodeId}`)).toEqual([
      "postflop.json r:0:c:b138",
      "postflop.json r:0:c",
      "postflop-turn-root.json r:0",
      "postflop-turn-root.json r:0:c:c:9s",
      "postflop-river-root.json r:0:c:b363",
    ]);
    for (const digest of pinned.digests) {
      expect(new TextEncoder().encode(digest.text).length).toBe(digest.bytes);
      // No name, id or path of anybody's is in a digest: seats are positions.
      expect(digest.text + digest.selection).not.toMatch(/gametree|uid|_line=|seat_meta/i);
    }
  });

  for (const digest of pinned.digests) {
    test(`${digest.fixture} ${digest.nodeId}`, () => {
      const board = BOARDS[digest.fixture];
      const bundle = board.streets[digest.street];
      const doc = bundle.nodes[toSuffix(digest.nodeId)];
      const { manifest } = board;
      const eff = manifest.effective_stack_chips;
      const combos = doc.combos!;
      const actor = manifest.seats[combos.actor];
      const text = digest.text;

      /* ---- names and sizes ---- */
      const labels = combos.actions.map((pio) =>
        formatPioAction(pio, digest.nodeId, eff, manifest.chip_scale)
      );
      expect(new Set(labels).size, "two actions with one label").toBe(labels.length);
      const actions = table(text, `# actions of ${actor}`).slice(1);
      expect(actions.map((r) => r[0])).toEqual(labels);
      expect(actions.map((r) => r[2])).toEqual(
        combos.actions.map((pio) => {
          const pct = betPotPct(pio, digest.nodeId, manifest.pot_chips, eff);
          return pct == null ? "-" : String(pct);
        })
      );

      /* ---- shares of the range: what the action summary prints ---- */
      const detail = buildComboDetail(doc, bundle.hand_order, labels)!;
      const rows = [...detail.byCombo.values()];
      // The plate the page draws for this seat, and the summary's own sums.
      const plate = docToJsonData(doc, combos.actor, actor, 0, eff, manifest.chip_scale);
      const summary = computeActionAggregates(
        combineDataByHand(plate),
        1,
        "bb",
        buildActionCombos(detail)
      );
      expect(summary.map((a) => a.action).sort()).toEqual([...labels].sort());
      labels.forEach((label, a) => {
        const panel = summary.find((s) => s.action === label)!;
        // The panel reads pctOfNode.toFixed(1): the digest's cell is that string.
        expect(actions[a][3], `${label} share of the range`).toBe(panel.pctOfNode.toFixed(1));
        printed(actions[a][4], panel.combos, `${label} combos`);
      });
      expect(summary.reduce((sum, a) => sum + a.pctOfNode, 0)).toBeCloseTo(100, 9);
      // Without the per-combo totals the cells are class averages, and adding
      // those up is not the range: it is what the panel showed before.
      const byClassCount = computeActionAggregates(combineDataByHand(plate));
      expect(byClassCount.reduce((sum, a) => sum + a.combos, 0)).toBeGreaterThan(
        summary.reduce((sum, a) => sum + a.combos, 0) + 1
      );

      /* ---- both ranges, and the unit of an EV ---- */
      const stats = buildNodeStats(doc, manifest.seats, manifest.pot_chips, manifest.chip_scale)!;
      const ranges = table(text, "# both ranges here").slice(1);
      (["oop", "ip"] as const).forEach((role, i) => {
        const seat = stats[role];
        expect(ranges[i][0]).toBe(seat.seat);
        printed(ranges[i][1], seat.combos!, `${role} combos`);
        printed(ranges[i][2], seat.equity! * 100, `${role} equity`);
        printed(ranges[i][3], stats.chipEv ? seat.evMoney! : seat.ev!, `${role} EV`);
      });
      expect(text.includes("\nEV unit: big blinds.\n")).toBe(stats.chipEv);
      expect(text.includes("which are not chips")).toBe(!stats.chipEv);
      const evUnit = stats.chipEv ? (manifest.chip_scale ?? 100) : 1;

      /* ---- every hand class: the page's rows, and what the matrix draws ---- */
      const byClass = new Map<string, typeof rows>();
      for (const row of rows) {
        const cls = handClassOf(row.key.slice(0, 2), row.key.slice(2, 4));
        byClass.set(cls, [...(byClass.get(cls) ?? []), row]);
      }
      const classes = table(text, `# ${actor} by hand class`).slice(1);
      const heavy = [...byClass].filter(([, m]) => m.reduce((s, r) => s + r.weight, 0) >= 0.05);
      expect(classes.map((r) => r[0]).sort()).toEqual(heavy.map(([cls]) => cls).sort());
      const root = doc.root_169!;
      expect(root.strategy.actions).toEqual(combos.actions);
      for (const row of classes) {
        const members = byClass.get(row[0])!;
        const weight = members.reduce((s, r) => s + r.weight, 0);
        printed(row[1], weight, `${row[0]} combos`);
        const gridIndex = root.hand_classes.indexOf(row[0]);
        labels.forEach((label, a) => {
          const freq = members.reduce((s, r) => s + r.weight * r.actions[label].freq, 0) / weight;
          printed(row[2 + a], freq * 100, `${row[0]} ${label}`);
          // The matrix cell is the watcher's average of the same combos, from
          // the solver's own floats rather than the bundle's thousandths.
          expect(
            Math.abs(Number(row[2 + a]) - root.strategy.matrix[a][gridIndex] * 100),
            `${row[0]} ${label} against the matrix`
          ).toBeLessThanOrEqual(0.75);
        });
      }

      /* ---- the selected class, combo by combo ---- */
      const selected = table(digest.selection, `# selected hand class: ${digest.hand}`).slice(1);
      expect(selected.length).toBe(byClass.get(digest.hand)?.length ?? 0);
      expect(selected.length).toBeGreaterThan(0);
      for (const row of selected) {
        const combo = detail.byCombo.get(comboKey(row[0].slice(0, 2), row[0].slice(2, 4)))!;
        expect(combo, `${row[0]} is not a combo the page holds`).toBeTruthy();
        printed(row[1], combo.weight, `${row[0]} weight`);
        labels.forEach((label, a) => {
          printed(row[2 + a], combo.actions[label].freq * 100, `${row[0]} ${label}`);
          const ev = combo.actions[label].ev;
          if (ev == null) expect(row[2 + labels.length + a]).toBe("-");
          else printed(row[2 + labels.length + a], ev / evUnit, `${row[0]} EV of ${label}`);
        });
        printed(row[2 + 2 * labels.length], combo.equity! * 100, `${row[0]} equity`);
      }
    });
  }
});

/* ------------------------------------------------------------------ */
/* The page as it is drawn                                            */
/* ------------------------------------------------------------------ */

test.describe("the page as it is drawn", () => {
  const { stacks, board, index, manifest, flopBundle } = flopFixture;
  const digestOf = (nodeId: string) =>
    pinned.digests.find((d) => d.fixture === "postflop.json" && d.nodeId === nodeId)!;
  let api: ApiStub;

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem("tourSeen", "1");
      window.localStorage.setItem("singleRangeView", "1");
      window.localStorage.setItem("ht_dev_signed_in", "true");
    });
    api = await stubSolverApi(page, {
      postflop: { index, manifest, streets: { "r.0": flopBundle }, stacks },
    });
    await page.goto("/solutions/nlh");
  });

  test.afterEach(() => {
    if (api) expect(api.unhandled).toEqual([]);
  });

  /** Open the fixture board and walk to r:0:c, where the big blind bets or checks. */
  async function openDecision(page: Page) {
    await openSolutionLibrary(page);
    await page.locator(`button[title="Open ${board}"]`).click();
    await expect(page.getByTestId("hand-cell").first()).toBeVisible();
    await page.locator('button[title="Click to see reactions to Check"]').click();
    await expect(page.locator('button[title^="Click to see reactions to Bet"]')).toBeVisible();
  }

  test("the seat panel shows the digest's combos, equity and EV", async ({ page, isMobile }) => {
    /* The seat panel beside the matrix is the desktop study layout's. */
    test.skip(!!isMobile, "study layout is desktop-only");
    await openDecision(page);
    const ranges = table(digestOf("r:0:c").text, "# both ranges here").slice(1);

    for (const [i, role] of (["oop", "ip"] as const).entries()) {
      const cells = Object.fromEntries(
        await page
          .locator(`[data-testid="seat-stats-row"][data-role="${role}"] [data-testid="seat-stat"]`)
          .evaluateAll((ns) =>
            ns.map((n) => [n.getAttribute("data-metric"), (n.lastElementChild?.textContent ?? "").trim()])
          )
      ) as Record<string, string>;
      // "734.9", "36.76%", and on this tournament-equity board an EV with no unit.
      expect(cells.Combos).toBe(ranges[i][1]);
      printed(ranges[i][2], Number(cells.Equity.replace("%", "")), `${role} equity`);
      expect(cells.EV).toBe(ranges[i][3]);
    }
  });

  /* The action summary's panels are shares of the RANGE.
   *
   * They were not, on a postflop decision, until this spec was written
   * (2026-12-26). A postflop plate's cells are the 169 class averages, and the
   * summary added them up giving every class its full count of combos (6, 4
   * or 12) whatever the seat still held of it. Here it read Bet 57.1% of 430.0
   * combos where the range is 352.7 combos and bets 57.6% of them - which is
   * also PioSOLVER's own frequency for the bet (global_freq of r:0:c:b138,
   * 0.5763). One decision later it read Raise 25.1 / Call 32.1 / Fold 42.8
   * where the solve is 22.4 / 28.9 / 48.7. The seat panel beside it already
   * showed the range's real combo count and the matrix's cell heights were
   * already scaled by reach; the summary had been left behind.
   *
   * It now takes its totals from the per-combo data (buildActionCombos), the
   * same sums the digest makes, so an explanation that quotes a share quotes
   * the number on the panel. Both layouts draw the same component. */
  test("the action summary shows the digest's shares of the range", async ({ page }) => {
    await openDecision(page);

    /** Every panel of the summary reads the digest's row for its action. */
    const summaryIs = async (nodeId: string, actor: string) => {
      const actions = table(digestOf(nodeId).text, `# actions of ${actor}`).slice(1);
      expect(actions.length).toBeGreaterThan(1);
      for (const [label, , , share, combos] of actions) {
        const panel = page.locator(`button[title="Click to see reactions to ${label}"]`);
        // "57.6%" over "203.09 combos"; "57.6%" beside "203.1c" on a phone.
        await expect(panel).toContainText(`${share}%`);
        const shown = (await panel.innerText()).replace(/\s+/g, " ").trim();
        expect(shown, `${label}: the panel reads "${shown}"`).toMatch(/[\d.]+ ?(combos|c)$/);
        printed(combos, Number(/([\d.]+) ?(?:combos|c)$/.exec(shown)![1]), `${label} combos`);
      }
    };

    await summaryIs("r:0:c", "BB");

    // One decision on: the small blind facing the bet, four actions.
    await page.locator('button[title^="Click to see reactions to Bet"]').click();
    await expect(page.locator('button[title="Click to see reactions to Fold"]')).toBeVisible();
    await summaryIs("r:0:c:b138", "SB");
  });
});
