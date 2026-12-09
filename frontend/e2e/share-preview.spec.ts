// Pure-function tests for the shared-hand link preview: the mapping in
// src/lib/handSharePreview.ts, the <head> injection in api/_lib/shareHtml.ts,
// and the share-page function end to end with fetch stubbed. No browser; same
// harness as engine-tree.spec.ts.
//
// The rule under test is the spoiler rule: an unfurl shows hero's cards, the
// spot and the flop, and never the turn, the river, a villain's cards, the
// final pot, the result, any postflop action or a custom seat name.
import { test, expect } from "@playwright/test";
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AdvancedHandState } from "../src/pages/handhistory/create/types";
import type { ActionKind } from "../src/pages/handhistory/create/engine";
import { buildHandSummary, parseReplay } from "../src/pages/handhistory/create/replay";
import {
  cardText,
  fmtSpr,
  previewFromRawText,
  previewFromReplay,
  type HandPreview,
} from "../src/lib/handSharePreview";
import {
  BLOCK_END,
  BLOCK_START,
  escapeHtml,
  injectPreview,
  previewTags,
  previewVersion,
  sharePageHtml,
} from "../api/_lib/shareHtml";
import { isValidToken } from "../api/_lib/sharedHand";
import {
  ALL_HANDS,
  endedPreflop,
  handText,
  nlhEndsOnFlop,
  nlhToRiver,
  noHero,
  plo,
  preflopAllIn,
  type SeatSpec,
} from "./shareHands";

// ───────────────────────── fixture hands ─────────────────────────

const preview = (raw: string): HandPreview => {
  const p = previewFromRawText(raw);
  if (!p) throw new Error("no preview");
  return p;
};

// ───────────────────────── mapping ─────────────────────────

