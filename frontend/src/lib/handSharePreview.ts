// src/lib/handSharePreview.ts
// What a shared hand-replay link shows when it unfurls in a chat app: the
// og:/twitter: title and description, and every field the preview image draws.
// One pure module feeds both Vercel functions (frontend/api/share-page.ts and
// frontend/api/og-hand.ts) so the text and the image cannot disagree about
// what is hidden.
//
// THE SPOILER RULE. A preview is a teaser, not a result: it shows what a reader
// needs to start thinking about the hand and nothing that says how it ended.
//   Shown:  hero's hole cards, game + stakes, positions, effective stack, pot
//           type, the flop, players and pot at the flop, SPR.
//   Hidden: turn and river cards, any villain's hole cards, the final pot, the
//           winner or amount won, any postflop action, custom seat names, and
//           how far the hand went (a hand that reached the flop always draws
//           two "?" slots, whether it ended on the flop, turn or river).
// Seat names are the author's private labels and the unfurl text lands in chat
// logs and lock-screen notifications, so only position labels are used.
//
// HandPreview deliberately has no field that could carry a hidden fact: the
// image function receives this object and nothing else.
//
// Imports are relative with a `.js` suffix (never `@/` or extensionless): the
// Vercel functions load this file, and everything it imports, under plain Node
// ESM, which resolves neither. e2e/share-preview.spec.ts walks the import graph
// to keep it that way.
import { buildHandSummary, parseReplay, type ReplayData } from "../pages/handhistory/create/replay.js";
import { applyAction, buildEngine, fmtChips } from "../pages/handhistory/create/engine.js";

export type PreviewBoard =
  /** The hand reached the flop. `flop` holds the three flop cards (null when
   *  unrecorded); the image always adds two "?" slots after it. */
  | { kind: "flop"; flop: (string | null)[] }
  /** Every chip went in before the flop: no board and no "?" slots. */
  | { kind: "allInPreflop" }
  /** Ended preflop without an all-in: no board. */
  | { kind: "preflop" };

export interface HandPreview {
  /** Hero's hole cards (null entries are unrecorded), or null with no hero. */
  heroCards: (string | null)[] | null;
  /** "NLH", "PLO", "PLO5", ... or null when the game is unknown/"Other". */
  game: string | null;
  /** "$1/$2" (small/big blind), or null when unparseable. */
  stakes: string | null;
  /** "BTN vs BB", "BTN vs 2", or without a hero "CO vs BB". Positions only. */
  positions: string | null;
  /** Effective starting stack in big blinds, rounded. */
  effectiveBb: number | null;
  /** "Limped pot" | "Single-raised pot" | "3-bet pot" | "4-bet+ pot". */
  potType: string;
  board: PreviewBoard;
  /** Players and pot when the flop was dealt (null unless board.kind === "flop"). */
  atFlop: { players: number; potBb: number; spr: number | null } | null;
  title: string;
  description: string;
  imageAlt: string;
}

const SITE = "HoldemTools";

// ───────────────────────── formatting ─────────────────────────

// Suit symbols with U+FE0E (text presentation), so chat apps that know the
// suits as emoji still draw a plain glyph next to the rank rather than a
// coloured picture of a different size.
const SUIT_TEXT: Record<string, string> = {
  s: "♠︎",
  h: "♥︎",
  d: "♦︎",
  c: "♣︎",
};

/** "Ah" -> "A♥" for text; anything malformed renders as "?". */
export function cardText(code: string | null): string {
  if (!code || !/^[2-9TJQKA][shdc]$/i.test(code)) return "?";
  return code[0].toUpperCase() + SUIT_TEXT[code[1].toLowerCase()];
}

/** A big-blind count for display: whole numbers from 10bb up, one decimal below. */
export function fmtBbCount(bb: number): string {
  if (!Number.isFinite(bb)) return "0";
  if (Math.abs(bb) >= 10) return String(Math.round(bb));
  return String(Math.round(bb * 10) / 10);
}

export function fmtSpr(spr: number): string {
  const tenths = Math.round(spr * 10) / 10;
  return tenths >= 10 ? String(Math.round(spr)) : tenths.toFixed(1);
}

