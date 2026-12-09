// src/lib/plo/handSearch.ts
//
// The hand search of /solutions/plo: the language GTO Wizard's "Search" box
// takes above its hands (their "Operators & Macros"), compiled to a test of one
// four-card hand. `AKT` is a hand holding an ace, a king and a ten; `AA:$ds`
// is double-suited aces; `>SET` is a set or better; `SETT:=NOESD` is top set
// whose best draw is the nut open-ender.
//
// Theirs is evaluated by their server on every keystroke (`filter_query` on
// POST /v4/solutions/plo/). Ours runs here, over the whole range of the seat
// to act (lib/plo/range.ts), because a published solve of ours has no artifact
// left to ask - so the grammar has to live in the page. What follows is their
// grammar as their answers showed it (docs/reference/gtowizard-api/search.md
// has the probes and the counts; e2e/plo-hand-search.spec.ts holds this file
// to them over all 270,725 hands).
//
//   expression  :=  term ("," term)*                     union
//   term        :=  factor ((":" | "!" | "") factor)*    intersection; "!" is "and not"
//   factor      :=  "!" factor | "(" expression ")" | word
//   word        :=  cards | "$" preflop macro | [">" | "<" | "="] postflop macro
//
// `cards` is up to four card patterns, each a rank and/or a suit; a hand
// matches when different cards of it fit the patterns, and its other cards are
// free. Ranks are `AKQJT98765432`, `*` for any, and the letters R, O, N (P is
// R) which stand for ranks: the same letter is the same rank and different
// letters are different ranks, so `RROO` is two pair and `RRON` exactly one.
// Suits are `s h d c` and the letters w, x, y, z, which work the same way:
// `xxyy` is double suited, `AxKx` an ace and a king of one suit. `[K,Q]` is
// any of the choices.
//
// What a hand IS on the board (a set, a wrap, a flush draw) is not worked out
// here: the range document carries each hand's class as one number and the
// table that reads it (`ClassLayout`), so the poker has one definition, the
// engine's (engine/src/eval/plo_categories.hpp).
//
// Pure: no React, no API client, so a spec loads it directly.

/** A query that cannot be read. `message` is written for the person typing. */
export class HandSearchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HandSearchError";
  }
}

/** One postflop word of the range document's table (`classes.macros`). */
export interface ClassWord {
  on: "made" | "draw";
  /** The leaves the word covers, best first: a run of the order. */
  leaves: number[];
  /** Of those, the ones `=` means. */
  own: number[];
  /** A draw word's bit of the hand's flags: whether the hand HOLDS it. */
  flag?: number;
}

/** How a hand's packed class is laid out, and the words that read it. */
export interface ClassLayout {
  made_bits: number;
  draw_shift: number;
  draw_bits: number;
  flag_shift: number;
  no_draw: number;
  macros: Record<string, ClassWord>;
}

/**
 * A compiled search. `ranks` and `suits` hold four entries a hand, the hand
 * under test starting at `at`; a rank is 0 for a deuce to 12 for an ace, a
 * suit 0 to 3. `cls` is the hand's packed class, 0 where there is none.
 */
export type HandPredicate = (ranks: ArrayLike<number>, suits: ArrayLike<number>, at: number, cls: number) => boolean;

export const RANK_CHARS = "23456789TJQKA";
export const SUIT_CHARS = "cdhs";

const RANK_VARS = "RON";
const SUIT_VARS = "wxyz";
const BROADWAY = 8; // the ten

/** Every postflop word there is, known here so a word a solve lacks is told
 *  from a typing mistake. The engine's table says which a solve has. */
