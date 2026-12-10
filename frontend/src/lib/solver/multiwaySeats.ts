// src/lib/solver/multiwaySeats.ts
//
// The seats of a tree of three or more players, as the API names and orders
// them. Its own file because both games' drafts read it (multiwayHandSolve.ts
// for hold'em, ploStandalone.ts for Pot-Limit Omaha) and neither should import
// the other's.

/**
 * Every seat a table of up to nine has, in the order they act after the flop.
 * The API holds a tree's seat labels to this list, distinct and ascending
 * (GameTreeCoordinates.MultiwayOrder). The recorder calls the seat between
 * UTG1 and the lojack MP and the sims call it UTG2; both are in it.
 */
export const MULTIWAY_ORDER: readonly string[] = [
  "SB",
  "BB",
  "UTG",
  "UTG1",
  "UTG2",
  "MP",
  "LJ",
  "HJ",
  "CO",
  "BTN",
];

/** The most seats a hold'em tree of this kind may hold (the engine's own
 *  ceiling). How many the running solver takes is the capabilities response's
 *  to say. */
export const MULTIWAY_MAX_SEATS = 9;

/** The same for Pot-Limit Omaha: four cards a seat, so six seats is what the
 *  engine deals a flop to. */
export const PLO_MULTIWAY_MAX_SEATS = 6;

/** Whether the seats are ones the API will take: three to `max`, each a known
 *  position, in acting order with none twice. */
export function multiwaySeatsValid(positions: readonly string[], max: number = MULTIWAY_MAX_SEATS): boolean {
  if (positions.length < 3 || positions.length > max) return false;
  let before = -1;
  for (const p of positions) {
    const at = MULTIWAY_ORDER.indexOf(p);
    if (at <= before) return false;
    before = at;
  }
  return true;
}
