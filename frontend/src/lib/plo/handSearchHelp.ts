// src/lib/plo/handSearchHelp.ts
//
// The reference the search box opens ("Operators & macros"): every piece of
// the hand search (lib/plo/handSearch.ts), what it means and one example. The
// words are GTO Wizard's, so a search learned there reads here; the sentences
// are ours.
//
// Pure data. A row's `token` is what a click writes into the box.

export type HelpGroup = "general" | "operator" | "shape" | "made" | "draw";

export const HELP_GROUPS: { id: HelpGroup; label: string }[] = [
  { id: "general", label: "Cards" },
  { id: "operator", label: "Operators" },
  { id: "shape", label: "Hand shape" },
  { id: "made", label: "Made hands" },
  { id: "draw", label: "Draws" },
];

export interface HelpRow {
  /** As it is shown. */
  show: string;
  /** What a click inserts; absent for a row that only explains. */
  token?: string;
  group: HelpGroup;
  text: string;
  example?: string;
  /** A word read from the hand's class on the board: it needs a solve that
   *  carries it, and the row says so where one does not. */
  word?: string;
}

const made = (word: string, text: string, example?: string): HelpRow => ({
  show: word,
  token: word,
  group: "made",
  text,
  example,
  word,
});
const draw = (word: string, text: string, example?: string): HelpRow => ({
  show: word,
  token: word,
  group: "draw",
  text,
  example,
  word,
});
const shape = (name: string, text: string): HelpRow => ({ show: `$${name}`, token: `$${name}`, group: "shape", text });