test.describe("previewFromReplay", () => {
  test("an NLH hand to the river and the same hand ending on the flop preview identically", () => {
    const river = preview(nlhToRiver);
    const flop = preview(nlhEndsOnFlop);
    expect(river.board).toEqual({ kind: "flop", flop: ["Ks", "7c", "2d"] });
    // Not just the board: nothing in the preview may tell the two apart.
    expect(flop).toEqual(river);
    expect(river.title).toBe(`${cardText("As")}${cardText("Kh")} · BTN vs 2 · NLH $1/$3`);
    expect(river.description).toBe(
      `Single-raised pot · 100bb deep · Flop ${["Ks", "7c", "2d"].map(cardText).join(" ")} · 3-way, 9.3bb pot`
    );
    expect(river.atFlop).toEqual({ players: 3, potBb: 28 / 3, spr: expect.any(Number) });
    expect(river.positions).toBe("BTN vs 2");
  });

  test("a PLO hand shows all four hole cards, the game and a 3-bet pot", () => {
    const p = preview(plo);
    expect(p.heroCards).toEqual(["As", "Ad", "4h", "3h"]);
    expect(p.game).toBe("PLO");
    expect(p.stakes).toBe("$1/$2");
    expect(p.potType).toBe("3-bet pot");
    expect(p.positions).toBe("BTN vs 2");
    // Effective: hero 200 vs the deepest other stack (250) -> 200 / 2 = 100bb.
    expect(p.effectiveBb).toBe(100);
    expect(p.title.startsWith(["As", "Ad", "4h", "3h"].map(cardText).join(""))).toBe(true);
    expect(p.title.endsWith("· PLO $1/$2")).toBe(true);
    expect(p.description).toContain("3-way, 38bb pot"); // 2 + 3x24 + 1 = 75 chips = 37.5bb
  });

  test("a preflop all-in has no board and no slots", () => {
    const p = preview(preflopAllIn);
    expect(p.board).toEqual({ kind: "allInPreflop" });
    expect(p.atFlop).toBeNull();
    expect(p.description).toBe("4-bet+ pot · 100bb deep · All-in preflop");
    expect(p.positions).toBe("BTN vs BB");
    // The engine itself agrees chips were all in: SPR 0 at the flop.
    expect(buildHandSummary(parseReplay(preflopAllIn)!).flopSpr).toBe(0);
  });

  test("a hand that ended preflop without an all-in says Preflop and has no board", () => {
    const p = preview(endedPreflop);
    expect(p.board).toEqual({ kind: "preflop" });
    expect(p.atFlop).toBeNull();
    expect(p.description).toBe("3-bet pot · 100bb deep · Preflop");
    // The opponent is the one who put chips in voluntarily, never "who was
    // left", which would name the winner.
    expect(p.positions).toBe("BTN vs CO");
  });

  test("without a hero the preview leads with game, stakes and positions and shows no cards", () => {
    const p = preview(noHero);
    expect(p.heroCards).toBeNull();
    expect(p.title).toBe("NLH $2/$5 · SB vs BB vs UTG");
    // Second-deepest stack dealt in: 800, 650, 500... -> 650 / 5 = 130bb.
    expect(p.effectiveBb).toBe(130);
    // UTG's recorded cards must not stand in for the missing hero's.
    expect(JSON.stringify(p)).not.toContain("Th");
    expect(p.title).not.toContain(cardText("Th"));
  });

  test("hero cards the author hid until showdown stay hidden in the preview", () => {
    const raw = handText({
      sb: "1",
      bb: "2",
      button: 0,
      hero: 0,
      seats: [
        ["", "200", ["Ah", "Kh"]],
        ["", "200", [null, null]],
        ["", "200", [null, null]],
      ],
      board: ["2c", "7d", "Js"],
      setup: (s) => {
        s.seats[0].hideUntilShowdown = true;
      },
      actions: [["raise", 6], ["fold"], ["call"], ["check"], ["check"]],
    });
    const p = preview(raw);
    expect(p.heroCards).toEqual([null, null]);
    expect(p.title).toBe("BTN vs BB · NLH $1/$2");
    expect(JSON.stringify(p)).not.toContain("Ah");
  });

  test("effective stack is hero against the deepest opponent dealt in", () => {
    const shortHero = handText({
      sb: "1",
      bb: "2",
      button: 0,
      hero: 0,
      seats: [
        ["", "80", ["Ah", "Ad"]],
        ["", "500", [null, null]],
        ["", "300", [null, null]],
      ],
      board: [],
      actions: [["raise", 6], ["fold"], ["fold"]],
    });
    expect(preview(shortHero).effectiveBb).toBe(40);
    const deepHero = handText({
      sb: "1",
      bb: "2",
      button: 0,
      hero: 0,
      seats: [
        ["", "900", ["Ah", "Ad"]],
        ["", "250", [null, null]],
        ["", "301", [null, null]],
      ],
      board: [],
      actions: [["raise", 6], ["fold"], ["fold"]],
    });
    expect(preview(deepHero).effectiveBb).toBe(151); // 301 / 2 = 150.5 -> 151
    expect(preview(deepHero).positions).toBe("BTN");
  });
});

