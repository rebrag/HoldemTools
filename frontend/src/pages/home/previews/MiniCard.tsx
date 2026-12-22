import { JSX } from "react";
import { cn } from "@/lib/utils";

export type Suit = "s" | "h" | "d" | "c";

/** Rank then suit, as the app writes a card everywhere else: "As", "Td". */
export type CardCode = `${string}${Suit}`;

const SUIT_GLYPH: Record<Suit, string> = { s: "♠", h: "♥", d: "♦", c: "♣" };

const parse = (code: CardCode): { rank: string; suit: Suit } => ({
  rank: code.slice(0, -1),
  suit: code.slice(-1) as Suit,
});

const SIZES = {
  sm: "h-8 w-6 text-[11px]",
  md: "h-11 w-8 text-sm",
} as const;

/** A playing card drawn in type, for the homepage's preview cards. */
export function MiniCard({
  card,
  size = "md",
  className,
}: {
  card: CardCode;
  size?: keyof typeof SIZES;
  className?: string;
}): JSX.Element {
  const { rank, suit } = parse(card);
  const red = suit === "h" || suit === "d";
  return (
    <span
      className={cn(
        "flex shrink-0 flex-col items-center justify-center rounded-md bg-white font-bold shadow-lg ring-1 ring-black/10",
        SIZES[size],
        red ? "text-rose-600" : "text-slate-900",
        className,
      )}
    >
      <span className="leading-none">{rank}</span>
      <span className="leading-none">{SUIT_GLYPH[suit]}</span>
    </span>
  );
}

/** The place a card will be dealt to. */
export function CardSlot({ size = "md" }: { size?: keyof typeof SIZES }): JSX.Element {
  return (
    <span className={cn("shrink-0 rounded-md border border-dashed border-white/20 bg-slate-950/60", SIZES[size])} />
  );
}
