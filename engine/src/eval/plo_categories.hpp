#pragma once
#include <algorithm>
#include <bit>
#include <cstdint>
#include <vector>

#include "cards/cards.hpp"

namespace engine {

// What a four-card Omaha hand IS on a board, in the words a player uses: the
// made hand (a set, two pair, top pair ...) and, before the river, what it is
// drawing to. `engine spot` groups a range by these for its range report; the
// solver itself never asks.
//
// The made hand is the best five cards from exactly two of the hand's and
// three of the board's, named by what the HAND adds to it:
//
// - a pair the board holds by itself is nobody's pair. KK on Q77 is an over
//   pair, AQ there is top pair, and a hand that pairs nothing is high card,
//   though the five cards each of them plays hold the board's sevens;
// - three of a kind is a `Set` with a pocket pair and `Trips` with one card
//   to a paired board; three the board holds by itself is high card.
//
// Straights and flushes always take two cards of the hand, so they need no
// such rule. Draws are counted the same exact way, two from the hand: a
// flush draw is two of a suit the board has exactly two of, and a straight
// draw is counted in the cards still unseen that complete a straight.
enum class PloMade : std::uint8_t {
  HighCard,
  Pair,
  TwoPair,
  Trips,
  Set,
  Straight,
  Flush,
  FullHouse,
  Quads,
  StraightFlush,
};

enum class PloMadeKind : std::uint8_t {
  None,
  // Pair: where its rank stands among the board's ranks.
  OverPair,
  TopPair,
  MiddlePair,
  BottomPair,
  UnderPair,
  // TwoPair: both pairs are the hand's.
  TopTwoPair,          // the board's two highest ranks
  TwoPairWithTopPair,  // the board's highest and a lower one
  OtherTwoPair,
  // Set: the rank among the board's.
  TopSet,
  MiddleSet,
  BottomSet,
  // Straight: the highest straight any two cards make on this board, the
  // second highest, or a lower one.
  NutStraight,
  SecondNutStraight,
  OtherStraight,
  // Flush: holding the highest card of the suit that is not on the board, the
  // second highest (and not the highest), or neither.
  NutFlush,
  SecondNutFlush,
  OtherFlush,
};

// By the unseen cards that complete a straight: nine or more is a wrap (only
// four-card hands have one), five to eight is open-ended (a double gutshot
// counts here, it is the same eight cards), one to four a gutshot.
enum class PloStraightDraw : std::uint8_t { None, Gutshot, OpenEnded, Wrap };
// A flush draw is named like a flush: by the best card of the suit the hand
// holds, among the cards of it that are not on the board.
enum class PloFlushDraw : std::uint8_t { None, FlushDraw, SecondNutFlushDraw, NutFlushDraw };

struct PloHandClass {
  PloMade made = PloMade::HighCard;
  PloMadeKind kind = PloMadeKind::None;
  // Both None on a five-card board, and each None for a hand that already
  // holds what it would be drawing to (a flush or better has no flush draw,
  // a straight or better no straight draw).
  PloStraightDraw straight_draw = PloStraightDraw::None;
  PloFlushDraw flush_draw = PloFlushDraw::None;
  int straight_outs = 0;  // the unseen cards behind `straight_draw`

  // The finer words the hand search (`engine spot --response range`) knows.
  bool royal = false;  // a straight flush to the ace
  // Every card that completes the straight draw makes the best straight
  // there is on the board it lands on.
  bool nut_straight_draw = false;
  // Two flush draws at once (a turn with two suits of two).
  bool double_flush_draw = false;
  // A flush draw with a card to come that makes it a straight flush.
  bool straight_flush_draw = false;
  // Flop only: two of a suit the board has exactly one of, counted by suit,
  // and whether one of them holds the best card of its suit.
  int backdoor_flush_draws = 0;
  bool backdoor_nut_flush_draw = false;
  // Exactly one card of a suit the board has two of: it blocks the flush
  // draw without holding it.
  bool flush_draw_blocker = false;
};

// One board's classifier: what the board is, worked out once, then a hand at
// a time. A hand is a 52-bit mask of four cards sharing none with the board.
class PloBoardClassifier {
 public:
  explicit PloBoardClassifier(const std::vector<Card>& board) {
    for (Card c : board) {
      const int r = card_rank(c), s = card_suit(c);
      ++rank_count_[r];
      ++suit_count_[s];
      rank_mask_ |= 1u << r;
      suit_ranks_[s] |= 1u << r;
    }
    cards_ = static_cast<int>(board.size());
    for (int r = 12; r >= 0; --r) {
      if (!rank_count_[r]) continue;
      if (top_ < 0) top_ = r;
      else if (second_ < 0) second_ = r;
      bottom_ = r;
      if (rank_count_[r] >= 2) paired_ = true;
    }
    nut_straight_ = best_straight(rank_mask_, 0);
    second_straight_ = best_straight(rank_mask_, 1);
  }

