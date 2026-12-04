#pragma once
#include <array>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

#include "cards/cards.hpp"

namespace engine {

// Pot-Limit Omaha holdings: four hole cards. This is the PLO counterpart of
// cards/combos.hpp and follows the same conventions, one card count up.

inline constexpr int kPloHoleCards = 4;
inline constexpr int kNumPloHands = 270725;  // C(52, 4)

// A four-card holding. Canonical form: c[0] > c[1] > c[2] > c[3] (card codes).
struct PloHand {
  std::array<Card, kPloHoleCards> c;
};

namespace plo_detail {

// C(n, k) for n in [0, 52], k in [0, 4]. Zero where k > n.
inline constexpr std::array<std::array<std::uint32_t, 5>, 53> kChoose = [] {
  std::array<std::array<std::uint32_t, 5>, 53> t{};
  for (std::size_t n = 0; n <= 52; ++n) {
    t[n][0] = 1;
    for (std::size_t k = 1; k <= 4; ++k) {
      t[n][k] = n == 0 ? 0 : t[n - 1][k - 1] + t[n - 1][k];
    }
  }
  return t;
}();

}  // namespace plo_detail

// Canonical 270,725 ordering: hands sorted by their descending card tuple,
// descending. Index 0 = AsAhAdAc, 1 = AsAhAdKs, ... and the last, 270724, is
// the four lowest cards, 2s2h2d2c. Same direction as
// `combo_index`, so a hand's rank among PLO hands reads like a combo's rank
// among hold'em combos. This is the engine's PLO hand order: the artifact's
// PLO hand dictionary stores these indices and every per-hand array in a PLO
// solve is ordered by them.
//
// Closed form (the combinatorial number system, reversed): for cards
// c0 > c1 > c2 > c3,
//   index = C(52,4) - 1 - (C(c0,4) + C(c1,3) + C(c2,2) + C(c3,1)).
// Takes the four cards in descending order.
inline int plo_hand_index_sorted(Card c0, Card c1, Card c2, Card c3) {
  const auto& ch = plo_detail::kChoose;
  const std::uint32_t colex = ch[static_cast<std::size_t>(c0)][4] + ch[static_cast<std::size_t>(c1)][3] +
                              ch[static_cast<std::size_t>(c2)][2] + ch[static_cast<std::size_t>(c3)][1];
  return kNumPloHands - 1 - static_cast<int>(colex);
}

// Sort four distinct cards into canonical (descending) order.
inline PloHand make_plo_hand(Card a, Card b, Card c, Card d) {
  PloHand h{{a, b, c, d}};
  // Five-comparator sorting network, descending.
  auto order = [&h](std::size_t i, std::size_t j) {
    if (h.c[i] < h.c[j]) {
      const Card t = h.c[i];
      h.c[i] = h.c[j];
      h.c[j] = t;
    }
  };
  order(0, 1);
  order(2, 3);
  order(0, 2);
  order(1, 3);
  order(1, 2);
  return h;
}

inline int plo_hand_index(const PloHand& h) {
  return plo_hand_index_sorted(h.c[0], h.c[1], h.c[2], h.c[3]);
}

// Four distinct cards in any order -> canonical index.
inline int plo_hand_index(Card a, Card b, Card c, Card d) {
  return plo_hand_index(make_plo_hand(a, b, c, d));
}

// Every hand in canonical order (about 1 MB, built on first use).
inline const std::vector<PloHand>& canonical_plo_hands() {
  static const std::vector<PloHand> hands = [] {
    std::vector<PloHand> v;
    v.reserve(static_cast<std::size_t>(kNumPloHands));
    for (int a = kNumCards - 1; a >= 3; --a) {
      for (int b = a - 1; b >= 2; --b) {
        for (int c = b - 1; c >= 1; --c) {
          for (int d = c - 1; d >= 0; --d) {
            v.push_back(PloHand{{static_cast<Card>(a), static_cast<Card>(b), static_cast<Card>(c),
                                 static_cast<Card>(d)}});
          }
        }
      }
    }
    return v;
  }();
  return hands;
}

inline std::uint64_t plo_hand_mask(const PloHand& h) {
  return (1ULL << h.c[0]) | (1ULL << h.c[1]) | (1ULL << h.c[2]) | (1ULL << h.c[3]);
}

inline std::uint64_t plo_hand_mask(int index) {
  return plo_hand_mask(canonical_plo_hands()[static_cast<std::size_t>(index)]);
}

// "AdAcTdTc": the four cards in descending card code, so the higher rank
// comes first and, within a rank, s before h before d before c. The same
// convention `combo_to_string` uses for two cards.
inline std::string plo_hand_to_string(const PloHand& h) {
  return card_to_string(h.c[0]) + card_to_string(h.c[1]) + card_to_string(h.c[2]) + card_to_string(h.c[3]);
}

inline std::string plo_hand_to_string(int index) {
  return plo_hand_to_string(canonical_plo_hands()[static_cast<std::size_t>(index)]);
}

}  // namespace engine