export const HELP_ROWS: HelpRow[] = [
  /* cards */
  {
    show: "A K Q … 2",
    group: "general",
    text: "A card of that rank. The hand holds every card you name; its other cards are free.",
    example: "AKT is any hand with an ace, a king and a ten. AA is two aces or more.",
  },
  { show: "*", token: "*", group: "general", text: "A card of any rank.", example: "Ax*x is an ace with another card of its suit." },
  {
    show: "s h d c",
    group: "general",
    text: "A suit, written after the rank or on its own.",
    example: "AsKs is the ace and king of spades. ss is any two spades.",
  },
  {
    show: "w x y z",
    group: "general",
    text: "A suit, whichever it is. The same letter is the same suit; different letters are different suits.",
    example: "AxKx is ace-king suited, AxKy ace-king of two suits, xxyy double suited.",
  },
  {
    show: "R O N",
    group: "general",
    text: "A rank, whichever it is. The same letter is the same rank; different letters are different ranks.",
    example: "RR is any pair, RROO two pair, RRON exactly one pair, RRR trips.",
  },
  {
    show: "[ , ]",
    group: "general",
    text: "Any one of the choices between the brackets.",
    example: "A[K,Q] is an ace with a king or a queen. A[s,h] is the ace of spades or of hearts.",
  },

  /* operators */
  { show: ",", token: ",", group: "operator", text: "Either one.", example: "AA,KK is aces or kings." },
  {
    show: ":",
    token: ":",
    group: "operator",
    text: "Both at once. Writing two parts together, or with a space, means the same.",
    example: "AA:$ds is double-suited aces. So is AA$ds.",
  },
  {
    show: "!",
    token: "!",
    group: "operator",
    text: "Not. After another part it takes hands away from it.",
    example: "!AA is every hand without two aces. AA!$ds is aces that are not double suited.",
  },
  {
    show: "( )",
    group: "operator",
    text: "Read this part first. Without brackets , splits the search last.",
    example: "(AA,KK):$ds is double-suited aces or kings. AA,KK:$ds is any aces, or double-suited kings.",
  },
  {
    show: ">",
    token: ">",
    group: "operator",
    text: "In front of a hand type: that or better.",
    example: ">SET is a set, a straight, a flush and up. >SD is any straight draw or flush draw.",
  },
  { show: "<", token: "<", group: "operator", text: "In front of a hand type: worse than it.", example: "<TP is middle pair and down." },
  {
    show: "=",
    token: "=",
    group: "operator",
    text: "In front of a hand type: exactly it. For a made hand, none of the kinds with a name of their own; for a draw, the hand's best draw.",
    example: "=STR is a straight that is neither the nuts nor the second nuts. =OESD is an open-ender with no better draw.",
  },

  /* hand shape: the cards alone, so they read on any street */
  shape("ds", "Double suited: two cards of one suit and two of another."),
  shape("dsdn", "Double suited with an ace in both suits."),
  shape("dsn", "Double suited with an ace in at least one suit."),
  shape("dsnn", "Double suited with no suited ace."),
  shape("ss", "Single suited: two of one suit, and the other two of different suits."),
  shape("ssn", "Single suited to the ace."),
  shape("ssnn", "Single suited, not to the ace."),
  shape("ts", "Three of one suit."),
  shape("mt", "Monotone: all four of one suit."),
  shape("rb", "Rainbow: four suits."),
  shape("np", "No pair: four different ranks."),
  shape("op", "Exactly one pair."),
  shape("tp", "Two pair. $dp is the same."),
  shape("nt", "No trips: no three cards of one rank."),
  shape("hp", "A high pair: tens or better."),
  shape("mp", "A middle pair: nines to sixes."),
  shape("lp", "A low pair: fives to deuces."),
  shape("b", "At least one broadway card (ace to ten)."),
  shape("w", "At least one wheel card (ace to five)."),
  shape("0g", "A rundown with no gap: four ranks in a row, AKQJ down to 5432."),
  shape("1g", "A rundown with one single gap, such as KQJ9 or QT98."),
  shape("2g", "A rundown with one double gap, such as KQJ8 or Q987."),
  shape("2b", "Exactly two broadway cards. $0b to $4b count them."),
  shape("a1b", "An ace and exactly one more broadway card. $a0b to $a3b count the others."),

  /* made hands, best first */
  made("RF", "A royal flush."),
  made("SF", "A straight flush."),
  made("QS", "Quads."),
  made("FH", "A full house."),
  made("FL", "A flush."),
  made("FLN", "The nut flush."),
  made("FLN2", "The second-nut flush."),
  made("FLNN", "A flush that is neither."),
  made("STR", "A straight."),
  made("STRN", "The nut straight."),
  made("STR2", "The second-nut straight."),
  made("STRNN", "A straight that is neither."),
  made("SET", "A set: a pocket pair that matches the board."),
  made("SETT", "Top set."),
  made("SETM", "Middle set."),
  made("SETB", "Bottom set."),
  made("TRIPS", "Trips: one card to a paired board."),
  made("2P", "Two pair."),
  made("2PTT", "Top two pair."),
  made("2PTB", "Top pair and a lower pair."),
  made("2PB", "Two pair without the top card."),
  made("PAIR", "One pair."),
  made("OP", "An overpair: a pocket pair above the top card."),
  made("TP", "Top pair."),
  made("MP", "Middle pair: a pair between the top and the bottom card."),
  made("BP", "Bottom pair."),
  made("UP", "An underpair: a pair below the lowest card on the board."),
  made("AIR", "No made hand."),

  /* draws: flop and turn */
  draw("SFD", "A flush draw with a card that makes a straight flush."),
  draw("FD", "A flush draw."),
  draw("NFD1", "The nut flush draw."),
  draw("NFD2", "The second-nut flush draw."),
  draw("FDNN", "A flush draw that is neither."),
  draw("DFD", "Two flush draws at once (turn only)."),
  draw("SD", "A straight draw of any kind."),
  draw("WRAP", "A wrap: nine or more cards make the straight."),
  draw("NWRAP", "A wrap whose every card makes the nut straight."),
  draw("OESD", "An open-ended draw: five to eight cards make the straight."),
  draw("NOESD", "An open-ender to the nuts."),
  draw("GS", "A gutshot: four cards or fewer make the straight."),
  draw("NGS", "A gutshot to the nuts."),
  draw("BDFD", "A backdoor flush draw (flop only)."),
  draw("BDNFD", "A backdoor nut flush draw."),
  draw("BDFD2", "Two backdoor flush draws."),
  draw("BDFD1", "One backdoor flush draw."),
  draw("FDB", "One card of the flush draw's suit: it blocks the draw without holding it."),
];

/** The rows a search of the panel keeps: every word of `text` is somewhere in
 *  the row. */
export function helpMatches(rows: HelpRow[], text: string): HelpRow[] {
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return rows;
  return rows.filter((row) => {
    const haystack = `${row.show} ${row.text} ${row.example ?? ""}`.toLowerCase();
    return words.every((w) => haystack.includes(w));
  });
}

/* ───────────────────────────── recent searches ─────────────────────────── */

const HISTORY_KEY = "ht.plo.searches";
const HISTORY_MAX = 12;

/** The searches this browser ran last, newest first. */
export function readHistory(): string[] {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(HISTORY_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((s): s is string => typeof s === "string").slice(0, HISTORY_MAX) : [];
  } catch {
    return [];
  }
}

/** Put `query` at the head of the list; returns the list as it now is. */
export function remember(query: string): string[] {
  const q = query.trim();
  if (!q) return readHistory();
  const next = [q, ...readHistory().filter((s) => s !== q)].slice(0, HISTORY_MAX);
  try {
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch {
    /* private mode or a full store: the list is a convenience */
  }
  return next;
}
