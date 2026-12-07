#pragma once
#include <cstddef>
#include <cstdint>
#include <vector>


#include "game/public_tree.hpp"

namespace engine {

// The interface the vectorized solver runs against. A Game owns a public
// tree plus, per seat, a universe of private hands. All solver work is
// per-hand-vectorized: reach probabilities, counterfactual values, regrets
// and strategies are flat arrays over a seat's hand universe. Never add a
// per-(node, hand) recursive walk on top of this - one traversal computes
// every hand at once.
class Game {
 public:
  virtual ~Game() = default;

  virtual const PublicTree& tree() const = 0;
  virtual int num_seats() const = 0;

  // Whether terminal_values() / compat_weights() exist for this game at all.
  // False means the VECTORIZED contract is unavailable rather than merely
  // approximate - multiway postflop past three seats, where the showdown
  // sweep's inclusion-exclusion grows as 52^(N-2) - so the best response and
  // the per-hand EV export skip rather than call and throw. The strategy
  // itself is unaffected: the sampled core needs none of this surface.
  virtual bool vectorized_terminals() const { return true; }

  // Size of seat's private-hand universe (e.g. 1326 for hold'em, 3 for Kuhn).
  virtual int num_hands(int seat) const = 0;

  // Initial range (reach weights at the root), length num_hands(seat).
  // Not required to sum to 1; blocked-vs-board hands must already be 0.
  virtual const std::vector<float>& initial_range(int seat) const = 0;

  // Does this hand contain the given dealt card (chance-node blocking)?
  virtual bool hand_blocks_card(int seat, int hand, int card) const = 0;

  // The same question asked the other way round: which of a seat's hands
  // contain `card`, as hand indices. Only a handful of hands can, so chance
  // nodes walk this list instead of testing every hand - and what is left
  // over is a straight contiguous loop the compiler can vectorize.
  // Thirty-two bits because a Pot-Limit Omaha universe runs to 194,580 hands
  // on a turn board; a hold'em list holds the same indices it always did.
  virtual const std::vector<std::uint32_t>& hands_blocking_card(int seat, int card) const = 0;

  // Probability weight of each child card at a chance node, from public
  // information only (card removal vs. private hands is handled by reach
  // zeroing + hand_blocks_card). Typically 1 / (deck - public - all private).
  virtual double chance_weight(NodeId node) const = 0;

  // Total weight of compatible hand profiles: sum over all card-disjoint
  // hand combinations of the product of every seat's initial range weight.
  // Normalizes counterfactual sums into chip-denominated EVs.
  virtual double total_profile_weight() const = 0;

  // Counterfactual values at a terminal for `seat`: out[h] = sum over the
  // other seats' compatible hand profiles, weighted by their reach vectors,
  // of seat's utility. Utility convention: share of the final pot minus
  // chips this seat committed after the root (so root EVs across seats sum
  // to the root pot). `reach` holds one vector per seat (own entry unused).
  virtual void terminal_values(NodeId node, int seat,
                               const std::vector<std::vector<float>>& reach,
                               std::vector<float>& out) const = 0;

  // A fold and a showdown that are siblings below the hero's OWN decision -
  // the two terminal children of a heads-up node where `seat` faces a bet -
  // valued together, for a game whose terminals share work: both face the
  // same opponent reach, `opp`, and a PLO river's fold is the showdown
  // sweep's last pass. Writes exactly what terminal_values() would write for
  // each, bit for bit: a way to do less work, never a different number.
  // Returns false, having written nothing, when the game has no shared path
  // for the pair; the caller then values them one at a time. Heads-up only.
  virtual bool pairs_terminals() const { return false; }
  virtual bool fold_and_showdown_values(NodeId /*fold*/, NodeId /*showdown*/, int /*seat*/,
                                        const float* /*opp*/, float* /*fold_out*/,
                                        float* /*showdown_out*/) const {
    return false;
  }

  // out[h] = total weight of the other seats' hand profiles compatible with
  // seat's hand h, given their reach vectors. This is the normalizer that
  // turns counterfactual value sums into conditional per-hand EVs.
  virtual void compat_weights(int seat, const std::vector<std::vector<float>>& reach,
                              std::vector<float>& out) const = 0;

  // The seat's hand dictionary for artifact export: universe ids in hand
  // order (canonical 1326 combo indices for hold'em, canonical 270,725 hand
  // indices for PLO, 0..H-1 for toy games). 32 bits because a PLO id does not
  // fit in sixteen; whether the artifact stores them as u16 or u32 is the
  // format version's business, not this interface's.
  virtual std::vector<std::uint32_t> hand_dictionary(int seat) const = 0;

  // Bytes the game holds beyond its public tree - precomputed showdown
  // machinery, mostly. Reported by the memory estimator, which must not
  // drift from what actually gets allocated.
  virtual std::size_t auxiliary_bytes() const { return 0; }

  // Relative cost of one traversal visit to `node`, in passes over a hand
  // vector. It only steers where traversals split work across threads
  // (solver/fork_plan.hpp) and can never change a result, so a rough figure
  // is enough: override it where a node costs far more than the hand count
  // suggests, or a tree that is small but expensive will never fork.
  virtual double visit_cost(NodeId) const { return 1.0; }

  // Build whatever terminal_values() / compat_weights() need and the game
  // deferred because the solve itself does not: a PLO flop's 1,176 showdown
  // tables, which only an exact best response reads. Called before any
  // vectorized pass over the tree (the best response calls it first), from
  // one thread, any number of times; a no-op for every other game.
  virtual void prepare_exact_terminals(int /*threads*/) const {}
  // Bytes prepare_exact_terminals WILL add, while it has not run: what the
  // memory estimator charges a solve that is going to measure itself.
  virtual std::size_t deferred_exact_bytes() const { return 0; }

  // Suit-isomorphism redirection. When a node lies inside a runout subtree
  // that is suit-equivalent to an earlier one, `rep` names the corresponding
  // node in the representative subtree and `map` is the compact-hand gather
  // (this node's hand h corresponds to the representative's hand map[h]).
  // The solver then stores regrets/strategy only for representative
  // subtrees, and every consumer of average_strategy() sees member nodes'
  // data through the redirect without knowing it. Identity for games
  // without isomorphism.
  struct IsoRef {
    NodeId rep;
    const std::vector<std::uint16_t>* map;  // null = identity
  };
  virtual IsoRef iso_rep(NodeId node) const { return {node, nullptr}; }
};

}  // namespace engine
