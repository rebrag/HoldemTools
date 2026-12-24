// src/lib/solver/playerNames.ts
//
// What /solver calls the seats of a tree: MonkerSolver's numbers, not
// positions. The button, who acts last after the flop, is Player 0; the seat
// that acts first is Player 1, and the seats between count up from there. So
// heads-up is Player 1 (out of position) against Player 0, three players act
// 1, 2, 0, and five act 1, 2, 3, 4, 0. A count is all the page asks for: there
// is no position to pick, and the same rule names a tree of any size.
//
// The names are the page's. The upload still labels each seat with a position
// (standaloneSolve.ts DEFAULT_SEATS, multiwayStandalone.ts solverPositions),
// because the Solution Library and the solver's queue key a board on them;
// which position a count gets is fixed, and nobody chooses it.
//
// Pure, like every file beside it, so the specs load it alone.

/** The number of the seat at `index` (first to act is 0) of `count` seats. */
export const playerNumber = (index: number, count: number): number => (index === count - 1 ? 0 : index + 1);

/** "Player 1", "Player 0". */
export const playerName = (index: number, count: number): string => `Player ${playerNumber(index, count)}`;

/** Every seat's name, first to act first. */
export const playerNames = (count: number): string[] =>
  Array.from({ length: Math.max(0, count) }, (_, i) => playerName(i, count));

/** The order the seats act in, as one line for under the player count:
 *  "Acting order: Player 1, Player 2, Player 0 (the button)." */
export function actingOrderText(count: number): string {
  const names = playerNames(count);
  return names.length < 2 ? "" : `Acting order: ${names.join(", ")} (the button).`;
}
