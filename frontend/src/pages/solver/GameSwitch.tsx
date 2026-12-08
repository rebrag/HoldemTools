// src/pages/solver/GameSwitch.tsx
//
// Hold'em | PLO: the two halves of Solutions. Hold'em is /solutions, the
// library of solved boards; Pot-Limit Omaha is /solutions/plo, the account's
// own solved spots. The game being looked at is the lit half and the other is
// a link, so the switch reads the same on both pages.
import React from "react";
import { Link } from "react-router-dom";
import { preloadRoute } from "@/lib/routePreload";

type Game = "holdem" | "plo";

const HALVES: { game: Game; label: string; to: "/solutions" | "/solutions/plo"; testId: string }[] = [
  { game: "holdem", label: "Hold'em", to: "/solutions", testId: "plo-to-holdem" },
  { game: "plo", label: "PLO", to: "/solutions/plo", testId: "holdem-to-plo" },
];

const GameSwitch: React.FC<{ current: Game }> = ({ current }) => (
  <div
    className="inline-flex flex-shrink-0 rounded-md border border-white/10 bg-slate-950/50 p-0.5 text-[10px] font-semibold"
    role="group"
    aria-label="Game"
    data-testid="game-switch"
  >
    {HALVES.map((half) =>
      half.game === current ? (
        <span key={half.game} className="rounded bg-emerald-400/15 px-1.5 py-0.5 text-emerald-200" aria-current="page">
          {half.label}
        </span>
      ) : (
        <Link
          key={half.game}
          to={half.to}
          onPointerEnter={() => preloadRoute(half.to)}
          onFocus={() => preloadRoute(half.to)}
          className="rounded px-1.5 py-0.5 text-slate-400 transition-colors hover:bg-white/10 hover:text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
          data-testid={half.testId}
        >
          {half.label}
        </Link>
      )
    )}
  </div>
);

export default GameSwitch;
