// One geometry for the line strips: the preflop Line and the postflop
// PostflopLine on /solutions, and PloLine on /solutions/plo.
//
// The cards used to size themselves from their content, so a seat with four
// options made the whole strip taller than a seat with two and the header
// jumped as you walked the tree. Every card is now a fixed box: the option
// list scrolls inside it instead of growing it, and the strip's height is the
// same at every node of every sim.
//
// PostflopLine renders preflop cards of its own, so the files have to agree on
// the preflop width - hence one module rather than three sets of literals.
//
// Two sizes, split at Tailwind's `sm`. From there a card is read at arm's
// length on a wide strip, so its text is 13px and it holds a header and five
// rows. A phone has neither the width nor the height to spare: the text is
// 11px, a card holds four rows, and it is as narrow as its longest ordinary
// label allows, because every card that fits is a decision the reader does
// not have to scroll back to.

/** The one card height, every strip. From sm it fits a header plus five
 *  option rows; a phone gets a shorter card (header plus four rows at the
 *  tighter phone row padding below), since the strip is the one block of
 *  chrome between the navbar and the study and every row it takes comes off
 *  the matrix. Seats with more options scroll inside the card. */
export const LINE_CARD_H = "h-[5.5rem] sm:h-[8.25rem]";

/** Card padding: the phone trims the vertical half so the shorter card
 *  still holds four rows. */
export const LINE_CARD_PAD = "px-1.5 py-0.5 sm:px-2 sm:py-1";

/** Option row padding, same idea. */
export const LINE_OPTION_PAD = "px-1 py-0 sm:py-0.5";

/** Seat cards: "Raise 2.5", "Allin 80". */
export const LINE_CARD_W_PREFLOP = "w-[4.75rem] sm:w-[6.75rem]";

/** Postflop decision cards. Wider than the preflop ones because their rows
 *  carry both halves of a size: "Raise to 525.2" is 87px at the option font
 *  and its "(180%)" another 38px. A phone's card holds "Bet 6.4 (75%)" whole
 *  and clips a longer label, whose title has it in full. */
export const LINE_CARD_W_POSTFLOP = "w-[7rem] sm:w-[10.25rem]";

/** A card's heading (the seat, or the street) and the number beside it (a
 *  stack, or a pot). */
export const LINE_HEADER_TEXT = "text-[0.6875rem] sm:text-[0.8125rem]";
export const LINE_AMOUNT_TEXT = "text-[0.625rem] sm:text-[0.75rem]";

/** Option row text. Board tiles keep their own sizes. */
export const LINE_OPTION_TEXT = "text-[0.6875rem] sm:text-[0.8125rem]";

/** The percent beside a bet's amount: secondary to the label, so a size down
 *  and dimmer - and narrow enough to leave the label room to be read whole. */
export const LINE_PCT_TEXT = "text-[0.5625rem] sm:text-[0.6875rem]";

/** A board card on the strip: as wide as the taller card lets it be. */
export const LINE_BOARD_CARD_W = "clamp(20px, 3.6vw, 34px)";

/** The option list inside a card: takes the leftover height and scrolls,
 *  rather than pushing the card taller. */
export const LINE_OPTIONS_COL =
  "flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto no-scrollbar";
