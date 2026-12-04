#pragma once
#include <cstdint>
#include <string>

#include <nlohmann/json.hpp>

#include "cards/combos.hpp"
#include "cards/plo_hands.hpp"

namespace engine {

// What an artifact's hand-dictionary ids index, read from
// `metadata.hand_universe`. Every reader that turns an id into text asks
// here, so a new universe is one enumerator and one case rather than a
// `nlhe ? ... : ...` at each call site.
enum class HandUniverseKind {
  Toy,   // ids are 0..H-1 and mean nothing outside the game
  Nlhe,  // canonical 1326 combo indices
  Plo,   // canonical 270,725 four-card hand indices (cards/plo_hands.hpp)
};

inline HandUniverseKind hand_universe_kind(const nlohmann::json& metadata) {
  const std::string name = metadata.value("hand_universe", "");
  if (name == "nlhe_combos_1326") return HandUniverseKind::Nlhe;
  if (name == "plo_hands_270725") return HandUniverseKind::Plo;
  return HandUniverseKind::Toy;
}

// Whether the game is played with real cards (so a dealt card has a name).
inline bool has_cards(HandUniverseKind kind) { return kind != HandUniverseKind::Toy; }

// A dictionary id as the dump shows it: the hand's cards, or the bare id for
// a toy game.
inline nlohmann::json hand_label(HandUniverseKind kind, std::uint32_t id) {
  switch (kind) {
    case HandUniverseKind::Nlhe:
      return combo_to_string(static_cast<int>(id));
    case HandUniverseKind::Plo:
      return plo_hand_to_string(static_cast<int>(id));
    case HandUniverseKind::Toy:
      break;
  }
  return id;
}

// The cards a dictionary id holds, as a 52-bit mask (bit = card code). Zero
// for a toy game, whose hands are not cards.
inline std::uint64_t hand_mask(HandUniverseKind kind, std::uint32_t id) {
  switch (kind) {
    case HandUniverseKind::Nlhe:
      return combo_mask(static_cast<int>(id));
    case HandUniverseKind::Plo:
      return plo_hand_mask(static_cast<int>(id));
    case HandUniverseKind::Toy:
      break;
  }
  return 0;
}

}  // namespace engine