test.describe("pot type", () => {
  // 6-max, hero on the BTN; positions as in NLH_SEATS.
  const seats: SeatSpec[] = Array.from({ length: 6 }, (_, i) => ["", "300", i === 0 ? ["Ah", "Kh"] : [null, null]]);
  const potType = (actions: [ActionKind, number?][], setup?: (s: AdvancedHandState) => void) =>
    preview(handText({ sb: "1", bb: "2", button: 0, hero: 0, seats, board: [], actions, setup })).potType;

  test("blinds are posts, not raises", () => {
    // Everyone limps, BB checks.
    expect(
      potType([["call"], ["call"], ["call"], ["call"], ["call"], ["check"], ["check"], ["check"], ["check"], ["check"], ["check"]])
    ).toBe("Limped pot");
  });

  test("a straddle is a post: the first raise over it is still single-raised", () => {
    const straddled = (s: AdvancedHandState) => {
      s.straddles = [{ seat: 3, amount: "4" }]; // UTG straddles to 4
    };
    // Action opens on HJ. HJ raises to 12, all fold.
    expect(potType([["raise", 12], ["fold"], ["fold"], ["fold"], ["fold"], ["fold"]], straddled)).toBe(
      "Single-raised pot"
    );
    // Double straddle (UTG 4, HJ 8) and nobody raises: still limped.
    const doubled = (s: AdvancedHandState) => {
      s.straddles = [
        { seat: 3, amount: "4" },
        { seat: 4, amount: "8" },
      ];
    };
    expect(potType([["call"], ["fold"], ["fold"], ["fold"], ["fold"], ["check"]], doubled)).toBe("Limped pot");
  });

  test("3-bet and 4-bet+ counts", () => {
    // UTG opens, HJ 3-bets, rest fold, UTG folds.
    expect(potType([["raise", 6], ["raise", 18], ["fold"], ["fold"], ["fold"], ["fold"], ["fold"]])).toBe("3-bet pot");
    // UTG opens, HJ 3-bets, CO 4-bets, BTN 5-bets, everyone folds.
    expect(
      potType([["raise", 6], ["raise", 18], ["raise", 50], ["raise", 120], ["fold"], ["fold"], ["fold"], ["fold"], ["fold"]])
    ).toBe("4-bet+ pot");
  });

  test("postflop raises never count", () => {
    const raw = handText({
      sb: "1",
      bb: "2",
      button: 0,
      hero: 0,
      seats,
      board: ["2c", "3d", "4h"],
      // UTG opens, all fold to BB who calls; flop: BB bets, UTG raises, BB calls.
      actions: [["raise", 6], ["fold"], ["fold"], ["fold"], ["fold"], ["call"], ["bet", 6], ["raise", 20], ["call"]],
    });
    expect(preview(raw).potType).toBe("Single-raised pot");
  });
});

// ───────────────────────── the spoiler rule ─────────────────────────

test.describe("nothing hidden leaks", () => {
  // Every hidden fact of every fixture, in both spellings: the raw code
  // ("Qc") and the text form ("Q♣").
  const hidden: Record<keyof typeof ALL_HANDS, string[]> = {
    nlhToRiver: ["Qc", "Qd", "9h", "9s", "Th", "3s"],
    nlhEndsOnFlop: ["Qc", "Qd", "9h", "9s"],
    plo: ["Kc", "Kd", "9s", "8s", "5s", "9h"],
    preflopAllIn: ["Ac", "Ks", "2c", "8h", "9d", "Qs", "4c"],
    endedPreflop: ["Ah", "Kd"],
    noHero: ["Th", "Tc", "Ac", "Ad"],
  };

  for (const [name, raw] of Object.entries(ALL_HANDS) as [keyof typeof ALL_HANDS, string][]) {
    test(`${name}: no villain cards, turn, river, final pot, result or seat name`, () => {
      const p = preview(raw);
      const html = sharePageHtml("<html><head><title>x</title></head></html>", p, {
        pageUrl: "https://example.test/hand-history/shared/abcdefgh",
        imageUrl: "https://example.test/api/og/hand/abcdefgh",
      });
      // The text surfaces and the whole object the image function receives.
      const surfaces = { title: p.title, description: p.description, alt: p.imageAlt, image: JSON.stringify(p), html };
      const summary = buildHandSummary(parseReplay(raw)!);
      for (const [where, text] of Object.entries(surfaces)) {
        for (const code of hidden[name]) {
          expect(text, `${code} in ${where}`).not.toContain(`"${code}"`);
          expect(text, `${cardText(code)} in ${where}`).not.toContain(cardText(code));
        }
        expect(text, `seat name in ${where}`).not.toContain("Josh");
        expect(text.toLowerCase(), `result in ${where}`).not.toMatch(/\b(wins?|won|lost|showdown|river|turn)\b/);
        // The final pot, in either unit, appears nowhere (unless it is the
        // flop pot, i.e. nothing went in after the flop).
        if (summary.finalPot !== summary.potAtFlop) {
          const finalBb = String(Math.round((summary.finalPot / summary.bb) * 10) / 10);
          expect(text, `final pot in ${where}`).not.toContain(`${finalBb}bb`);
          expect(text, `final pot in ${where}`).not.toContain(`$${summary.finalPot}`);
        }
      }
      // No field names that could carry a result.
      expect(Object.keys(p).sort()).toEqual(
        ["atFlop", "board", "description", "effectiveBb", "game", "heroCards", "imageAlt", "positions", "potType", "stakes", "title"].sort()
      );
    });
  }

  test("hand text outside the payload (the visible hand history) is never read", () => {
    const raw = nlhToRiver.replace("Some hand text", "*** RIVER *** [3s] Hero wins $500 with two pair");
    expect(preview(raw)).toEqual(preview(nlhToRiver));
  });
});

