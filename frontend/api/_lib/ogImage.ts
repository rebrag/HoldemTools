// api/_lib/ogImage.ts
// The 1200x630 preview images, drawn with @vercel/og (satori + resvg).
//
// Three images share one look - dark slate with a faint emerald wash and the
// chip mark + wordmark in the top-left corner, as on index.html's preboot
// screen:
//   renderHandImage     one shared hand (hero's cards, the flop + two "?"
//                       slots, a stat row), drawn ONLY from a HandPreview,
//                       which carries nothing the spoiler rule hides
//   renderFallbackImage unknown/revoked token or any error: logo + "Hand replay"
//   renderDefaultImage  the site-wide card, written once to public/og-default.png
//                       (scripts in e2e/share-preview-image.spec.ts)
//
// The font and the logo are files bundled with the function (vercel.json
// includeFiles) and read once per instance, never fetched per request. Inter
// carries no suit glyphs, so suits are drawn as SVG paths.
import { readFile } from "node:fs/promises";
import type { ReactElement } from "react";
import { ImageResponse } from "@vercel/og";
import type { HandPreview } from "../../src/lib/handSharePreview.js";
import { fmtBbCount, fmtSpr } from "../../src/lib/handSharePreview.js";
import { OG_IMAGE_HEIGHT, OG_IMAGE_WIDTH } from "./shareHtml.js";

// ───────────────────────── assets ─────────────────────────

const FONT_FILES = [
  { weight: 500, url: new URL("../_assets/inter-500.woff", import.meta.url) },
  { weight: 700, url: new URL("../_assets/inter-700.woff", import.meta.url) },
  { weight: 800, url: new URL("../_assets/inter-800.woff", import.meta.url) },
] as const;
const LOGO_FILE = new URL("../../public/logo-icon.png", import.meta.url);

interface Assets {
  fonts: { name: string; data: ArrayBuffer; weight: 500 | 700 | 800; style: "normal" }[];
  logo: string; // data URL
}

let assetsPromise: Promise<Assets> | null = null;

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

function loadAssets(): Promise<Assets> {
  assetsPromise ??= (async () => {
    const [fonts, logo] = await Promise.all([
      Promise.all(
        FONT_FILES.map(async (f) => ({
          name: "Inter",
          data: toArrayBuffer(await readFile(f.url)),
          weight: f.weight,
          style: "normal" as const,
        }))
      ),
      readFile(LOGO_FILE),
    ]);
    return { fonts, logo: `data:image/png;base64,${logo.toString("base64")}` };
  })().catch((e) => {
    assetsPromise = null; // let the next request retry
    throw e;
  });
  return assetsPromise;
}

// ───────────────────────── element helper ─────────────────────────

type Style = Record<string, string | number>;
type Child = ReactElement | string | null | false | undefined;

// A JSX-free element factory: satori takes React-element-shaped objects, and
// keeping these files plain .ts avoids a JSX setup for the function bundler.
function h(type: string, props: Record<string, unknown> | null, ...children: Child[]): ReactElement {
  const kids = children.filter((c) => c !== null && c !== false && c !== undefined);
  return {
    type,
    key: null,
    props: { ...(props ?? {}), children: kids.length === 1 ? kids[0] : kids },
  } as unknown as ReactElement;
}

// satori requires an explicit display on any div with several children, so
// every div is a flex box unless it says otherwise.
const div = (style: Style, ...children: Child[]) =>
  h("div", { style: { display: "flex", ...style } }, ...children);

// ───────────────────────── palette ─────────────────────────

const C = {
  bg: "#020617",
  text: "#f8fafc",
  muted: "#94a3b8",
  faint: "#64748b",
  emerald: "#34d399",
  emeraldDeep: "#10b981",
  pillBg: "rgba(148, 163, 184, 0.10)",
  pillBorder: "rgba(148, 163, 184, 0.22)",
};

// Suit colours from the PlayingCard component (Tailwind red/blue/green-600,
// gray-900): the app's four-colour deck.
const SUIT_COLOR: Record<string, string> = {
  h: "#dc2626",
  d: "#2563eb",
  c: "#16a34a",
  s: "#111827",
};

const background: Style = {
  width: "100%",
  height: "100%",
  display: "flex",
  flexDirection: "column",
  backgroundColor: C.bg,
  backgroundImage:
    "radial-gradient(ellipse 90% 70% at 50% -15%, rgba(16, 185, 129, 0.22), rgba(16, 185, 129, 0) 70%)",
  fontFamily: "Inter",
  color: C.text,
};