const POSTFLOP_WORDS = new Set([
  "RF", "SF", "QS", "FH", "FL", "FLN", "FLN2", "FLNN", "STR", "STRN", "STR2", "STRNN",
  "SET", "SETT", "SETM", "SETB", "TRIPS", "2P", "2PTT", "2PTB", "2PB", "PAIR", "OP", "TP",
  "MP", "BP", "UP", "AIR", "SFD", "FD", "NFD1", "NFD2", "FDNN", "DFD", "SD", "WRAP", "NWRAP",
  "OESD", "NOESD", "GS", "NGS", "BDFD", "BDNFD", "BDFD2", "BDFD1", "FDB",
]);
/** Words of theirs this page does not evaluate: named, rather than read as cards. */
const UNSUPPORTED_WORDS = new Set(["SDB", "SB", "FDBN", "FDBN2", "FDBNN", "STRFL", "QUADS", "ND"]);

/* ─────────────────────────────── card patterns ─────────────────────────── */

const ANY = 0;
const FIXED = 1;
const VARIABLE = 2;

/** One way a card can fit a pattern: its rank and its suit, each anything, a
 *  given value, or a letter standing for one. */
interface Alt {
  rk: number;
  rv: number;
  sk: number;
  sv: number;
}
type Term = Alt[];

const rankOf = (ch: string): number => RANK_CHARS.indexOf(ch.toUpperCase());

function rankAlt(ch: string): Alt | null {
  if (ch === "*") return { rk: ANY, rv: 0, sk: ANY, sv: 0 };
  if (ch === "P") return { rk: VARIABLE, rv: 0, sk: ANY, sv: 0 };
  const variable = RANK_VARS.indexOf(ch);
  if (variable >= 0) return { rk: VARIABLE, rv: variable, sk: ANY, sv: 0 };
  // Lowercase ranks read as ranks (`akt`); lowercase s, h, d, c are suits.
  const rank = /[AKQJTakqjt2-9]/.test(ch) ? rankOf(ch) : -1;
  return rank >= 0 ? { rk: FIXED, rv: rank, sk: ANY, sv: 0 } : null;
}

function suitOf(ch: string): { sk: number; sv: number } | null {
  const suit = SUIT_CHARS.indexOf(ch);
  if (suit >= 0) return { sk: FIXED, sv: suit };
  const variable = SUIT_VARS.indexOf(ch);
  return variable >= 0 ? { sk: VARIABLE, sv: variable } : null;
}

/** `word` as card patterns. `base` is where it starts in the query, for the
 *  position an error names (counted from 1, as theirs is). */
function parseCards(word: string, base: number): Term[] {
  const terms: Term[] = [];
  // The pattern a suit written next would belong to: `Ax` is one card, and so
  // is `[A,K]s`; in `AAxy` the y has no rank left to join and is its own card.
  let open: Term | null = null;
  for (let j = 0; j < word.length; j++) {
    const ch = word[j];
    const rank = rankAlt(ch);
    if (rank) {
      open = [rank];
      terms.push(open);
      continue;
    }
    const suit = suitOf(ch);
    if (suit) {
      if (open) {
        for (const alt of open) Object.assign(alt, suit);
        open = null;
      } else {
        terms.push([{ rk: ANY, rv: 0, ...suit }]);
      }
      continue;
    }
    if (ch === "[") {
      const close = word.indexOf("]", j);
      if (close < 0) throw new HandSearchError("A [ needs its ]: write the choices as [K,Q].");
      const items = word.slice(j + 1, close).split(",").map((item) => item.trim());
      const alts: Alt[] = [];
      let suitsOnly = true;
      let anySuit = false;
      for (const item of items) {
        const itemRank = item.length > 0 ? rankAlt(item[0]) : null;
        const rest = itemRank ? item.slice(1) : item;
        const itemSuit = rest.length === 1 ? suitOf(rest) : null;
        if ((!itemRank && !itemSuit) || (rest.length > 0 && !itemSuit)) {
          throw new HandSearchError(
            `Cannot read "${item}" in [${word.slice(j + 1, close)}]: separate the choices with commas, as in A[K,Q] or [As,Ks].`
          );
        }
        if (itemRank) suitsOnly = false;
        if (itemSuit) anySuit = true;
        alts.push({ ...(itemRank ?? { rk: ANY, rv: 0 }), ...(itemSuit ?? { sk: ANY, sv: 0 }) } as Alt);
      }
      if (suitsOnly && open) {
        // `A[s,h]`: the choices are the suits of the card just written.
        const crossed: Alt[] = [];
        for (const card of open) for (const alt of alts) crossed.push({ ...card, sk: alt.sk, sv: alt.sv });
        open.splice(0, open.length, ...crossed);
        open = null;
      } else {
        terms.push(alts);
        open = anySuit ? null : alts;
      }
      j = close;
      continue;
    }
    if (ch === "]") throw new HandSearchError("Unexpected symbol: ]");
    throw new HandSearchError(`Invalid character: ${ch} at position ${base + j + 1}`);
  }
  if (terms.length > 4) throw new HandSearchError(`Can't have ${terms.length} cards in hand in PLO4`);
  return terms;
}

