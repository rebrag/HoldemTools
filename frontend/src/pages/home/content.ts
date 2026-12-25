/**
 * The homepage's copy, routes and per-tool theming. The numbered sections
 * mirror the navbar's tools in its order (Bankroll, Hand Histories, Players,
 * then Solver and Solutions as one); Equity and the Course, which have no
 * navbar slot, are a small unnumbered row under them.
 */

export type ToolId = "bankroll" | "handHistory" | "players" | "solver";
export type PreviewId = "range" | ToolId;

export interface ToolLink {
  label: string;
  route: string;
}

export interface ToolMeta {
  id: ToolId;
  route: string;
  kicker: string;
  name: string;
  tagline: string;
  description: string;
  bullets: string[];
  cta: string;
  /** A second way in, beside the main one. */
  secondary?: ToolLink;
  /** Opens the sign-in gate first, as the navbar does for the same tool. */
  requiresAuth?: boolean;
  /** "r,g,b" for cursor spotlight / glow tints. */
  accentRgb: string;
  accentHex: string;
  /** Tailwind gradient used on headings/labels for this tool. */
  gradient: string;
}

export const HERO = {
  kicker: "Poker study, built on your own hands",
  titleLead: "Record the hand.",
  titleAccent: "Get the solution.",
  sub: "Track your bankroll, record and replay the hands you play, keep notes on the regulars you face, and send a hand you recorded straight to our own solver for multiway No-Limit Hold'em and Pot-Limit Omaha - with no game tree to build.",
  primaryCta: "Open Solutions",
  primaryRoute: "/solutions/nlh",
  secondaryCta: "Record a hand",
  secondaryRoute: "/hand-history/create",
} as const;

export const STATS: { label: string; value: string }[] = [
  { label: "Starting hands", value: "169" },
  { label: "Private solver", value: "NLHE + PLO" },
  { label: "Multiway flops", value: "3-way" },
  { label: "Game trees to build", value: "0" },
];

export const MARQUEE_ITEMS: string[] = [
  "Bankroll trendlines",
  "Hand replays",
  "Notes on regulars",
  "Solve a recorded hand",
  "Multiway flops",
  "Pot-Limit Omaha",
  "Final-table ICM",
  "ChipEV shove ranges",
  "Session variance",
  "Share a hand by link",
];

/** The numbered sections, in the navbar's order. */
export const TOOLS: ToolMeta[] = [
  {
    id: "bankroll",
    route: "/bankroll",
    kicker: "Bankroll Tracker",
    name: "Know your edge, track your swings",
    tagline: "A tracker that keeps you honest.",
    description:
      "Log sessions and watch the trendline tell you whether your strategy is actually working - win rate, variance, and cumulative profit at a glance.",
    bullets: ["Session logging", "Win-rate trend", "Variance view"],
    cta: "Open Bankroll",
    requiresAuth: true,
    accentRgb: "167,139,250",
    accentHex: "#a78bfa",
    gradient: "from-violet-300 via-purple-300 to-fuchsia-300",
  },
  {
    id: "handHistory",
    route: "/hand-history",
    kicker: "Hand Histories",
    name: "Record the hand while it's fresh",
    tagline: "Then replay it, street by street.",
    description:
      "Enter a hand the way it was played - seats, stacks, cards and every bet - in Hold'em or Omaha. Replay it later, share it with a link, and send it to the solver without rebuilding the spot.",
    bullets: ["Hold'em & Omaha", "Street-by-street replay", "Share by link"],
    cta: "Open Hand Histories",
    accentRgb: "56,189,248",
    accentHex: "#38bdf8",
    gradient: "from-sky-300 via-cyan-300 to-blue-300",
  },
  {
    id: "players",
    route: "/players",
    kicker: "Players",
    name: "Know the regulars you play against",
    tagline: "Your reads, kept where you can use them.",
    description:
      "Keep a profile for every player you face: a name, a photo, and notes on how they play. Seat them in the hands you record and each profile collects every hand you have played against them, so the next session starts with a plan.",
    bullets: ["Notes & photos", "Hands linked by seat", "Built for your regulars"],
    cta: "Open Players",
    accentRgb: "251,191,36",
    accentHex: "#fbbf24",
    gradient: "from-amber-300 via-yellow-300 to-orange-300",
  },
  {
    id: "solver",
    route: "/solver",
    kicker: "Solver & Solutions",
    name: "Our own solver, pointed at your hands",
    tagline: "No game tree to build.",
    description:
      "HoldemTools runs its own private solver for No-Limit Hold'em and Pot-Limit Omaha, heads-up or multiway. Record a hand and the tree is built for you - the pot, stacks, ranges and bet sizes come from the hand - then read the solution one decision at a time. Solving is included with Pro.",
    bullets: ["Multiway Hold'em", "Pot-Limit Omaha", "Solve a recorded hand", "Included with Pro"],
    cta: "Open the Solver",
    secondary: { label: "Browse Solutions", route: "/solutions/nlh" },
    accentRgb: "16,185,129",
    accentHex: "#10b981",
    gradient: "from-emerald-300 via-emerald-400 to-teal-300",
  },
];

export type MoreToolId = "equity" | "course";

export interface MoreTool {
  id: MoreToolId;
  route: string;
  name: string;
  description: string;
  cta: string;
  accentHex: string;
}

/** Tools with no navbar slot: one compact row, no numerals. */
export const MORE_TOOLS: MoreTool[] = [
  {
    id: "equity",
    route: "/equity",
    name: "Equity Calculator",
    description: "Run hand-against-hand comparisons across games and player counts, and see what is actually ahead.",
    cta: "Open Equity",
    accentHex: "#38bdf8",
  },
  {
    id: "course",
    route: "/course",
    name: "The Course",
    description: "Three guided sections, from the rules of poker to Texas Hold'em and the other variants, with quizzes.",
    cta: "Start the Course",
    accentHex: "#fbbf24",
  },
];

export const CLOSING = {
  lead: "Played a hand worth a",
  accent: "second look",
  sub: "Record it tonight and see what the solver would have done with it.",
} as const;