// ───────────────────────── pieces ─────────────────────────

// The chip mark, cropped out of logo-icon.png. The icon's own tile leaves the
// mark at about 40% of its width, which reads as a dark smudge at preview
// size; zooming the image inside a tile of the same navy keeps the brand art
// untouched while giving the mark most of the tile. Mark bounds in the
// 128px source: x 41-86, y 37-90, centred on (63.5, 63.5).
function logoMark(logo: string, size: number): ReactElement {
  const k = (0.78 * size) / 54; // mark height -> 78% of the tile
  const img = Math.round(128 * k);
  const offset = Math.round(size / 2 - 63.5 * k);
  // A background image rather than an <img> in an overflow:hidden box:
  // satori clips backgrounds to the border radius, but clips overflow only
  // to the square, which left the icon's corners poking out of the tile.
  return div({
    width: size,
    height: size,
    borderRadius: Math.round(size * 0.24),
    backgroundColor: "#0f1729",
    backgroundImage: `url(${logo})`,
    backgroundSize: `${img}px ${img}px`,
    backgroundPosition: `${offset}px ${offset}px`,
    backgroundRepeat: "no-repeat",
    border: "2px solid rgba(52, 211, 153, 0.35)",
  });
}

function brand(logo: string, size = 60): ReactElement {
  return div(
    { alignItems: "center", gap: Math.round(size * 0.26) },
    logoMark(logo, size),
    div(
      { fontSize: Math.round(size * 0.56), fontWeight: 700, letterSpacing: "-0.02em", color: C.text },
      "HoldemTools"
    )
  );
}

// 24x24 suit glyphs.
function suitSvg(suit: string, size: number): ReactElement {
  const fill = SUIT_COLOR[suit] ?? SUIT_COLOR.s;
  const svg = (...children: ReactElement[]) =>
    h("svg", { width: size, height: size, viewBox: "0 0 24 24", xmlns: "http://www.w3.org/2000/svg" }, ...children);
  switch (suit) {
    case "h":
      return svg(
        h("path", {
          fill,
          d: "M12 21.6l-1.5-1.36C5.2 15.4 2 12.5 2 8.6 2 5.5 4.4 3 7.5 3c1.8 0 3.4.84 4.5 2.17C13.1 3.84 14.7 3 16.5 3 19.6 3 22 5.5 22 8.6c0 3.9-3.2 6.8-8.5 11.65L12 21.6z",
        })
      );
    case "d":
      return svg(h("path", { fill, d: "M12 1.5L20.5 12 12 22.5 3.5 12z" }));
    case "c":
      return svg(
        h("circle", { fill, cx: 12, cy: 6.6, r: 4.6 }),
        h("circle", { fill, cx: 6.4, cy: 13.4, r: 4.6 }),
        h("circle", { fill, cx: 17.6, cy: 13.4, r: 4.6 }),
        h("path", { fill, d: "M10.2 11h3.6l1.6 11H8.6z" })
      );
    default:
      return svg(
        h("path", {
          fill,
          d: "M12 1.8C9.2 5.6 3 9.4 3 14.1c0 2.6 2 4.6 4.5 4.6 1.4 0 2.6-.6 3.4-1.6-.3 1.9-1.1 3.4-2.6 4.9h7.4c-1.5-1.5-2.3-3-2.6-4.9.8 1 2 1.6 3.4 1.6 2.5 0 4.5-2 4.5-4.6C21 9.4 14.8 5.6 12 1.8z",
        })
      );
  }
}

const cardHeight = (w: number) => Math.round(w * (4 / 3));

// A face-up card in the PlayingCard style: one rank over one suit.
function faceCard(code: string, w: number): ReactElement {
  const rank = code[0].toUpperCase() === "T" ? "10" : code[0].toUpperCase();
  const suit = code[1].toLowerCase();
  return div(
    {
      width: w,
      height: cardHeight(w),
      borderRadius: Math.round(w * 0.12),
      backgroundColor: "#ffffff",
      border: "2px solid #d1d5db",
      boxShadow: "0 10px 30px rgba(0, 0, 0, 0.45)",
      display: "flex",
      flexDirection: "column",
      alignItems: "center",
      justifyContent: "center",
      gap: Math.round(w * 0.02),
    },
    div(
      {
        fontSize: Math.round(w * (rank.length > 1 ? 0.5 : 0.6)),
        fontWeight: 800,
        lineHeight: 1,
        letterSpacing: rank.length > 1 ? "-0.06em" : "0",
        color: SUIT_COLOR[suit] ?? SUIT_COLOR.s,
      },
      rank
    ),
    suitSvg(suit, Math.round(w * 0.46))
  );
}

