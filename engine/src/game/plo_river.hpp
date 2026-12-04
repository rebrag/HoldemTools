#pragma once
#include <array>
#include <bit>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <vector>

#include "cards/cards.hpp"
#include "config/schema.hpp"
#include "eval/plo_terminal.hpp"
#include "game/game.hpp"
#include "game/public_tree.hpp"
#include "ranges/plo_universe.hpp"

namespace engine {

// Pot-Limit Omaha, heads-up, from a five-card board (one betting round and a
// showdown) or a four-card one (turn betting, a river card, river betting),
// solved EXACTLY on the vectorized core. No hand is merged with another -
// every four-card hand on the root board keeps its own regret row, strategy
// row and EV, up to 178,365 of them on a river and 194,580 on a turn - and
// the showdown is the exact card-removal sweep in eval/plo_terminal.hpp.
//
// A turn tree is the river tree 48 times over, once per river card, under
// every turn line that sees a river. Each river card has its own showdown
// table over the ROOT universe: a hand holding that card stays in the
// universe, the solver's chance node masks its reach to zero, and the table
// skips it. Folds on the turn are paid against card removal on the four-card
// board (`PloCompat`), which needs no hand strengths.
//
// A flop tree is not offered: 49 x 48 / 2 runouts of the same per-hand state
// is hundreds of gigabytes, which is the sampled core's job with bucketing
// (engine/docs/plo-plan.md).
//
// What it shares with NlhePostflopGame: the tree builder (with `pot_limit`
// set), the utility convention (share of the final pot minus post-root
// commitment, so root EVs sum to the root pot), the compact shared universe
// and the chance-node contract. What it does not have: suit isomorphism, a
// DealGame face, depth limits, a third seat, unequal stacks.
class PloPostflopGame final : public Game {
 public:
  explicit PloPostflopGame(const SolveConfig& config);

  const PublicTree& tree() const override { return tree_; }
  int num_seats() const override { return 2; }
  int num_hands(int) const override { return universe_.size(); }
  const std::vector<float>& initial_range(int seat) const override {
    return ranges_[static_cast<std::size_t>(seat)];
  }
  bool hand_blocks_card(int, int hand, int card) const override {
    return (universe_.masks[static_cast<std::size_t>(hand)] & (1ULL << card)) != 0;
  }
  // Walked at chance nodes only, so the lists are filled for a turn root and
  // left empty for a river one. A river card is in 16,215 of a turn's 194,580
  // hands, one in twelve.
  const std::vector<std::uint32_t>& hands_blocking_card(int, int card) const override {
    return blocking_[static_cast<std::size_t>(card)];
  }
  // The deck minus the board minus both seats' four hole cards: 40 river
  // cards for any pair of hands on a turn board. Which of the 48 undealt
  // cards a given hand rules out is reach masking's business.
  double chance_weight(NodeId id) const override {
    return 1.0 / static_cast<double>(52 - std::popcount(tree_[id].board_mask) - 2 * 4);
  }
  double total_profile_weight() const override { return profile_weight_; }

  void terminal_values(NodeId id, int seat, const std::vector<std::vector<float>>& reach,
                       std::vector<float>& out) const override;

  void compat_weights(int seat, const std::vector<std::vector<float>>& reach,
                      std::vector<float>& out) const override;

  std::vector<std::uint32_t> hand_dictionary(int) const override { return universe_.ids; }

  std::size_t auxiliary_bytes() const override;

  // A PLO terminal is far more than one pass over the hands: fourteen
  // scattered reads or writes per hand per sweep, three sweeps for a
  // showdown. Without this a river tree's few dozen terminals would look
  // like nothing to the fork plan and the solve would run on one thread.
  double visit_cost(NodeId node) const override {
    const Node& n = tree_[node];
    if (n.kind != NodeKind::Terminal) return 1.0;
    return n.terminal_kind == TerminalKind::Showdown ? PloRiverEvaluator::kShowdownVisitCost
                                                     : PloRiverEvaluator::kCompatVisitCost;
  }

  const std::vector<Card>& board() const { return board_; }
  const PloUniverse& universe() const { return universe_; }
  // The showdown table of a five-card board in this tree: the root board of a
  // river tree, the root board plus one river card of a turn tree. Null for a
  // board the tree does not reach.
  const PloRiverEvaluator* evaluator(std::uint64_t board_mask) const;
  // How many five-card boards the tree reaches: 1 on a river, 48 on a turn.
  std::size_t num_river_boards() const { return evaluators_.size(); }

 private:
  // One table per five-card board a terminal sits on, built in parallel, and
  // every terminal resolved to its table once.
  void build_evaluators(int threads);

  PublicTree tree_;
  std::vector<Card> board_;  // the root board, four or five cards
  std::uint64_t board_mask_ = 0;
  PloUniverse universe_;
  std::vector<std::vector<float>> ranges_;  // compact, one per seat
  // Per card, the universe hands holding it; filled only when the tree deals.
  std::array<std::vector<std::uint32_t>, kNumCards> blocking_;
  // Written once before any traversal starts and only read afterwards, like
  // everything else the multithreaded traversal touches.
  std::vector<std::uint64_t> evaluator_boards_;  // ascending, parallel to evaluators_
  std::vector<std::unique_ptr<PloRiverEvaluator>> evaluators_;
  // By dense terminal_index: the terminal's river table, or null for a
  // terminal on the four-card board (a fold on the turn).
  std::vector<const PloRiverEvaluator*> terminal_eval_;
  // Card removal on a four-card root board; null for a river root, whose one
  // evaluator answers the same question.
  std::unique_ptr<PloCompat> root_compat_;
  double profile_weight_ = 0.0;
};

}  // namespace engine
