// src/pages/handhistory/players/playerHands.ts
// Which of the user's saved hands involve a given player. The link between a
// hand and a player is Seat.playerId inside the replay payload, so these are
// client-side selections over the one /api/handhistory list, not API queries.
// Two predicates, deliberately separate:
//   - linked: the player sits on a seat of the hand (the Players page's list
//     and its roster counts);
//   - showed cards: that seat also has a recorded hole card (the player
//     editor's "Showdown hands" section, and the Players page's filter toggle).
import { parseReplay, summaryFromRawText } from "../create/replay";
import type { HandHistory } from "../types";

const newestFirst = (a: HandHistory, b: HandHistory) =>
  new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();

/**
 * Every hand that links each player to a seat, keyed by player id, newest
 * first. One pass over the list answers both the roster's "N hands" counts and
 * the selected player's hand list, so the two can never disagree. Reads
 * parseReplay (a cheap JSON decode) rather than the summary: knowing which
 * playerIds a hand links needs no engine fold. A player linked on several
 * seats of one hand is listed once; hands without a replay payload link
 * nobody.
 */
export function indexHandsByPlayer(hands: HandHistory[]): Map<string, HandHistory[]> {
  const byPlayer = new Map<string, HandHistory[]>();
  for (const hand of [...hands].sort(newestFirst)) {
    const seats = parseReplay(hand.rawText)?.state.seats;
    if (!seats) continue;
    const ids = new Set(seats.map((s) => s.playerId).filter(Boolean) as string[]);
    for (const id of ids) {
      const list = byPlayer.get(id);
      if (list) list.push(hand);
      else byPlayer.set(id, [hand]);
    }
  }
  return byPlayer;
}

/**
 * Hands in which `playerId`'s seat has at least one recorded hole card,
 * newest first. This is the same predicate as the hand list's "Showed cards"
 * filter (handFilters.rowMatches), so the editor and the filter agree: a hand
 * that reached showdown but where the player mucked unseen has nothing to
 * show and is left out; a bluff shown after everyone folded is in.
 * summaryFromRawText is LRU-cached, so hands the list already rendered cost
 * nothing here.
 */
export function selectShowdownHands(hands: HandHistory[], playerId: string): HandHistory[] {
  return hands
    .filter((h) =>
      summaryFromRawText(h.rawText)?.seatFacts.some(
        (s) => s.playerId === playerId && s.showedCards
      )
    )
    .sort(newestFirst);
}

/** "Jul 7", or "Jul 7, 2025" once the hand is from another year. */
export function fmtHandDate(iso: string): string {
  const d = new Date(iso);
  const thisYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: thisYear ? undefined : "numeric",
  });
}