  PloHandClass classify(std::uint64_t hand) const {
    int hole_count[13] = {};
    int hole_suits[4] = {};
    std::uint32_t hole_mask = 0;
    std::uint32_t hole_suit_ranks[4] = {};
    for (std::uint64_t left = hand; left; left &= left - 1) {
      const int c = std::countr_zero(left);
      const int r = c / 4, s = c % 4;
      ++hole_count[r];
      ++hole_suits[s];
      hole_mask |= 1u << r;
      hole_suit_ranks[s] |= 1u << r;
    }

    PloHandClass out;
    made(hole_count, hole_suits, hole_mask, hole_suit_ranks, out);
    if (cards_ < 5) draws(hole_count, hole_suits, hole_mask, hole_suit_ranks, out);
    return out;
  }

 private:
  // The five ranks of the straight whose top card is `top`; top 3 is the
  // wheel, A-2-3-4-5.
  static std::uint32_t window(int top) {
    return top == 3 ? 0x100Fu : 0x1Fu << (top - 4);
  }

  // The best straight two cards of `hole` make with three of `board`, as its
  // top rank, or -1. Two of the hand's ranks and three of the board's must
  // cover the window, so the hand has to hold every rank the board lacks and
  // two ranks of the window in all.
  static int straight_top(std::uint32_t hole, std::uint32_t board) {
    for (int top = 12; top >= 3; --top) {
      const std::uint32_t w = window(top);
      const std::uint32_t missing = w & ~board;
      if (std::popcount(missing) > 2 || (missing & ~hole) != 0) continue;
      if (std::popcount(hole & w) >= 2) return top;
    }
    return -1;
  }

  static int highest(std::uint32_t mask) { return mask ? 31 - std::countl_zero(mask) : -1; }

  // The top rank of the best straight two cards can make on a board of these
  // ranks (`skip` 0), or of the next best (`skip` 1), or -1.
  static int best_straight(std::uint32_t board, int skip) {
    for (int top = 12; top >= 3; --top) {
      if (std::popcount(window(top) & ~board) > 2) continue;
      if (skip-- == 0) return top;
    }
    return -1;
  }

  // Where the hand's best card of a suit stands among the cards of that suit
  // not on the board: 0 the highest, 1 the second highest, 2 anything lower.
  int suit_standing(std::uint32_t hole_ranks, int suit) const {
    const std::uint32_t unseen = 0x1FFFu & ~suit_ranks_[suit];
    const int best = highest(hole_ranks);
    const int nut = highest(unseen);
    if (best == nut) return 0;
    return best == highest(unseen & ~(1u << nut)) ? 1 : 2;
  }

  PloMadeKind pair_kind(int rank) const {
    if (rank > top_) return PloMadeKind::OverPair;
    if (rank == top_) return PloMadeKind::TopPair;
    if (rank < bottom_) return PloMadeKind::UnderPair;
    if (rank == bottom_) return PloMadeKind::BottomPair;
    return PloMadeKind::MiddlePair;
  }

