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

/** From this many players both games' default trees have no raise after a
 *  bet and leave the river unbet (it is checked down). A fourth seat makes the three-way defaults 8 to 14
 *  million decisions where the worker takes 4 million, and a tree that fits
 *  under that with a river bet is still 205 million storage cells, which the
 *  solver's 45 minutes deal four times each where it asks for ten. What it
 *  does deal ten times, measured on the server (2026-12-25), is a flop and a
 *  turn: engine/docs/roadmap.md (M8g, "Four-way flops"). */
export const MULTIWAY_SMALL_TREE_SEATS = 4;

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

/* ---------- the seats of a count (/solver) ---------- */

/** Which seat a table gains first and loses last: the blinds and the button,
 *  then the seats before the button, latest first. */
const SEAT_PREFERENCE: readonly string[] = ["BB", "BTN", "SB", "CO", "HJ", "LJ", "MP", "UTG2", "UTG1", "UTG"];

/**
 * `positions` grown or cut to `count` seats, in acting order. A seat that
 * stays keeps its position; the ones added are the likeliest still free, and
 * the ones dropped the least likely. `choices` is the list a seat's label is
 * taken from, in acting order.
 */
export function seatsForCount(positions: readonly string[], count: number, choices: readonly string[]): string[] {
  const rank = (p: string) => {
    const at = SEAT_PREFERENCE.indexOf(p);
    return at < 0 ? SEAT_PREFERENCE.length : at;
  };
  const seats = [...new Set(positions.filter((p) => choices.includes(p)))];
  const wanted = Math.max(0, Math.min(count, choices.length));
  while (seats.length > wanted) {
    const drop = seats.reduce((worst, p) => (rank(p) >= rank(worst) ? p : worst));
    seats.splice(seats.indexOf(drop), 1);
  }
  const free = choices.filter((p) => !seats.includes(p)).sort((a, b) => rank(a) - rank(b));
  while (seats.length < wanted && free.length > 0) seats.push(free.shift()!);
  return seats.sort((a, b) => choices.indexOf(a) - choices.indexOf(b));
}