const GAME_LABELS: Record<string, string> = {
  Holdem: "NLH",
  PLO: "PLO",
  PLO5: "PLO5",
  PLO6: "PLO6",
};

// Anything other than the known games is a free-text label carried through
// from imported hand text, so it is reduced to a short alphanumeric word
// before it can reach a title (the HTML layer escapes it again regardless).
function gameLabel(game: unknown): string | null {
  if (typeof game !== "string") return null;
  if (GAME_LABELS[game]) return GAME_LABELS[game];
  const clean = game.replace(/[^A-Za-z0-9 ]/g, "").trim().slice(0, 12);
  if (!clean || clean.toLowerCase() === "other") return null;
  return clean;
}

function stakesLabel(sb: number, bb: number): string | null {
  if (!(bb > 0) || !(sb > 0)) return null;
  return `$${fmtChips(sb)}/$${fmtChips(bb)}`;
}

// Position labels for display (the engine's "UTG1" is "UTG+1" everywhere else).
function posLabel(pos: string): string {
  return pos === "UTG1" ? "UTG+1" : pos;
}

// Postflop acting order, used to list positions when there is no hero.
const ACT_ORDER = ["SB", "BB", "UTG", "UTG1", "MP", "LJ", "HJ", "CO", "BTN"];
const actRank = (pos: string) => {
  const i = ACT_ORDER.indexOf(pos);
  return i < 0 ? ACT_ORDER.length : i;
};

export function potTypeLabel(preflopRaises: number): string {
  if (preflopRaises <= 0) return "Limped pot";
  if (preflopRaises === 1) return "Single-raised pot";
  if (preflopRaises === 2) return "3-bet pot";
  return "4-bet+ pot";
}

// ───────────────────────── mapping ─────────────────────────

/**
 * ReplayData -> preview. Throws only on payloads the engine itself cannot
 * replay; callers treat any throw as "use the generic preview".
 */