/** Whether different cards of a hand fit every pattern, the letters agreeing. */
function cardsPredicate(terms: Term[]): HandPredicate {
  const n = terms.length;
  const rankVars = new Int8Array(RANK_VARS.length);
  const suitVars = new Int8Array(SUIT_VARS.length);
  let R: ArrayLike<number> = [];
  let S: ArrayLike<number> = [];
  let at = 0;

  const taken = (vars: Int8Array, value: number, except: number): boolean => {
    for (let v = 0; v < vars.length; v++) if (v !== except && vars[v] === value) return true;
    return false;
  };
  const place = (t: number, used: number): boolean => {
    if (t === n) return true;
    const term = terms[t];
    for (let c = 0; c < 4; c++) {
      if (used & (1 << c)) continue;
      const r = R[at + c];
      const s = S[at + c];
      for (let a = 0; a < term.length; a++) {
        const alt = term[a];
        let bindRank = false;
        let bindSuit = false;
        if (alt.rk === FIXED) {
          if (alt.rv !== r) continue;
        } else if (alt.rk === VARIABLE) {
          const bound = rankVars[alt.rv];
          if (bound >= 0) {
            if (bound !== r) continue;
          } else if (taken(rankVars, r, alt.rv)) continue;
          else bindRank = true;
        }
        if (alt.sk === FIXED) {
          if (alt.sv !== s) continue;
        } else if (alt.sk === VARIABLE) {
          const bound = suitVars[alt.sv];
          if (bound >= 0) {
            if (bound !== s) continue;
          } else if (taken(suitVars, s, alt.sv)) continue;
          else bindSuit = true;
        }
        if (bindRank) rankVars[alt.rv] = r;
        if (bindSuit) suitVars[alt.sv] = s;
        if (place(t + 1, used | (1 << c))) return true;
        if (bindRank) rankVars[alt.rv] = -1;
        if (bindSuit) suitVars[alt.sv] = -1;
      }
    }
    return false;
  };
  return (ranks, suits, offset) => {
    R = ranks;
    S = suits;
    at = offset;
    rankVars.fill(-1);
    suitVars.fill(-1);
    return place(0, 0);
  };
}

/* ─────────────────────────────── preflop macros ────────────────────────── */

const rankCount = new Uint8Array(13);
const suitCount = new Uint8Array(4);
const suitAce = new Uint8Array(4);

/** Counts a hand into the three arrays above; returns its broadway cards. */
function count(R: ArrayLike<number>, S: ArrayLike<number>, at: number): number {
  rankCount.fill(0);
  suitCount.fill(0);
  suitAce.fill(0);
  let broadway = 0;
  for (let c = 0; c < 4; c++) {
    const r = R[at + c];
    const s = S[at + c];
    rankCount[r]++;
    suitCount[s]++;
    if (r === 12) suitAce[s] = 1;
    if (r >= BROADWAY) broadway++;
  }
  return broadway;
}