// ───────────────────────── HTML ─────────────────────────

test.describe("share page HTML", () => {
  const urls = {
    pageUrl: "https://www.holdemtools.com/hand-history/shared/abcdefgh12",
    imageUrl: "https://www.holdemtools.com/api/og/hand/abcdefgh12?v=1",
  };

  test("a malicious seat name never appears, escaped or otherwise", () => {
    const evil = `"><script>alert(1)</script><meta property="og:title" content="pwned`;
    const raw = handText({
      sb: "1",
      bb: "2",
      button: 0,
      hero: 0,
      seats: [
        [evil, "200", ["Ah", "Kh"]],
        [evil, "200", [null, null]],
        [evil, "200", [null, null]],
      ],
      board: ["2c", "7d", "Js"],
      actions: [["raise", 6], ["fold"], ["call"], ["check"], ["check"]],
    });
    const p = preview(raw);
    const html = sharePageHtml("<html><head><title>x</title></head><body></body></html>", p, urls);
    for (const needle of ["<script>", "alert(1)", "pwned", "&lt;script&gt;"]) {
      expect(html).not.toContain(needle);
      expect(JSON.stringify(p)).not.toContain(needle);
    }
  });

  test("a free-text game label is reduced and every value is escaped", () => {
    const raw = handText({
      game: `<img src=x onerror=alert(1)>"&'`,
      sb: "1",
      bb: "2",
      button: 0,
      hero: 0,
      seats: [
        ["", "200", ["Ah", "Kh"]],
        ["", "200", [null, null]],
      ],
      board: [],
      actions: [["fold"]],
    });
    const p = preview(raw);
    expect(p.game).toBe("img srcx one");
    const html = sharePageHtml("<head><title>x</title></head>", p, urls);
    expect(html).not.toContain("<img");
    expect(escapeHtml(`<a href="x" title='y'>&`)).toBe("&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;");
    // Any value is escaped on the way into an attribute, even ones the mapping
    // cannot produce today.
    const tags = previewTags({ ...p, title: `a"b<c>` }, urls);
    expect(tags).toContain('content="a&quot;b&lt;c&gt;"');
  });

  test("the default block is replaced, not duplicated, and the title follows og:title", () => {
    const index = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../index.html"), "utf8");
    expect(index).toContain(BLOCK_START);
    expect(index).toContain(BLOCK_END);
    expect(index.match(/property="og:title"/g)).toHaveLength(1);

    const p = preview(plo);
    const html = sharePageHtml(index, p, urls);
    expect(html.match(/property="og:title"/g)).toHaveLength(1);
    expect(html.match(/property="og:image"/g)).toHaveLength(1);
    expect(html.match(/name="twitter:card"/g)).toHaveLength(1);
    expect(html).not.toContain("og-default.png");
    expect(html).toContain(`<title>${escapeHtml(p.title)} | HoldemTools</title>`);
    for (const tag of [
      'property="og:type" content="website"',
      'property="og:site_name" content="HoldemTools"',
      `property="og:url" content="${urls.pageUrl}"`,
      `property="og:image" content="${escapeHtml(urls.imageUrl)}"`,
      'property="og:image:width" content="1200"',
      'property="og:image:height" content="630"',
      'property="og:image:alt"',
      'name="twitter:card" content="summary_large_image"',
      'name="twitter:image"',
    ]) {
      expect(html).toContain(tag);
    }
    // The SPA is untouched outside <head>'s block and <title>.
    expect(html.slice(html.indexOf("<body"))).toBe(index.slice(index.indexOf("<body")));
  });

  test("a title containing $ survives the <title> replacement", () => {
    const html = injectPreview("<head><title>x</title></head>", "", "NLH $1/$3 $& $1");
    expect(html).toContain("<title>NLH $1/$3 $&amp; $1</title>");
  });

  test("the image URL version changes when the visible spot changes, not otherwise", () => {
    expect(previewVersion(preview(nlhToRiver))).toBe(previewVersion(preview(nlhEndsOnFlop)));
    expect(previewVersion(preview(nlhToRiver))).not.toBe(previewVersion(preview(plo)));
  });
});