export function previewFromReplay(data: ReplayData): HandPreview {
  const summary = buildHandSummary(data);

  // One fold of the recorded actions for what the summary does not carry:
  // preflop raises, who put money in voluntarily preflop, who was still in
  // when the flop came, and whether betting closed preflop with chips all in.
  // Blinds, antes and straddles are posted inside buildEngine, never as
  // actions, so they are never counted as raises here.
  let e = buildEngine(data.state);
  const players = e.players; // seat order; startingStack and pos never change
  const heroIdx = e.heroIndex;
  let preflopRaises = 0;
  const voluntary = new Set<number>();
  let liveAtFlop: number[] | null = null;
  for (const a of data.actions) {
    if (e.done || e.toAct == null) break;
    if (e.street === 0) {
      if (a.kind === "bet" || a.kind === "raise") preflopRaises++;
      if (a.kind === "call" || a.kind === "bet" || a.kind === "raise") voluntary.add(e.toAct);
    }
    e = applyAction(e, a.kind, a.to);
    if (liveAtFlop == null && e.reached >= 1) {
      liveAtFlop = e.players.flatMap((p, i) => (p.folded ? [] : [i]));
    }
  }
  const allInStreet = e.allInStreet;

  // Board state. "All-in preflop" means nobody had chips left to bet with
  // when the flop came (betting closed preflop, or the effective stack at
  // the flop is zero).
  let board: PreviewBoard;
  if (!summary.sawFlop) board = { kind: "preflop" };
  else if (allInStreet === 0 || summary.flopSpr === 0) board = { kind: "allInPreflop" };
  else {
    const flop = data.state.board.slice(0, 3).map((c) => (typeof c === "string" && c ? c : null));
    while (flop.length < 3) flop.push(null);
    board = { kind: "flop", flop };
  }

  const bb = e.bb;
  const atFlop =
    board.kind === "flop" && summary.playersAtFlop != null && summary.potAtFlop != null
      ? {
          players: summary.playersAtFlop,
          potBb: summary.potAtFlop / bb,
          spr: summary.flopSpr,
        }
      : null;

  // Effective stack from STARTING stacks: hero against the deepest opponent
  // dealt in, or without a hero the second-deepest stack dealt in.
  let effectiveBb: number | null = null;
  if (players.length >= 2) {
    const stacks = players.map((p) => p.startingStack);
    let eff: number;
    if (heroIdx != null) {
      const others = stacks.filter((_, i) => i !== heroIdx);
      eff = Math.min(stacks[heroIdx], Math.max(...others));
    } else {
      eff = [...stacks].sort((x, y) => y - x)[1];
    }
    effectiveBb = Math.round(eff / bb);
  }

  // Who the hand was "against": the players still in when the flop came, or
  // for a hand that ended preflop, those who put chips in voluntarily. Never
  // derived from who was left at the end, which would name the winner.
  const involved = (liveAtFlop ?? [...voluntary]).filter((i, k, arr) => arr.indexOf(i) === k);
  let positions: string | null;
  if (heroIdx != null) {
    const heroPos = posLabel(players[heroIdx].pos);
    const opp = involved.filter((i) => i !== heroIdx);
    if (opp.length === 0) positions = heroPos || null;
    else if (opp.length === 1) positions = `${heroPos} vs ${posLabel(players[opp[0]].pos)}`;
    else positions = `${heroPos} vs ${opp.length}`;
  } else {
    const pos = involved.map((i) => players[i].pos).sort((x, y) => actRank(x) - actRank(y));
    if (pos.length === 0) positions = null;
    else if (pos.length <= 3) positions = pos.map(posLabel).join(" vs ");
    else positions = `${pos.length} players`;
  }

  // Hero's cards, unless the author hid them from replay viewers until
  // showdown (Seat.hideUntilShowdown): then the preview keeps the secret too
  // and draws unknown cards in their place.
  let heroCards: (string | null)[] | null = null;
  if (heroIdx != null) {
    const hero = players[heroIdx];
    const hidden = data.state.seats[hero.seat]?.hideUntilShowdown === true;
    heroCards = hero.hole.map((c) => (hidden ? null : c || null));
  }
  const game = gameLabel(data.state.game);
  const stakes = stakesLabel(e.sb, bb);
  const potType = potTypeLabel(preflopRaises);
  const gameStakes = [game, stakes].filter(Boolean).join(" ") || null;

  // ── text ──
  const knownHero = (heroCards ?? []).filter((c): c is string => !!c);
  const heroText = knownHero.length ? knownHero.map(cardText).join("") : null;
  const title =
    heroCards != null
      ? [heroText, positions, gameStakes].filter(Boolean).join(" · ")
      : [gameStakes, positions].filter(Boolean).join(" · ");

  const parts: string[] = [potType];
  if (effectiveBb != null) parts.push(`${effectiveBb}bb deep`);
  if (board.kind === "flop") {
    const known = board.flop.every((c) => !!c);
    parts.push(known ? `Flop ${board.flop.map(cardText).join(" ")}` : "Saw the flop");
    if (atFlop) {
      const way = atFlop.players === 2 ? "Heads-up" : `${atFlop.players}-way`;
      parts.push(`${way}, ${fmtBbCount(atFlop.potBb)}bb pot`);
    }
  } else if (board.kind === "allInPreflop") {
    parts.push("All-in preflop");
  } else {
    parts.push("Preflop");
  }
  const description = parts.join(" · ");

  const imageAlt = `Poker hand replay: ${title || "a hand"}. ${parts.join(", ")}.`;

  return {
    heroCards,
    game,
    stakes,
    positions,
    effectiveBb,
    potType,
    board,
    atFlop,
    title: title || "Poker hand replay",
    description,
    imageAlt,
  };
}

/** Saved/shared rawText -> preview, or null when it has no usable payload. */
export function previewFromRawText(rawText: unknown): HandPreview | null {
  if (typeof rawText !== "string") return null;
  const data = parseReplay(rawText);
  if (!data) return null;
  try {
    return previewFromReplay(data);
  } catch {
    return null;
  }
}

/** The page <title> for a hand preview. */
export function documentTitle(preview: HandPreview): string {
  return `${preview.title} | ${SITE}`;
}
