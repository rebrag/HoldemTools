#pragma once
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

// Pot-Limit Omaha, heads-up, from a five-card board: one betting round and a
// showdown, solved EXACTLY on the vectorized core. No hand is merged with
// another - every one of the up to 178,365 four-card hands on the board keeps
// its own regret row, strategy row and EV - and the showdown is the exact
// card-removal sweep in eval/plo_terminal.hpp.
//
// This is the first PLO game and deliberately the smallest one that is a
// whole solve: the river has no chance nodes, so nothing here needs the two
// `Game` members that are still sixteen bits wide (`hands_blocking_card` and
// `IsoRef::map`, both read only at chance nodes). A PLO turn or flop tree is
// a different class with a per-runout evaluator table, and on the flop it is
// the sampled core's job (engine/docs/plo-plan.md).
//
// What it shares with NlhePostflopGame: the tree builder (with `pot_limit`
// set), the utility convention (share of the final pot minus post-root
// commitment, so root EVs sum to the root pot), and the compact shared
// universe. What it does not have: suit isomorphism, a DealGame face, depth
// limits, a third seat, unequal stacks.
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
  // Empty on purpose: this list is walked at chance nodes only and a river
  // tree has none. Its sixteen-bit entries could not name a PLO hand, which
  // is why the constructor refuses any board that would put a chance node in
  // the tree.
  const std::vector<std::uint16_t>& hands_blocking_card(int, int) const override {
    return no_hands_;
  }
  // The deck minus the board minus both seats' four hole cards. Unused on a
  // river tree; stated so the formula is here when a turn tree arrives.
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
  const PloRiverEvaluator& evaluator() const { return *evaluator_; }

 private:
  PublicTree tree_;
  std::vector<Card> board_;
  PloUniverse universe_;
  std::vector<std::vector<float>> ranges_;  // compact, one per seat
  std::unique_ptr<PloRiverEvaluator> evaluator_;
  double profile_weight_ = 0.0;
  std::vector<std::uint16_t> no_hands_;
};

}  // namespace engine