// An unknown card: a card-shaped outline with a "?" in it. Used for the
// turn/river slots (always both, so they never tell how far the hand went)
// and for any unrecorded card.
function unknownCard(w: number): ReactElement {
  return div(
    {
      width: w,
      height: cardHeight(w),
      borderRadius: Math.round(w * 0.12),
      border: "3px dashed rgba(148, 163, 184, 0.55)",
      backgroundColor: "rgba(148, 163, 184, 0.06)",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      fontSize: Math.round(w * 0.5),
      fontWeight: 700,
      color: "rgba(148, 163, 184, 0.75)",
    },
    "?"
  );
}

const isCard = (c: string | null): c is string => !!c && /^[2-9TJQKA][shdc]$/i.test(c);
const cardOrUnknown = (c: string | null, w: number) => (isCard(c) ? faceCard(c, w) : unknownCard(w));

function label(text: string): ReactElement {
  return div(
    {
      fontSize: 20,
      fontWeight: 700,
      letterSpacing: "0.14em",
      textTransform: "uppercase",
      color: C.muted,
    },
    text
  );
}

// "Hero · BTN vs BB": the word as a label, the spot in plain case (an
// uppercase "VS" shouts).
function heroLabel(positions: string | null): ReactElement {
  return div(
    { alignItems: "baseline", gap: 12 },
    label("Hero"),
    positions ? div({ fontSize: 26, fontWeight: 700, color: "#e2e8f0" }, positions) : null
  );
}

function pill(text: string, accent = false): ReactElement {
  return div(
    {
      display: "flex",
      alignItems: "center",
      height: 50,
      padding: "0 18px",
      borderRadius: 25,
      backgroundColor: accent ? "rgba(16, 185, 129, 0.16)" : C.pillBg,
      border: `2px solid ${accent ? "rgba(52, 211, 153, 0.5)" : C.pillBorder}`,
      color: accent ? C.emerald : "#e2e8f0",
      fontSize: 23,
      fontWeight: 700,
      whiteSpace: "nowrap",
    },
    text
  );
}

// Hero cards shrink with the hand size so six PLO cards still fit the row.
function heroCardWidth(n: number): number {
  if (n <= 2) return 150;
  if (n === 3) return 140;
  if (n === 4) return 128;
  if (n === 5) return 114;
  return 104;
}

// ───────────────────────── images ─────────────────────────

