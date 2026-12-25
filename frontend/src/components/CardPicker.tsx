// src/components/CardPicker.tsx
import React from "react";
import PlayingCard from "./PlayingCard";
import { RANKS } from "../lib/cards";

type Suit = "s" | "h" | "c" | "d";
const SUITS: Suit[] = ["s", "h", "c", "d"];

interface CardPickerProps {
  used: Set<string>;
  onPick: (code: string) => void;
  disabled?: boolean;
  size?: "sm" | "md" | "lg";
  cardWidth?: number | string;   // responsive or fixed; controls total grid width
  gapPx?: number;                // grid gap in px (default 6)
  className?: string;
  /** NEW: if true, 13 cards auto-fill the full width using 1fr columns */
  fitToWidth?: boolean;
  /** When set, cards flow with this minimum px width and wrap onto more rows —
   *  keeps cards readable inside small regions instead of shrinking to fit. */
  minCardWidth?: number;
  /** Cards to visually emphasize (e.g. instantly available picks). */
  highlight?: Set<string>;
  /** Whatever is being picked into holds all it can. The grid stays where it
   *  is: a card that is not in `used` is drawn unavailable and does nothing,
   *  and one that is can still be pressed, which is how a caller that toggles
   *  on `onPick` takes it back off. */
  full?: boolean;
}

const CardPicker: React.FC<CardPickerProps> = ({
  used,
  onPick,
  disabled,
  size = "sm",
  cardWidth = "clamp(28px, 5.8vw, 56px)",
  gapPx = 4,
  className,
  fitToWidth = false,
  minCardWidth,
  highlight,
  full = false,
}) => {
  const widthToken =
    typeof cardWidth === "number" ? `${cardWidth}px` : cardWidth;

  // 52 codes in suit-major order (spades, hearts, clubs, diamonds), 13 per row
  const codes = SUITS.flatMap((suit) => RANKS.map((r) => `${r}${suit}`));

  const fillCell = fitToWidth || minCardWidth != null;

  const gridTemplateColumns = minCardWidth
    ? `repeat(auto-fill, minmax(${minCardWidth}px, 1fr))` // wrap; readable min size
    : fitToWidth
    ? "repeat(13, minmax(0, 1fr))"   // split width into 13 equal fractions
    : "repeat(13, var(--card-w))";   // old behavior: explicit card width

  return (
    <div
      className={
        className ??
        "justify-center items-center inline-grid mx-auto rounded-xl border border-gray-300 bg-slate-700/80 p-2"
      }
      style={{
        gridTemplateColumns,
        gap: `${gapPx}px`,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ["--card-w" as any]: widthToken,
      }}
    >
      {codes.map((code) => {
        const isUsed = used.has(code);
        const isHighlighted = !isUsed && highlight?.has(code);
        // Nothing more fits: the cards that are not picked cannot be.
        const isFull = full && !isUsed;
        const inert = disabled || isFull;
        return (
          <button
            key={code}
            type="button"
            onPointerDown={(e) => {
              e.preventDefault();
              if (!inert) onPick(code);
            }}
            className={`rounded-md transition focus:outline-none
              ${isUsed ? "opacity-30" : isFull ? "opacity-50" : highlight && !isHighlighted ? "opacity-60 hover:opacity-90" : "hover:opacity-90"}
              ${isHighlighted ? "ring-2 ring-emerald-400 shadow-[0_0_6px_rgba(16,185,129,0.6)]" : ""}
              ${inert ? "cursor-not-allowed" : "cursor-pointer"}`}
            aria-pressed={isUsed}
            aria-disabled={isFull || undefined}
            aria-label={code}
            title={isFull ? `${code} (no room for another card)` : code}
          >
            {/* key part: width 100% so card fills the grid cell when fitToWidth=true */}
            <PlayingCard
              code={code}
              size={size}
              width={fillCell ? "100%" : widthToken}
            />
          </button>
        );
      })}
    </div>
  );
};

export default CardPicker;