  void made(const int hole_count[13], const int hole_suits[4], std::uint32_t hole_mask,
            const std::uint32_t hole_suit_ranks[4], PloHandClass& out) const {
    // Flushes: at most one suit can have three cards on a board of five.
    int flush_suit = -1;
    for (int s = 0; s < 4; ++s) {
      if (hole_suits[s] >= 2 && suit_count_[s] >= 3) flush_suit = s;
    }
    if (flush_suit >= 0) {
      const int top = straight_top(hole_suit_ranks[flush_suit], suit_ranks_[flush_suit]);
      if (top >= 0) {
        out.made = PloMade::StraightFlush;
        out.royal = top == 12;
        return;
      }
    }

    if (paired_) {
      // Quads: a pocket pair on its pair, or one card on the board's three.
      for (int r = 12; r >= 0; --r) {
        if ((hole_count[r] >= 2 && rank_count_[r] >= 2) || (hole_count[r] >= 1 && rank_count_[r] >= 3)) {
          out.made = PloMade::Quads;
          return;
        }
      }
      // A full house, three of `t` over two of `p`, from two cards and three:
      // tt + t,p,p / t,p + t,t,p or t,p + t,p,p / pp + t,t,t.
      for (int t = 12; t >= 0; --t) {
        for (int p = 12; p >= 0; --p) {
          if (p == t) continue;
          const bool full =
              (hole_count[t] >= 2 && rank_count_[t] >= 1 && rank_count_[p] >= 2) ||
              (hole_count[t] >= 1 && hole_count[p] >= 1 && rank_count_[t] >= 2 && rank_count_[p] >= 1) ||
              (hole_count[t] >= 1 && hole_count[p] >= 1 && rank_count_[t] >= 1 && rank_count_[p] >= 2) ||
              (hole_count[p] >= 2 && rank_count_[t] >= 3);
          if (full) {
            out.made = PloMade::FullHouse;
            return;
          }
        }
      }
    }

    if (flush_suit >= 0) {
      const int standing = suit_standing(hole_suit_ranks[flush_suit], flush_suit);
      out.made = PloMade::Flush;
      out.kind = standing == 0 ? PloMadeKind::NutFlush
                 : standing == 1 ? PloMadeKind::SecondNutFlush
                                 : PloMadeKind::OtherFlush;
      return;
    }

    const int straight = straight_top(hole_mask, rank_mask_);
    if (straight >= 0) {
      out.made = PloMade::Straight;
      out.kind = straight == nut_straight_ ? PloMadeKind::NutStraight
                 : straight == second_straight_ ? PloMadeKind::SecondNutStraight
                                                : PloMadeKind::OtherStraight;
      return;
    }

    // Three of a kind the hand is part of. A pocket pair on a pair, or one
    // card on three, was quads above.
    for (int r = 12; r >= 0; --r) {
      if (hole_count[r] >= 2 && rank_count_[r] >= 1) {
        out.made = PloMade::Set;
        out.kind = r == top_ ? PloMadeKind::TopSet
                   : r == bottom_ ? PloMadeKind::BottomSet
                                  : PloMadeKind::MiddleSet;
        return;
      }
      if (hole_count[r] >= 1 && rank_count_[r] >= 2) {
        out.made = PloMade::Trips;
        return;
      }
    }

    // Pairs. The hand's own: a card that pairs a board card (`with_board`),
    // or a pocket pair. Two pair takes two cards of the hand, so it is two
    // board pairings, or ONE of the hand's pairs beside a pair of the board's
    // - and in that second case the hand has made one pair, which is what it
    // is called. The best five cards decide which case it is: 7-2 on Q-7-7-2
    // has trips, and Q-2 there plays queens and sevens, top pair.
    int with_board[2] = {-1, -1};
    int pocket = -1;
    for (int r = 12; r >= 0; --r) {
      if (hole_count[r] == 1 && rank_count_[r] == 1) {
        if (with_board[0] < 0) with_board[0] = r;
        else if (with_board[1] < 0) with_board[1] = r;
      }
      if (hole_count[r] >= 2 && rank_count_[r] == 0 && pocket < 0) pocket = r;
    }
    int board_pair = -1;
    for (int r = 12; r >= 0 && board_pair < 0; --r) {
      if (rank_count_[r] >= 2 && hole_count[r] == 0) board_pair = r;
    }
    const int own = std::max(with_board[0], pocket);  // the hand's best single pair
    // The two pairs it could play, as (high, low) pairs of ranks.
    const int both_hi = with_board[1] >= 0 ? with_board[0] : -1;
    const int both_lo = with_board[1];
    const int mixed_hi = own >= 0 && board_pair >= 0 ? std::max(own, board_pair) : -1;
    const int mixed_lo = own >= 0 && board_pair >= 0 ? std::min(own, board_pair) : -1;
    const bool both_wins =
        both_hi >= 0 && (both_hi > mixed_hi || (both_hi == mixed_hi && both_lo >= mixed_lo));
    if (both_wins) {
      out.made = PloMade::TwoPair;
      out.kind = both_hi == top_ && both_lo == second_ ? PloMadeKind::TopTwoPair
                 : both_hi == top_ ? PloMadeKind::TwoPairWithTopPair
                                   : PloMadeKind::OtherTwoPair;
      return;
    }
    if (own >= 0) {
      out.made = PloMade::Pair;
      out.kind = pair_kind(own);
    }
  }