function header(logo: string, right: string | null): ReactElement {
  return div(
    { display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%" },
    brand(logo),
    right
      ? div(
          {
            fontSize: 22,
            fontWeight: 700,
            letterSpacing: "0.16em",
            textTransform: "uppercase",
            color: C.emerald,
          },
          right
        )
      : null
  );
}

function handElement(p: HandPreview, logo: string): ReactElement {
  // Hero block: their cards, or (no hero) the spot in words in their place.
  const heroCards = p.heroCards;
  const heroW = heroCardWidth(heroCards?.length ?? 2);
  const heroBlock =
    heroCards && heroCards.length
      ? div(
          { display: "flex", flexDirection: "column", alignItems: "center", gap: 16 },
          heroLabel(p.positions),
          div({ display: "flex", gap: 14 }, ...heroCards.slice(0, 6).map((c) => cardOrUnknown(c, heroW)))
        )
      : div(
          { display: "flex", flexDirection: "column", alignItems: "center", gap: 14 },
          label("The spot"),
          div(
            { fontSize: 64, fontWeight: 800, letterSpacing: "-0.02em", color: C.text },
            [p.game, p.stakes].filter(Boolean).join(" ") || "Poker hand"
          ),
          p.positions ? div({ fontSize: 36, fontWeight: 700, color: C.muted }, p.positions) : null
        );

  // Board block: the flop plus two "?" slots, or a preflop state in words.
  const boardW = 76;
  let boardBlock: ReactElement;
  if (p.board.kind === "flop") {
    boardBlock = div(
      { display: "flex", alignItems: "center", gap: 18 },
      label("Flop"),
      div(
        { display: "flex", gap: 10 },
        ...p.board.flop.map((c) => cardOrUnknown(c, boardW)),
        div({ width: 8 }),
        unknownCard(boardW),
        unknownCard(boardW)
      )
    );
  } else {
    const text = p.board.kind === "allInPreflop" ? "All-in preflop" : "Preflop";
    boardBlock = div(
      {
        display: "flex",
        alignItems: "center",
        height: cardHeight(boardW),
        padding: "0 34px",
        borderRadius: 18,
        border: `2px solid ${p.board.kind === "allInPreflop" ? "rgba(52, 211, 153, 0.5)" : C.pillBorder}`,
        backgroundColor: p.board.kind === "allInPreflop" ? "rgba(16, 185, 129, 0.12)" : C.pillBg,
        fontSize: 40,
        fontWeight: 800,
        color: p.board.kind === "allInPreflop" ? C.emerald : "#e2e8f0",
      },
      text
    );
  }

  // Stat row. The game/positions go here too when the hero block already
  // spelled them out in words (no hero), so they are not repeated.
  const stats: ReactElement[] = [];
  const gameStakes = [p.game, p.stakes].filter(Boolean).join(" ");
  if (heroCards && gameStakes) stats.push(pill(gameStakes));
  if (p.effectiveBb != null) stats.push(pill(`${p.effectiveBb}bb eff`));
  stats.push(pill(p.potType, true));
  if (p.atFlop) {
    const way = p.atFlop.players === 2 ? "Heads-up" : `${p.atFlop.players}-way`;
    stats.push(pill(`${way} · ${fmtBbCount(p.atFlop.potBb)}bb pot`));
    if (p.atFlop.spr != null) stats.push(pill(`SPR ${fmtSpr(p.atFlop.spr)}`));
  }

  return div(
    { ...background, padding: "40px 56px 44px" },
    header(logo, "Hand replay"),
    div(
      {
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        flexGrow: 1,
        gap: 28,
      },
      heroBlock,
      boardBlock
    ),
    div({ justifyContent: "center", flexWrap: "wrap", gap: 10 }, ...stats)
  );
}

function fallbackElement(logo: string): ReactElement {
  return div(
    { ...background, alignItems: "center", justifyContent: "center", gap: 30 },
    logoMark(logo, 104),
    div({ fontSize: 76, fontWeight: 800, letterSpacing: "-0.03em" }, "HoldemTools"),
    div(
      { fontSize: 30, fontWeight: 700, letterSpacing: "0.18em", textTransform: "uppercase", color: C.emerald },
      "Hand replay"
    )
  );
}

function defaultElement(logo: string): ReactElement {
  const fan = ["As", "Kh", "Qd", "Jc"];
  return div(
    { ...background, padding: "56px 72px", justifyContent: "space-between" },
    brand(logo, 68),
    div(
      { display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%" },
      div(
        { flexDirection: "column", gap: 20, width: 580 },
        div(
          { fontSize: 62, fontWeight: 800, lineHeight: 1.08, letterSpacing: "-0.03em" },
          "Free Texas Hold'em poker tools"
        ),
        div(
          { fontSize: 30, fontWeight: 500, lineHeight: 1.35, color: C.muted },
          "GTO solver solutions, hand history replays, an equity calculator and a bankroll tracker."
        )
      ),
      div({ gap: 12 }, ...fan.map((c) => faceCard(c, 94)))
    ),
    div(
      { fontSize: 26, fontWeight: 700, letterSpacing: "0.04em", color: C.emerald },
      "holdemtools.com"
    )
  );
}

// ───────────────────────── responses ─────────────────────────

async function respond(build: (logo: string) => ReactElement, cacheControl: string): Promise<Response> {
  const { fonts, logo } = await loadAssets();
  const img = new ImageResponse(build(logo), {
    width: OG_IMAGE_WIDTH,
    height: OG_IMAGE_HEIGHT,
    fonts,
    headers: { "cache-control": cacheControl, "content-type": "image/png" },
  });
  // Render now, so a satori/resvg failure surfaces here (where the caller can
  // fall back) rather than midway through streaming the body.
  const png = await img.arrayBuffer();
  return new Response(png, {
    status: 200,
    headers: { "content-type": "image/png", "cache-control": cacheControl },
  });
}

export function renderHandImage(preview: HandPreview, cacheControl: string): Promise<Response> {
  return respond((logo) => handElement(preview, logo), cacheControl);
}

export function renderFallbackImage(cacheControl: string): Promise<Response> {
  return respond(fallbackElement, cacheControl);
}

export function renderDefaultImage(): Promise<Response> {
  return respond(defaultElement, "public, max-age=3600");
}