// ───────────────────────── fallbacks ─────────────────────────

test.describe("bad input falls back", () => {
  test("no payload, a corrupt payload or an unreplayable state give no preview", () => {
    expect(previewFromRawText("Hand #1: no payload here")).toBeNull();
    expect(previewFromRawText("<!--HT_REPLAY:v1:not-base64!!-->")).toBeNull();
    expect(previewFromRawText(`<!--HT_REPLAY:v1:${btoa("{not json")}-->`)).toBeNull();
    const broken = btoa(JSON.stringify({ v: 1, state: { seats: null }, actions: [] }));
    expect(previewFromRawText(`<!--HT_REPLAY:v1:${broken}-->`)).toBeNull();
    expect(previewFromRawText(undefined)).toBeNull();
    expect(previewFromReplay(parseReplay(plo)!).title).toBeTruthy();
  });

  test("tokens are validated before anything is fetched", () => {
    expect(isValidToken("sharedtoken123456789ab")).toBe(true);
    for (const bad of ["", "short", "../../etc/passwd", "abc def ghi", "a".repeat(65), "tok<script>en12"]) {
      expect(isValidToken(bad)).toBe(false);
    }
  });

  test("number formats", () => {
    expect(fmtSpr(9.96)).toBe("10");
    expect(fmtSpr(2.44)).toBe("2.4");
    expect(fmtSpr(0)).toBe("0.0");
    expect(cardText("Td")).toBe("T♦︎");
    expect(cardText("zz")).toBe("?");
  });
});

// ───────────────────────── the function, end to end ─────────────────────────

