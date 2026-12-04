#pragma once
#include <array>
#include <cstddef>
#include <cstdint>
#include <stdexcept>
#include <vector>

#include "cards/cards.hpp"
#include "cards/combos.hpp"
#include "cards/plo_hands.hpp"
#include "eval/hand_eval.hpp"

namespace engine {

// Omaha showdown strength on a complete five-card board.
//
// The rule that makes Omaha a different game from hold'em: a hand is EXACTLY
// two hole cards plus EXACTLY three board cards. Four hearts on the board and
// one heart in the hand is not a flush, and a board that already holds a
// straight does not play.
//
// That rule is also what keeps this cheap. The best five cards a holding can
// make is the maximum over its six hole-card pairs of "the best hand this
// pair makes with three board cards", and that inner quantity depends on the
// pair alone. So it is computed once per pair per board - 1,326 pairs times
// ten board triples - and a four-card hand is six table reads.
//
// Values are `evaluate7` encodings (larger is better), so PLO and hold'em
// strengths are on one scale.
struct PloBoardStrength {
  // Indexed by `combo_index`. Zero for a pair that shares a card with the
  // board; no legal hand reads those entries.
  std::array<std::uint32_t, kNumCombos> pair_best{};

  explicit PloBoardStrength(const std::vector<Card>& board) {
    if (board.size() != 5) throw std::runtime_error("PLO showdown strength needs a five-card board");
    const std::uint64_t board_mask = cards_mask(board);
    Card five[5];
    for (int hi = kNumCards - 1; hi >= 1; --hi) {
      if (board_mask & (1ULL << hi)) continue;
      for (int lo = hi - 1; lo >= 0; --lo) {
        if (board_mask & (1ULL << lo)) continue;
        five[0] = static_cast<Card>(hi);
        five[1] = static_cast<Card>(lo);
        std::uint32_t best = 0;
        for (std::size_t i = 0; i < 3; ++i) {
          for (std::size_t j = i + 1; j < 4; ++j) {
            for (std::size_t k = j + 1; k < 5; ++k) {
              five[2] = board[i];
              five[3] = board[j];
              five[4] = board[k];
              const std::uint32_t s = evaluate7(five, 5);
              if (s > best) best = s;
            }
          }
        }
        pair_best[static_cast<std::size_t>(combo_index(five[0], five[1]))] = best;
      }
    }
  }

  // Strength of a four-card hand that shares no card with the board.
  std::uint32_t strength(const PloHand& h) const {
    std::uint32_t best = 0;
    for (std::size_t i = 0; i < 3; ++i) {
      for (std::size_t j = i + 1; j < 4; ++j) {
        const std::uint32_t s = pair_best[static_cast<std::size_t>(combo_index(h.c[i], h.c[j]))];
        if (s > best) best = s;
      }
    }
    return best;
  }
};

}  // namespace engine
