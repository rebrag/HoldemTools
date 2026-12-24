// src/components/GameIcon.tsx
//
// A game as its hole cards: two for No-Limit Hold'em, four for Pot-Limit
// Omaha, held as a hand is held, each card over the one before it. Drawn the
// way the navbar's tool icons are (a 24-unit grid, a round 2-unit stroke in
// the current colour, nothing filled but the front card's pip), so it sits
// beside a label the way those do and takes the label's colour in every state.
//
// A game this file has no cards for draws nothing: the game list comes from
// the solver's capabilities, and a new game is a name before it is an icon.

/** How many cards a player is dealt, by the capabilities' game id. */
const HOLE_CARDS: Record<string, number> = { nlhe: 2, plo: 4 };

const CARD_W = 11;
const TOP = 4;
const BOTTOM = 20;
const R = 2;
const LEFT = 2;

interface GameIconProps {
  /** A capabilities game id: "nlhe", "plo". */
  game: string;
  /** Height in pixels. The width follows the number of cards. */
  size?: number;
  className?: string;
}

const GameIcon = ({ game, size = 14, className }: GameIconProps) => {
  const cards = HOLE_CARDS[game];
  if (!cards) return null;
  // Fewer cards show more of each: two are a pair, four are a fan.
  const step = cards > 2 ? 5 : 7;
  const front = LEFT + step * (cards - 1);
  const width = front + CARD_W + LEFT;
  const pipX = front + CARD_W / 2;
  return (
    <svg
      viewBox={`0 0 ${width} 24`}
      width={(size * width) / 24}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-game-icon={game}
      data-cards={cards}
      className={`shrink-0 ${className ?? ""}`}
    >
      {/* The cards behind: the strip of each that the next one leaves showing. */}
      {Array.from({ length: cards - 1 }, (_, i) => {
        const x = LEFT + step * i;
        return (
          <path
            key={i}
            d={`M${x + step} ${TOP}H${x + R}a${R} ${R} 0 0 0 -${R} ${R}V${BOTTOM - R}a${R} ${R} 0 0 0 ${R} ${R}H${x + step}`}
          />
        );
      })}
      <rect x={front} y={TOP} width={CARD_W} height={BOTTOM - TOP} rx={R} />
      <path d={`M${pipX} 9.25l2.25 2.75l-2.25 2.75l-2.25 -2.75z`} fill="currentColor" stroke="none" />
    </svg>
  );
};

export default GameIcon;