/** The hand's suits as a number: 22 double suited, 211 single, 31, 4, 1111. */
function suitShape(): number {
  const sorted = [suitCount[0], suitCount[1], suitCount[2], suitCount[3]].sort((a, b) => b - a);
  let shape = 0;
  for (const n of sorted) if (n > 0) shape = shape * 10 + n;
  return shape;
}

/** The suits of two or more cards that hold the ace. */
function suitedAces(): number {
  let n = 0;
  for (let s = 0; s < 4; s++) if (suitCount[s] >= 2 && suitAce[s]) n++;
  return n;
}

function rankShape(): number {
  const sorted = Array.from(rankCount).filter((n) => n > 0).sort((a, b) => b - a);
  let shape = 0;
  for (const n of sorted) shape = shape * 10 + n;
  return shape;
}

const pairIn = (low: number, high: number): boolean => {
  for (let r = low; r <= high; r++) if (rankCount[r] >= 2) return true;
  return false;
};

/** Four different ranks spanning `span`, the missing ones in one stretch. */
function rundown(span: number): boolean {
  let low = -1;
  let high = -1;
  for (let r = 0; r < 13; r++) {
    if (rankCount[r] > 1) return false;
    if (rankCount[r] === 1) {
      if (low < 0) low = r;
      high = r;
    }
  }
  if (high - low !== span) return false;
  // One stretch of missing ranks: `$2g` is a double gap, never two single ones.
  let stretches = 0;
  for (let r = low + 1; r < high; r++) if (rankCount[r] === 0 && rankCount[r - 1] === 1) stretches++;
  return stretches <= 1;
}

type Shape = (broadway: number) => boolean;

const PREFLOP: Record<string, Shape> = {
  ds: () => suitShape() === 22,
  dsdn: () => suitShape() === 22 && suitedAces() === 2,
  dsn: () => suitShape() === 22 && suitedAces() >= 1,
  dsnn: () => suitShape() === 22 && suitedAces() === 0,
  ss: () => suitShape() === 211,
  ssn: () => suitShape() === 211 && suitedAces() === 1,
  ssnn: () => suitShape() === 211 && suitedAces() === 0,
  ts: () => suitShape() === 31,
  mt: () => suitShape() === 4,
  rb: () => suitShape() === 1111,
  np: () => rankShape() === 1111,
  op: () => rankShape() === 211,
  tp: () => rankShape() === 22,
  dp: () => rankShape() === 22,
  nt: () => rankShape() !== 31 && rankShape() !== 4,
  hp: () => pairIn(BROADWAY, 12),
  mp: () => pairIn(4, 7),
  lp: () => pairIn(0, 3),
  b: (broadway) => broadway >= 1,
  w: () => rankCount[12] + rankCount[0] + rankCount[1] + rankCount[2] + rankCount[3] >= 1,
  "0g": () => rundown(3),
  "1g": () => rundown(4),
  "2g": () => rundown(5),
};
for (let n = 0; n <= 4; n++) PREFLOP[`${n}b`] = (broadway) => broadway === n;
// An ace and `n` more broadway cards (a second ace counts as one of them).
for (let n = 0; n <= 3; n++) PREFLOP[`a${n}b`] = (broadway) => rankCount[12] >= 1 && broadway === n + 1;

/** The names after `$` this page reads. */
export const PREFLOP_MACROS: string[] = Object.keys(PREFLOP);

function preflopPredicate(name: string): HandPredicate {
  const shape = PREFLOP[name];
  return (R, S, at) => shape(count(R, S, at));
}

/* ─────────────────────────────── postflop words ────────────────────────── */

