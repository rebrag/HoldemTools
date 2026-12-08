// src/pages/plo/ploParts.tsx
//
// The small pieces every panel of /solutions/plo shares: the panel surface,
// a hand drawn as four tiles, and the bar split by action.
import React from "react";
import { handCards } from "@/lib/plo/spot";

/** One surface for every panel. Opaque rather than blurred: these panels hold
 *  long scrolling lists, and the page's backdrop moves behind them. */
export const PANEL = "rounded-xl border border-white/10 bg-slate-900/90 shadow-md shadow-black/20";
export const HEADING = "text-[11px] font-semibold uppercase tracking-[0.08em] text-slate-400";

/** Four-colour suits, as tile fills: the rank is the letter, the suit is the
 *  colour, which is how a four-card hand stays readable at list density. */
const SUIT_TILE: Record<string, { fill: string; name: string; glyph: string }> = {
  s: { fill: "bg-slate-600", name: "spades", glyph: "♠" },
  h: { fill: "bg-rose-600", name: "hearts", glyph: "♥" },
  d: { fill: "bg-sky-600", name: "diamonds", glyph: "♦" },
  c: { fill: "bg-emerald-600", name: "clubs", glyph: "♣" },
};

/** A hand as one tile per card. */
export const HandTiles: React.FC<{ hand: string }> = React.memo(({ hand }) => (
  <span className="inline-flex gap-px whitespace-nowrap" aria-label={hand} title={hand}>
    {handCards(hand).map((card, i) => (
      <span
        key={i}
        aria-hidden
        className={`inline-flex h-5 w-4 items-center justify-center rounded-[3px] text-xs font-bold leading-none text-white 2xl:h-[22px] 2xl:w-[18px] 2xl:text-[13px] ${
          (SUIT_TILE[card[1]] ?? SUIT_TILE.s).fill
        }`}
      >
        {card[0]}
      </span>
    ))}
  </span>
));
HandTiles.displayName = "HandTiles";

/** Which colour is which suit: the tiles carry no glyph, so the page says once. */
export const SuitLegend: React.FC = () => (
  <span className="inline-flex items-center gap-1" aria-label="Suit colours">
    {Object.values(SUIT_TILE).map((suit) => (
      <span
        key={suit.name}
        title={suit.name}
        className={`inline-flex h-4 w-4 items-center justify-center rounded-[3px] text-[10px] leading-none text-white ${suit.fill}`}
      >
        {suit.glyph}
      </span>
    ))}
  </span>
);

/** One bar split by action: widths are shares of the whole, in the order given. */
export const SplitBar: React.FC<{
  parts: { key: string; share: number; color: string; title: string }[];
  className?: string;
}> = ({ parts, className = "h-2" }) => (
  <div className={`flex w-full overflow-hidden rounded-full bg-slate-800 ${className}`}>
    {parts.map((part) => (
      <div
        key={part.key}
        title={part.title}
        className="h-full transition-[width] duration-300 ease-out"
        style={{ width: `${Math.max(0, Math.min(1, part.share)) * 100}%`, backgroundColor: part.color }}
      />
    ))}
  </div>
);
