#pragma once
#include <cstddef>
#include <cstdint>
#include <vector>

#include "cards/cards.hpp"
#include "cards/plo_hands.hpp"

namespace engine {

// The PLO hands a solve actually has to carry: those with non-zero weight in
// at least one seat's starting range, after root-board removal. The PLO
// counterpart of `HandUniverse` (ranges/universe.hpp), and everything said
// there holds here - it is exact (a hand no seat can hold has zero reach
// everywhere), it is shared across seats, and it is in ascending canonical
// order because the artifact's hand dictionary is documented that way.
//
// The one difference is the id width: 270,725 hands do not fit in 16 bits, so
// ids are u32. At full range on a five-card board the universe is
// C(47,4) = 178,365 hands.
struct PloUniverse {
  std::vector<std::uint32_t> ids;    // canonical PLO hand index, ascending
  std::vector<PloHand> hands;        // canonical_plo_hands()[ids[i]]
  std::vector<std::uint64_t> masks;  // four-card bitmask per compact hand
  // The inverse of `ids`: canonical index -> compact hand, -1 when the hand
  // is outside the universe.
  std::vector<std::int32_t> compact_of_canonical;

  int size() const { return static_cast<int>(ids.size()); }

  // Compact index of the hand {a, b, c, d} (any order), or -1 when no seat's
  // range carries it.
  int compact_index(Card a, Card b, Card c, Card d) const {
    return compact_of_canonical[static_cast<std::size_t>(plo_hand_index(a, b, c, d))];
  }

  static PloUniverse from_ranges(const std::vector<std::vector<float>>& ranges) {
    PloUniverse universe;
    const std::vector<PloHand>& all = canonical_plo_hands();
    universe.compact_of_canonical.assign(static_cast<std::size_t>(kNumPloHands), -1);
    for (std::size_t i = 0; i < static_cast<std::size_t>(kNumPloHands); ++i) {
      bool live = false;
      for (const std::vector<float>& range : ranges) {
        if (range[i] > 0.0f) {
          live = true;
          break;
        }
      }
      if (!live) continue;
      universe.compact_of_canonical[i] = static_cast<std::int32_t>(universe.ids.size());
      universe.ids.push_back(static_cast<std::uint32_t>(i));
      universe.hands.push_back(all[i]);
      universe.masks.push_back(plo_hand_mask(all[i]));
    }
    return universe;
  }

  // Project a canonical-indexed weight vector onto this universe.
  std::vector<float> compact(const std::vector<float>& canonical) const {
    std::vector<float> out(ids.size());
    for (std::size_t h = 0; h < ids.size(); ++h) out[h] = canonical[ids[h]];
    return out;
  }
};

}  // namespace engine