test.describe("api/share-page", () => {
  const TOKEN = "sharedtoken123456789ab";
  const INDEX = `<!doctype html><html><head><meta charset="UTF-8" /><title>HoldemTools</title>
    ${BLOCK_START}
    <meta property="og:title" content="HoldemTools" />
    <meta property="og:image" content="https://www.holdemtools.com/og-default.png" />
    ${BLOCK_END}
  </head><body><div id="root"></div><script type="module" src="/assets/index-abc.js"></script></body></html>`;
  const realFetch = globalThis.fetch;
  let api: (url: string) => Promise<Response>;

  test.beforeEach(() => {
    process.env.VITE_API_BASE_URL = "https://api.example.test";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/app.html")) return new Response(INDEX, { status: 200 });
      if (url.startsWith("https://api.example.test/")) {
        // Honour the abort signal the way a real fetch would.
        return await Promise.race([
          api(url),
          new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener("abort", () => reject(new DOMException("timeout", "TimeoutError")))
          ),
        ]);
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
  });
  test.afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const call = async (token = TOKEN) => {
    const { default: fn } = await import("../api/share-page");
    return fn.fetch(
      new Request(`https://preview.example.test/api/share-page?token=${token}`, {
        headers: { host: "preview.example.test", "user-agent": "facebookexternalhit/1.1" },
      })
    );
  };
  // The bundled dist/app.html (the build's app shell) wins over the self-fetch
  // when a build exists, so compare against whichever one the function will
  // actually serve.
  const distIndex = resolve(dirname(fileURLToPath(import.meta.url)), "../dist/app.html");
  const servedIndex = () => (existsSync(distIndex) ? readFileSync(distIndex, "utf8") : INDEX);

  test("a shared hand gets its own tags, absolute URLs and the 10-minute cache", async () => {
    api = async () => Response.json({ rawText: plo, id: 7 });
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("public, s-maxage=600, stale-while-revalidate=86400");
    const html = await res.text();
    const p = preview(plo);
    expect(html).toContain(`property="og:title" content="${escapeHtml(p.title)}"`);
    expect(html).toContain(`property="og:url" content="https://preview.example.test/hand-history/shared/${TOKEN}"`);
    expect(html).toContain(
      `property="og:image" content="https://preview.example.test/api/og/hand/${TOKEN}?v=${previewVersion(p)}"`
    );
    expect(html.match(/property="og:title"/g)).toHaveLength(1);
    expect(html).toContain('<div id="root">');
    // The shell claims no page's URL as its own.
    expect(html).not.toContain('rel="canonical"');
  });

  test("an unknown or revoked token serves the app shell with the defaults", async () => {
    api = async () => new Response("", { status: 404 });
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(servedIndex());
    expect(res.headers.get("cache-control")).toBe("public, s-maxage=600, stale-while-revalidate=86400");
  });

  test("a failing API, a slow API and a bad payload all serve the defaults", async () => {
    api = async () => new Response("boom", { status: 500 });
    let res = await call();
    expect(await res.text()).toBe(servedIndex());
    expect(res.headers.get("cache-control")).toBe("public, s-maxage=60");

    api = () => new Promise(() => {}); // never answers; the 2s timeout fires
    const started = Date.now();
    res = await call();
    expect(Date.now() - started).toBeLessThan(4000);
    expect(await res.text()).toBe(servedIndex());
    expect(res.headers.get("cache-control")).toBe("public, s-maxage=60");

    api = async () => Response.json({ rawText: "no payload" });
    res = await call();
    expect(await res.text()).toBe(servedIndex());
  });

  test("a malformed token never reaches the API", async () => {
    let called = false;
    api = async () => {
      called = true;
      return Response.json({ rawText: plo });
    };
    const res = await call("..%2F..%2Fadmin");
    expect(await res.text()).toBe(servedIndex());
    expect(called).toBe(false);
  });
});

// ───────────────────────── Vercel can load it ─────────────────────────

// Vercel compiles each api/ file on its own and runs the output under plain
// Node ESM, which resolves neither the "@/" alias nor extensionless relative
// specifiers (verified with `vercel build`: the function crashes on import).
// Every module the functions reach must therefore import its neighbours with
// a relative ".js" specifier. This walks that graph from the entry points.
test("every module the api functions import is reachable under plain Node ESM", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const entries = ["api/share-page.ts", "api/og-hand.ts"].map((f) => resolve(root, f));
  const seen = new Set<string>();
  const problems: string[] = [];
  const queue = [...entries];
  // Value imports and re-exports; `import type` / `export type` are erased.
  const specRe = /^\s*(?:import|export)\s+(?!type\b)(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/gm;
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(specRe)) {
      const spec = m[1];
      const where = `${file.slice(root.length + 1)} imports "${spec}"`;
      if (spec.startsWith("@/")) {
        problems.push(`${where}: the alias does not resolve at runtime`);
      } else if (spec.startsWith(".")) {
        if (!spec.endsWith(".js")) {
          problems.push(`${where}: relative imports need a .js suffix`);
          continue;
        }
        const target = resolve(dirname(file), spec.replace(/\.js$/, ".ts"));
        if (!existsSync(target)) problems.push(`${where}: no such file ${target}`);
        else queue.push(target);
      }
      // Bare specifiers are packages (node:fs, @vercel/og) and resolve.
    }
  }
  expect(problems).toEqual([]);
  // Sanity: the walk really reached the replay engine and what it imports.
  // Compared as resolve()d paths, which is how `seen` stores them, so the
  // check holds with Windows separators too (CI runs on windows-latest).
  for (const f of ["src/pages/handhistory/create/engine.ts", "src/lib/pokerPot.ts"]) {
    expect(seen.has(resolve(root, f)), `walk reached ${f}`).toBe(true);
  }
});
