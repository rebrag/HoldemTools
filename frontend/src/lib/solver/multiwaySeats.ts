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

/* ---------- seats picked by hand (/solver) ---------- */

/** Which seat a table gains first and loses last: the blinds and the button,
 *  then the seats before the button, latest first. */
const SEAT_PREFERENCE: readonly string[] = ["BB", "BTN", "SB", "CO", "HJ", "LJ", "MP", "UTG2", "UTG1", "UTG"];

/**
 * `positions` grown or cut to `count` seats, in acting order. A seat that
 * stays keeps its position; the ones added are the likeliest still free, and
 * the ones dropped the least likely. `choices` is the list a seat may be
 * picked from, in acting order.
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

/** The positions seat `index` of `count` may take: any that leaves a position
 *  for each seat before it and each seat after it. */
export const seatChoicesAt = (count: number, index: number, choices: readonly string[]): string[] =>
  choices.slice(index, choices.length - (count - 1 - index));

/**
 * `positions` with seat `index` moved to `position`. The seats stay in acting
 * order: one the move runs into is pushed along, the ones after it forward and
 * the ones before it back. `position` is one of seatChoicesAt's, which is what
 * leaves them room.
 */
export function withSeatAt(
  positions: readonly string[],
  index: number,
  position: string,
  choices: readonly string[]
): string[] {
  const at = positions.map((p) => choices.indexOf(p));
  const to = choices.indexOf(position);
  if (to < 0 || index < 0 || index >= at.length) return [...positions];
  at[index] = to;
  for (let i = index + 1; i < at.length; i++) if (at[i] <= at[i - 1]) at[i] = at[i - 1] + 1;
  for (let i = index - 1; i >= 0; i--) if (at[i] >= at[i + 1]) at[i] = at[i + 1] - 1;
  // Out of room either way: the move was not one of the seat's choices.
  if (at.some((i) => i < 0 || i >= choices.length)) return [...positions];
  return at.map((i) => choices[i]);
}
