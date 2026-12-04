#include "game/plo_river.hpp"

#include <algorithm>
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
#include "util/parallel.hpp"

namespace engine {

PloPostflopGame::PloPostflopGame(const SolveConfig& config) {
  if (config.players.size() != 2) {
    throw std::runtime_error("PLO solves are heads-up in this build; got " +
                             std::to_string(config.players.size()) + " players");
  }
  board_ = parse_cards(config.board);
  if (board_.size() != 4 && board_.size() != 5) {
    throw std::runtime_error("PLO solves start on the turn or the river in this build (a four- "
                             "or five-card board); got " +
                             std::to_string(board_.size()) + " board cards");
  }
  board_mask_ = cards_mask(board_);
  if (static_cast<std::size_t>(std::popcount(board_mask_)) != board_.size()) {
    throw std::runtime_error("the board repeats a card");
  }
  if (config.players[0].stack != config.players[1].stack) {
    // Unequal stacks make the short seat's call a side pot, and the showdown
    // below pays the whole pot to one hand.
    throw std::runtime_error("PLO solves need equal stacks in this build");
  }
  const bool deals = board_.size() == 4;

  // Parse both ranges over the canonical 270,725 order, mask them against the
  // board, and only then derive the universe - so a hand that survives is one
  // some seat can actually hold here.
  std::vector<std::vector<float>> canonical(2);
  for (std::size_t s = 0; s < 2; ++s) {
    canonical[s] = parse_plo_range(config.players[s].range);
    mask_plo_range_vs_board(canonical[s], board_mask_);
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

  PostflopTreeParams params;
  params.pot = config.pot;
  params.num_seats = 2;
  params.effective_stack = config.players[0].stack;
  params.stack[0] = config.players[0].stack;
  params.stack[1] = config.players[1].stack;
  params.board_mask = board_mask_;
  params.start_street = deals ? Street::Turn : Street::River;
  params.preflop_aggressor = config.preflop_aggressor;
  params.pot_limit = true;
  params.flop = config.flop_sizing;
  params.turn = config.turn_sizing;
  params.river = config.river_sizing;
  tree_ = build_postflop_tree(params);

  build_evaluators(config.threads);

  if (deals) {
    root_compat_ = std::make_unique<PloCompat>(board_mask_, universe_.hands);
    const std::uint32_t hands = static_cast<std::uint32_t>(universe_.size());
    for (std::uint32_t h = 0; h < hands; ++h) {
      for (Card c : universe_.hands[h].c) blocking_[static_cast<std::size_t>(c)].push_back(h);
    }
    profile_weight_ = root_compat_->total_profile_weight_2p(ranges_[0].data(), ranges_[1].data());
  } else {
    if (evaluators_.size() != 1) {
      throw std::logic_error("a PLO river tree must reach exactly one board");
    }
    profile_weight_ = evaluators_[0]->total_profile_weight_2p(ranges_[0].data(), ranges_[1].data());
  }
  if (profile_weight_ <= 0.0) {
    throw std::runtime_error("the ranges have no card-disjoint combination across both seats");
  }
}

void PloPostflopGame::build_evaluators(int threads) {
  // The boards first, serially, so the list is fixed before any thread fills
  // a slot of it.
  for (const Node& n : tree_.nodes) {
    if (n.kind != NodeKind::Terminal || std::popcount(n.board_mask) != 5) continue;
    evaluator_boards_.push_back(n.board_mask);
  }
  std::sort(evaluator_boards_.begin(), evaluator_boards_.end());
  evaluator_boards_.erase(std::unique(evaluator_boards_.begin(), evaluator_boards_.end()),
                          evaluator_boards_.end());
  evaluators_.resize(evaluator_boards_.size());

  ThreadPool pool(resolve_thread_count(threads));
  pool.parallel_for(static_cast<int>(evaluators_.size()), [&](int i) {
    const std::size_t at = static_cast<std::size_t>(i);
    // The root board in the order it was given, then whatever was dealt: the
    // table depends on the set of cards alone.
    std::vector<Card> cards = board_;
    for (int c = 0; c < kNumCards; ++c) {
      const std::uint64_t bit = 1ULL << c;
      if ((evaluator_boards_[at] & bit) && !(board_mask_ & bit)) cards.push_back(static_cast<Card>(c));
    }
    evaluators_[at] = std::make_unique<PloRiverEvaluator>(cards, universe_.hands);
  });

  terminal_eval_.assign(tree_.num_terminal_nodes, nullptr);
  for (const Node& n : tree_.nodes) {
    if (n.kind != NodeKind::Terminal) continue;
    terminal_eval_[n.terminal_index] = evaluator(n.board_mask);
  }
}

const PloRiverEvaluator* PloPostflopGame::evaluator(std::uint64_t board_mask) const {
  const auto it = std::lower_bound(evaluator_boards_.begin(), evaluator_boards_.end(), board_mask);
  if (it == evaluator_boards_.end() || *it != board_mask) return nullptr;
  return evaluators_[static_cast<std::size_t>(it - evaluator_boards_.begin())].get();
}

std::size_t PloPostflopGame::auxiliary_bytes() const {
  std::size_t bytes = universe_.ids.capacity() * sizeof(std::uint32_t) +
                      universe_.hands.capacity() * sizeof(PloHand) +
                      universe_.masks.capacity() * sizeof(std::uint64_t) +
                      universe_.compact_of_canonical.capacity() * sizeof(std::int32_t) +
                      (ranges_[0].capacity() + ranges_[1].capacity()) * sizeof(float) +
                      evaluator_boards_.capacity() * sizeof(std::uint64_t) +
                      terminal_eval_.capacity() * sizeof(const PloRiverEvaluator*);
  for (const auto& e : evaluators_) bytes += e->bytes();
  if (root_compat_) bytes += root_compat_->bytes();
  for (const auto& list : blocking_) bytes += list.capacity() * sizeof(std::uint32_t);
  return bytes;
}

void PloPostflopGame::compat_weights(int seat, const std::vector<std::vector<float>>& reach,
                                     std::vector<float>& out) const {
  out.resize(static_cast<std::size_t>(universe_.size()));
  const float* opp = reach[static_cast<std::size_t>(1 - seat)].data();
  if (root_compat_) root_compat_->compat_reach(opp, out.data());
  else evaluators_[0]->compat_reach(opp, out.data());
}

void PloPostflopGame::terminal_values(NodeId id, int seat,
                                      const std::vector<std::vector<float>>& reach,
                                      std::vector<float>& out) const {
  const Node& node = tree_[id];
  const double my_delta = static_cast<double>(node.commit[static_cast<std::size_t>(seat)]);
  const double pot = static_cast<double>(node.pot);
  const float* opp = reach[static_cast<std::size_t>(1 - seat)].data();
  const PloRiverEvaluator* eval = terminal_eval_[node.terminal_index];
  out.resize(static_cast<std::size_t>(universe_.size()));
  if (node.terminal_kind == TerminalKind::Fold) {
    // Fold utility depends only on compatibility: on the river, against that
    // river's board (which also zeroes the hands holding the river card); on
    // the turn, against the four-card board.
    if (eval != nullptr) eval->compat_reach(opp, out.data());
    else root_compat_->compat_reach(opp, out.data());
    const double u = node.fold_winner == seat ? pot - my_delta : -my_delta;
    for (float& v : out) v = static_cast<float>(static_cast<double>(v) * u);
    return;
  }
  if (node.terminal_kind != TerminalKind::Showdown || eval == nullptr) {
    throw std::runtime_error("PLO tree holds a terminal that is neither a fold nor a showdown "
                             "on a five-card board");
  }
  eval->showdown_2p(opp, pot, my_delta, out.data());
}

}  // namespace engine
