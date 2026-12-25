// src/pages/solver/GameSwitch.tsx
//
// Hold'em | PLO: the two halves of Solutions. Hold'em is /solutions/nlh (where
// /solutions lands), the library of solved boards; Pot-Limit Omaha is /solutions/plo, the account's
// own solved spots. The game being looked at is the lit half and the other is
// a link, so the switch reads the same on both pages.
import React from "react";
import { Link } from "react-router-dom";
import { preloadRoute } from "@/lib/routePreload";
import { ploApi } from "@/lib/plo/ploApi";

export type Game = "holdem" | "plo";

const HALVES: { game: Game; label: string; to: "/solutions/nlh" | "/solutions/plo"; testId: string }[] = [
  { game: "holdem", label: "Hold'em", to: "/solutions/nlh", testId: "plo-to-holdem" },
  { game: "plo", label: "PLO", to: "/solutions/plo", testId: "holdem-to-plo" },
];

/** A pointer over a half, or focus on it, is a fair sign of where the reader
 *  is going: fetch the page's code, and for PLO the list of solved spots the
 *  page opens on, so the switch lands on a drawn page. The list is asked for
 *  once; after that the page keeps its own copy fresh. */
const warm = (to: (typeof HALVES)[number]["to"]) => {
  preloadRoute(to);
  if (to === "/solutions/plo" && !ploApi.knownSolves()) void ploApi.fetchSolves();
};

/** `lg` is the switch with room around it: the phone's drawer, where it is a
 *  thing to tap rather than a label that happens to be a link. */
const GameSwitch: React.FC<{
  current: Game;
  size?: "sm" | "lg";
  /** The lit half is a link too: for a page that is part of a half without
   *  being its front page (/solutions/multiway is hold'em, and /solutions is
   *  still somewhere to go from it). */
  currentIsLink?: boolean;
}> = ({ current, size = "sm", currentIsLink = false }) => {
  const half = size === "lg" ? "rounded-md px-3 py-1.5" : "rounded px-1.5 py-0.5";
  return (
    <div
      className={`inline-flex flex-shrink-0 border border-white/10 bg-slate-950/50 p-0.5 font-semibold ${
        size === "lg" ? "rounded-lg text-xs" : "rounded-md text-[10px]"
      }`}
      role="group"
      aria-label="Game"
      data-testid="game-switch"
    >
      {HALVES.map((h) =>
        h.game === current && currentIsLink ? (
          <Link
            key={h.game}
            to={h.to}
            onPointerEnter={() => warm(h.to)}
            onFocus={() => warm(h.to)}
            className={`${half} bg-emerald-400/15 text-emerald-200 transition-colors hover:bg-emerald-400/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60`}
            data-testid="game-switch-home"
          >
            {h.label}
          </Link>
        ) : h.game === current ? (
          <span key={h.game} className={`${half} bg-emerald-400/15 text-emerald-200`} aria-current="page">
            {h.label}
          </span>
        ) : (
          <Link
            key={h.game}
            to={h.to}
            onPointerEnter={() => warm(h.to)}
            onFocus={() => warm(h.to)}
            className={`${half} text-slate-400 transition-colors hover:bg-white/10 hover:text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60`}
            data-testid={h.testId}
          >
            {h.label}
          </Link>
        ),
      )}
    </div>
  );
};

export default GameSwitch;