  void draws(const int hole_count[13], const int hole_suits[4], std::uint32_t hole_mask,
             const std::uint32_t hole_suit_ranks[4], PloHandClass& out) const {
    int flush_draws = 0;
    if (out.made < PloMade::Flush) {
      for (int s = 0; s < 4; ++s) {
        if (hole_suits[s] < 2 || suit_count_[s] != 2) continue;
        ++flush_draws;
        const int standing = suit_standing(hole_suit_ranks[s], s);
        out.flush_draw = std::max(out.flush_draw, standing == 0   ? PloFlushDraw::NutFlushDraw
                                                  : standing == 1 ? PloFlushDraw::SecondNutFlushDraw
                                                                  : PloFlushDraw::FlushDraw);
        // A card of the suit that is nowhere yet and makes two of the hand's
        // and three of the board's a straight flush.
        const std::uint32_t open = 0x1FFFu & ~suit_ranks_[s] & ~hole_suit_ranks[s];
        for (int r = 0; r < 13 && !out.straight_flush_draw; ++r) {
          if ((open & (1u << r)) && straight_top(hole_suit_ranks[s], suit_ranks_[s] | (1u << r)) >= 0) {
            out.straight_flush_draw = true;
          }
        }
      }
    }
    out.double_flush_draw = flush_draws >= 2;
    for (int s = 0; s < 4; ++s) {
      if (suit_count_[s] == 2 && hole_suits[s] == 1) out.flush_draw_blocker = true;
      if (cards_ == 3 && suit_count_[s] == 1 && hole_suits[s] >= 2) {
        ++out.backdoor_flush_draws;
        if (suit_standing(hole_suit_ranks[s], s) == 0) out.backdoor_nut_flush_draw = true;
      }
    }
    if (out.made < PloMade::Straight) {
      int outs = 0;
      bool all_nut = true;
      for (int r = 0; r < 13; ++r) {
        const int unseen = 4 - hole_count[r] - rank_count_[r];
        if (unseen <= 0 || (rank_mask_ & (1u << r))) continue;  // a rank already there changes nothing
        const std::uint32_t then = rank_mask_ | (1u << r);
        const int top = straight_top(hole_mask, then);
        if (top < 0) continue;
        outs += unseen;
        all_nut = all_nut && top == best_straight(then, 0);
      }
      out.nut_straight_draw = outs > 0 && all_nut;
      out.straight_outs = outs;
      out.straight_draw = outs >= 9   ? PloStraightDraw::Wrap
                          : outs >= 5 ? PloStraightDraw::OpenEnded
                          : outs >= 1 ? PloStraightDraw::Gutshot
                                      : PloStraightDraw::None;
    }
  }

  int cards_ = 0;
  int rank_count_[13] = {};
  int suit_count_[4] = {};
  std::uint32_t rank_mask_ = 0;
  std::uint32_t suit_ranks_[4] = {};
  int top_ = -1, second_ = -1, bottom_ = -1;  // the board's highest, second and lowest ranks
  bool paired_ = false;
  int nut_straight_ = -1;
  int second_straight_ = -1;
};

}  // namespace engine
