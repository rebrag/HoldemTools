#include "game/plo_river.hpp"

#include <bit>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

#include "cards/plo_hands.hpp"
#include "game/betting_tree.hpp"
#include "ranges/plo_range.hpp"

namespace engine {

PloPostflopGame::PloPostflopGame(const SolveConfig& config) {
  if (config.players.size() != 2) {
    throw std::runtime_error("PLO solves are heads-up in this build; got " +
                             std::to_string(config.players.size()) + " players");
  }
  board_ = parse_cards(config.board);
  if (board_.size() != 5) {
    throw std::runtime_error("PLO solves start on the river in this build (a five-card board); got " +
                             std::to_string(board_.size()) + " board cards");
  }
  const std::uint64_t board_mask = cards_mask(board_);
  if (std::popcount(board_mask) != 5) throw std::runtime_error("the board repeats a card");
  if (config.players[0].stack != config.players[1].stack) {
    // Unequal stacks make the short seat's call a side pot, and the showdown
    // below pays the whole pot to one hand.
    throw std::runtime_error("PLO solves need equal stacks in this build");
  }

  // Parse both ranges over the canonical 270,725 order, mask them against the
  // board, and only then derive the universe - so a hand that survives is one
  // some seat can actually hold here.
  std::vector<std::vector<float>> canonical(2);
  for (std::size_t s = 0; s < 2; ++s) {
    canonical[s] = parse_plo_range(config.players[s].range);
    mask_plo_range_vs_board(canonical[s], board_mask);
    bool any = false;
    for (float w : canonical[s]) {
      if (w > 0.0f) {
        any = true;
        break;
      }
    }
    if (!any) {
      throw std::runtime_error("player " + config.players[s].seat +
                               " has an empty range after board card removal");
    }
  }
  universe_ = PloUniverse::from_ranges(canonical);
  ranges_.resize(2);
  for (std::size_t s = 0; s < 2; ++s) ranges_[s] = universe_.compact(canonical[s]);

  evaluator_ = std::make_unique<PloRiverEvaluator>(board_, universe_.hands);
  profile_weight_ = evaluator_->total_profile_weight_2p(ranges_[0].data(), ranges_[1].data());
  if (profile_weight_ <= 0.0) {
    throw std::runtime_error("the ranges have no card-disjoint combination across both seats");
  }

  PostflopTreeParams params;
  params.pot = config.pot;
  params.num_seats = 2;
  params.effective_stack = config.players[0].stack;
  params.stack[0] = config.players[0].stack;
  params.stack[1] = config.players[1].stack;
  params.board_mask = board_mask;
  params.start_street = Street::River;
  params.preflop_aggressor = config.preflop_aggressor;
  params.pot_limit = true;
  params.flop = config.flop_sizing;
  params.turn = config.turn_sizing;
  params.river = config.river_sizing;
  tree_ = build_postflop_tree(params);
}

std::size_t PloPostflopGame::auxiliary_bytes() const {
  return evaluator_->bytes() + universe_.ids.capacity() * sizeof(std::uint32_t) +
         universe_.hands.capacity() * sizeof(PloHand) +
         universe_.masks.capacity() * sizeof(std::uint64_t) +
         universe_.compact_of_canonical.capacity() * sizeof(std::int32_t) +
         (ranges_[0].capacity() + ranges_[1].capacity()) * sizeof(float);
}

void PloPostflopGame::compat_weights(int seat, const std::vector<std::vector<float>>& reach,
                                     std::vector<float>& out) const {
  out.resize(static_cast<std::size_t>(universe_.size()));
  evaluator_->compat_reach(reach[static_cast<std::size_t>(1 - seat)].data(), out.data());
}

void PloPostflopGame::terminal_values(NodeId id, int seat,
                                      const std::vector<std::vector<float>>& reach,
                                      std::vector<float>& out) const {
  const Node& node = tree_[id];
  const double my_delta = static_cast<double>(node.commit[static_cast<std::size_t>(seat)]);
  const double pot = static_cast<double>(node.pot);
  if (node.terminal_kind == TerminalKind::Fold) {
    // Fold utility depends only on compatibility.
    compat_weights(seat, reach, out);
    const double u = node.fold_winner == seat ? pot - my_delta : -my_delta;
    for (float& v : out) v = static_cast<float>(static_cast<double>(v) * u);
    return;
  }
  if (node.terminal_kind != TerminalKind::Showdown) {
    throw std::runtime_error("PLO river tree holds a terminal that is neither a fold nor a showdown");
  }
  out.resize(static_cast<std::size_t>(universe_.size()));
  evaluator_->showdown_2p(reach[static_cast<std::size_t>(1 - seat)].data(), pot, my_delta, out.data());
}

}  // namespace engine