function classPredicate(name: string, compare: string, layout: ClassLayout): HandPredicate {
  const word = layout.macros[name];
  const made = word.on === "made";
  const shift = made ? 0 : layout.draw_shift;
  const mask = (1 << (made ? layout.made_bits : layout.draw_bits)) - 1;
  const bits = (leaves: number[]) => leaves.reduce((all, leaf) => all | (1 << leaf), 0);
  if (compare === "") {
    if (!made && word.flag !== undefined) {
      const flag = 2 ** (layout.flag_shift + word.flag);
      // Past bit 31 a shift wraps, so the flag is read by division.
      return (_r, _s, _at, cls) => Math.floor(cls / flag) % 2 === 1;
    }
    const covered = bits(word.leaves);
    return (_r, _s, _at, cls) => (covered & (1 << ((cls >>> shift) & mask))) !== 0;
  }
  if (compare === "=") {
    const own = bits(word.own);
    return (_r, _s, _at, cls) => (own & (1 << ((cls >>> shift) & mask))) !== 0;
  }
  if (word.leaves.length === 0) {
    throw new HandSearchError(`${name} is held or not: it has no better or worse, so write it without ${compare}`);
  }
  const last = Math.max(...word.leaves);
  return compare === ">"
    ? (_r, _s, _at, cls) => ((cls >>> shift) & mask) <= last
    : (_r, _s, _at, cls) => ((cls >>> shift) & mask) > last;
}

/* ─────────────────────────────────── parser ────────────────────────────── */

export interface SearchContext {
  /** The table that reads a hand's class, or null where the range has none. */
  layout: ClassLayout | null;
  /** Said of a postflop word when `layout` is null. */
  noClasses?: string;
}

const has = (table: object | null | undefined, key: string): boolean =>
  !!table && Object.prototype.hasOwnProperty.call(table, key);

const WORD_END = /[\s,:!()$<>=]/;

class Parser {
  private i = 0;
  constructor(
    private readonly src: string,
    private readonly ctx: SearchContext
  ) {}

  private peek(): string | null {
    while (this.i < this.src.length && /\s/.test(this.src[this.i])) this.i++;
    return this.i < this.src.length ? this.src[this.i] : null;
  }

  parse(): HandPredicate {
    const out = this.union();
    const left = this.peek();
    if (left !== null) throw new HandSearchError(`Unexpected symbol: ${left}`);
    return out;
  }

  private union(): HandPredicate {
    let left = this.term();
    while (this.peek() === ",") {
      this.i++;
      const a = left;
      const b = this.term();
      left = (r, s, at, cls) => a(r, s, at, cls) || b(r, s, at, cls);
    }
    return left;
  }

  private term(): HandPredicate {
    let left = this.factor();
    for (;;) {
      const c = this.peek();
      if (c === ":") {
        this.i++;
        // A colon with nothing after it is let through, as theirs is (`AK:`).
        const next = this.peek();
        if (next === null || next === "," || next === ")") break;
      } else if (c === null || c === "," || c === ")") {
        break;
      }
      const a = left;
      const b = this.factor();
      left = (r, s, at, cls) => a(r, s, at, cls) && b(r, s, at, cls);
    }
    return left;
  }

  private factor(): HandPredicate {
    const c = this.peek();
    if (c === null) throw new HandSearchError("The query stops where a hand was expected");
    if (c === "!") {
      this.i++;
      const inner = this.factor();
      return (r, s, at, cls) => !inner(r, s, at, cls);
    }
    if (c === "(") {
      this.i++;
      const inner = this.union();
      if (this.peek() !== ")") throw new HandSearchError("A ( needs its )");
      this.i++;
      return inner;
    }
    if (c === ")" || c === "," || c === ":" || c === "]") throw new HandSearchError(`Unexpected symbol: ${c}`);
    if (c === "$") {
      this.i++;
      const name = this.read(/[A-Za-z0-9]/).toLowerCase();
      if (!has(PREFLOP, name)) throw new HandSearchError(name ? `Unknown macro: $${name}` : "A $ needs a macro's name, as in $ds");
      return preflopPredicate(name);
    }
    if (c === ">" || c === "<" || c === "=") {
      this.i++;
      const name = this.read(/[A-Z0-9]/);
      if (!name) throw new HandSearchError(`A ${c} goes in front of a hand type, as in ${c}SET`);
      return this.classWord(name, c);
    }
    const start = this.i;
    const word = this.readWord();
    if (POSTFLOP_WORDS.has(word) || UNSUPPORTED_WORDS.has(word) || has(this.ctx.layout?.macros, word)) {
      return this.classWord(word, "");
    }
    return cardsPredicate(parseCards(word, start));
  }

  private classWord(name: string, compare: string): HandPredicate {
    if (UNSUPPORTED_WORDS.has(name) && !has(this.ctx.layout?.macros, name)) {
      throw new HandSearchError(`${name} is not a hand type this page can search for yet`);
    }
    if (!this.ctx.layout) {
      if (!POSTFLOP_WORDS.has(name)) throw new HandSearchError(`Unknown hand type: ${name}`);
      throw new HandSearchError(this.ctx.noClasses ?? "Missing board to evaluate category comparison");
    }
    if (!has(this.ctx.layout.macros, name)) {
      throw new HandSearchError(
        POSTFLOP_WORDS.has(name) ? `${name} is not in this solve: it was solved before the word was added` : `Unknown hand type: ${name}`
      );
    }
    return classPredicate(name, compare, this.ctx.layout);
  }

  private read(allowed: RegExp): string {
    const start = this.i;
    while (this.i < this.src.length && allowed.test(this.src[this.i])) this.i++;
    return this.src.slice(start, this.i);
  }

  /** A run of cards or a word's name: up to the next operator, commas inside
   *  [ ] included. */
  private readWord(): string {
    const start = this.i;
    let depth = 0;
    while (this.i < this.src.length) {
      const ch = this.src[this.i];
      if (ch === "[") depth++;
      else if (ch === "]") depth = Math.max(0, depth - 1);
      else if (depth === 0 && WORD_END.test(ch)) break;
      else if (depth > 0 && /[:!()$<>=]/.test(ch)) break;
      this.i++;
    }
    return this.src.slice(start, this.i);
  }
}

/** The longest query the page takes; a URL carries it. */
export const MAX_QUERY_CHARS = 120;

/**
 * `query` as a test of one hand. Throws `HandSearchError` for a query that
 * cannot be read. An empty query is the caller's to tell apart: it is not a
 * search, and this throws on it.
 */
export function compileSearch(query: string, ctx: SearchContext): HandPredicate {
  if (query.length > MAX_QUERY_CHARS) throw new HandSearchError(`A search is at most ${MAX_QUERY_CHARS} characters`);
  return new Parser(query, ctx).parse();
}

/** A layout with every word there is, to read a query against no solve. */
const ANY_SOLVE: ClassLayout = {
  made_bits: 5,
  draw_shift: 5,
  draw_bits: 4,
  flag_shift: 9,
  no_draw: 15,
  macros: Object.fromEntries([...POSTFLOP_WORDS].map((word) => [word, { on: "made" as const, leaves: [0], own: [0] }])),
};

/**
 * What is wrong with `query` as it is written, whatever the solve: null when
 * it reads. The search box asks this as it is typed in, so a query that cannot
 * be read never replaces the search that is on. Whether a solve HAS a word is
 * a second question, which only `compileSearch` against its range answers.
 */
export function searchSyntaxError(query: string): string | null {
  try {
    compileSearch(query, { layout: ANY_SOLVE });
    return null;
  } catch (e) {
    if (e instanceof HandSearchError) return e.message;
    throw e;
  }
}

/** A hand string's cards into `ranks` and `suits` at `at`: "AhKh7d2c". */
export function writeCards(hand: string, from: number, ranks: Uint8Array, suits: Uint8Array, at: number): void {
  for (let c = 0; c < 4; c++) {
    ranks[at + c] = RANK_CHARS.indexOf(hand[from + c * 2]);
    suits[at + c] = SUIT_CHARS.indexOf(hand[from + c * 2 + 1]);
  }
}
