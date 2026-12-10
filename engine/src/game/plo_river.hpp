#pragma once
#include <array>
#include <bit>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <mutex>
#include <vector>

#include "cards/cards.hpp"
#include "config/schema.hpp"
#include "cards/combos.hpp"
#include "eval/plo_terminal.hpp"
#include "game/deal_game.hpp"
#include "game/game.hpp"
#include "game/public_tree.hpp"
#include "ranges/plo_universe.hpp"

namespace engine {

// Pot-Limit Omaha from a five-card board (one betting round and a showdown),
// a four-card one (turn betting, a river card, river betting) or a three-card
// one (a flop: two deals and three betting rounds). A turn or a river is
// heads-up; a flop takes two to kMaxPloSeats players (game/types.hpp).
//
// A turn or a river is solved EXACTLY on the vectorized core. No hand is
// merged with another - every four-card hand on the root board keeps its own
// regret row, strategy row and EV, up to 178,365 of them on a river and
// 194,580 on a turn - and the showdown is the exact card-removal sweep in
// eval/plo_terminal.hpp.
//
// A turn tree is the river tree 48 times over, once per river card, under
// every turn line that sees a river. Each river card has its own showdown
// table over the ROOT universe: a hand holding that card stays in the
// universe, the solver's chance node masks its reach to zero, and the table
// skips it. Folds on the turn are paid against card removal on the four-card
// board (`PloCompat`), which needs no hand strengths.
//
// A FLOP is the sampled core's (engine/docs/plo-plan.md): 49 x 48 ordered
// runouts of the same per-hand state is terabytes on the vectorized core, so
// a flop is solved with the pinned hero over hand classes or buckets (the
// DealGame face below and solver/infoset_indexer.hpp). The game still offers
// the vectorized contract on a flop - terminal_values over a per-board
// showdown table for every one of the 1,176 river boards - because the EXACT
// best response is how a bucketed flop solve is graded; those tables are
// built on first use (`prepare_exact_terminals`), not with the game, since
// a solve that never measures itself does not need them.
//
// What it shares with NlhePostflopGame: the tree builder (with `pot_limit`
// set), the utility convention (share of the final pot minus post-root
// commitment, so root EVs sum to the root pot), the compact shared universe
// and the chance-node contract. What it does not have: suit isomorphism,
// depth limits, and heads-up, unequal stacks.
//
// THREE OR MORE SEATS are a flop on the sampled core and nothing else. Every
// seat is dealt four cards and a deal's showdown is `showdown_share` over
// the dealt hands' strengths - the same layered rule the hold'em game pays
// side pots with, so per-seat stacks are allowed there. The vectorized
// contract is ABSENT past two seats (`vectorized_terminals()`): there is no
// exact best response and no per-hand EV, as for hold'em past three.
class PloPostflopGame final : public Game, public DealGame {
 public:
  explicit PloPostflopGame(const SolveConfig& config);

  const PublicTree& tree() const override { return tree_; }
  int num_seats() const override { return num_seats_; }
  bool vectorized_terminals() const override { return num_seats_ == 2; }
  int num_hands(int) const override { return universe_.size(); }
  const std::vector<float>& initial_range(int seat) const override {
    return ranges_[static_cast<std::size_t>(seat)];
  }
  bool hand_blocks_card(int, int hand, int card) const override {
    return (universe_.masks[static_cast<std::size_t>(hand)] & (1ULL << card)) != 0;
  }
  // Walked at chance nodes only, so the lists are filled for a turn or flop
  // root and left empty for a river one. A river card is in 16,215 of a
  // turn's 194,580 hands, one in twelve.
  const std::vector<std::uint32_t>& hands_blocking_card(int, int card) const override {
    return blocking_[static_cast<std::size_t>(card)];
  }
  // The deck minus the board minus every seat's four hole cards: heads-up,
  // 40 river cards for any pair of hands on a turn board and 41 turn cards
  // on a flop. Which of the undealt cards a given hand rules out is reach
  // masking's business.
  double chance_weight(NodeId id) const override {
    return 1.0 /
           static_cast<double>(52 - std::popcount(tree_[id].board_mask) - num_seats_ * 4);
  }
  // Two seats only: past that nothing vectorized reads it, and the mass of
  // card-disjoint profiles has no cheap closed form.
  double total_profile_weight() const override;

  // On a flop these need the showdown tables `prepare_exact_terminals`
  // builds; they throw if it has not run.
  void terminal_values(NodeId id, int seat, const std::vector<std::vector<float>>& reach,
                       std::vector<float>& out) const override;

  void compat_weights(int seat, const std::vector<std::vector<float>>& reach,
                      std::vector<float>& out) const override;

  // A river's fold and showdown in one sweep (PloRiverEvaluator::
  // fold_and_showdown_2p); false for any pair not on one river board.
  bool pairs_terminals() const override { return true; }
  bool fold_and_showdown_values(NodeId fold, NodeId showdown, int seat, const float* opp,
                                float* fold_out, float* showdown_out) const override;

  std::vector<std::uint32_t> hand_dictionary(int) const override { return universe_.ids; }

  // What the game holds now. On a flop that is the deal tables and, once a
  // best response has asked for them, the showdown tables; the estimator
  // reads `exact_terminal_bytes` for the latter before they exist.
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

  void prepare_exact_terminals(int threads) const override;
  std::size_t deferred_exact_bytes() const override {
    return exact_ready_ ? 0 : exact_terminal_bytes();
  }

  const std::vector<Card>& board() const { return board_; }
  const PloUniverse& universe() const { return universe_; }
  bool flop_root() const { return board_.size() == 3; }
  // The showdown table of a five-card board in this tree: the root board of a
  // river tree, the root board plus the runout of a turn or flop tree. Null
  // for a board the tree does not reach (or, on a flop, before
  // `prepare_exact_terminals`).
  const PloRiverEvaluator* evaluator(std::uint64_t board_mask) const;
  // How many five-card boards the tree reaches: 1 on a river, 48 on a turn,
  // 1,176 on a flop.
  std::size_t num_river_boards() const { return evaluator_boards_.size(); }
  // Bytes the exact showdown tables take (built or not): what a best
  // response on this game adds to the solve.
  std::size_t exact_terminal_bytes() const;

  // ---- DealGame (the sampled core; a flop root only) ----
  //
  // Every seat is dealt four cards and the runout two, from the 49 cards
  // the flop leaves. Past two seats `sample_ev_deal` draws EVERY seat from
  // its own range and throws the whole deal back if two seats share a card:
  // what is kept is the product of the ranges over card-disjoint profiles
  // exactly, so its importance weight is a constant (1). The two-seat form
  // below is older and is kept bit for bit. Range dealing (`sample_ev_deal`, which the pinned hero
  // uses under `algorithm.sampled.deal: "range"`, the default for PLO) deals
  // seat 0 by its range, seat 1 by its range conditioned on seat 0's four
  // cards (inclusion-exclusion over the card, pair and triple masses, the
  // four-card counterpart of the hold'em game's), and the runout uniformly
  // from the 41 cards left. A deal's showdown is two hand strengths read
  // from a per-river-board pair table (six reads a hand), so `deal_strengths`
  // fills TWO entries, one per seat, rather than one per universe hand - and
  // the vectorized hero, which needs the whole vector, is refused.
  void sample_deal(std::uint64_t seed, std::uint64_t iter, Deal& out) const override;
  bool sample_ev_deal(std::uint64_t seed, std::uint64_t iter, Deal& out,
                      double& weight) const override;
  void deal_strengths(const Deal& deal, std::vector<std::uint32_t>& out) const override;
  void deal_showdown_values(NodeId node, int seat, const Deal& deal,
                            const std::vector<std::uint32_t>& strengths,
                            std::vector<float>& out) const override;
  void deal_showdown_pinned(NodeId node, const Deal& deal,
                            const std::vector<std::uint32_t>& strengths, int num_seats,
                            std::vector<double>& out) const override;
  double deal_showdown_seat(NodeId node, int seat, const Deal& deal,
                            const std::vector<std::uint32_t>& strengths) const override;

  // ---- Hand abstraction features (DealGame) ----
  // E[HS] and E[HS^2] per hand, where HS is a hand's river equity against ONE
  // uniformly random opponent hand (every four-card hand off the board and
  // off the hero's cards, whatever the ranges) - the opponent model
  // plo-bucketing.md reads off Monker's tables, flagged there as a guess. The
  // river's is computed per river board; the turn's and the flop's are its
  // means over the runouts still to come. Built once, in the constructor,
  // when the config asks for abstraction; on a turn or river root (which the
  // sampled core never solves) only by `prepare_abstraction_features`.
  bool abstraction_supported() const override { return flop_root() || features_; }
  // Build the features on any root, once. A turn or a river is solved exactly
  // and never reads them; a bucket probe (tools/bucket_probe.cpp) does, to
  // project an exact turn or river onto the flop's own buckets and rate what
  // the abstraction alone costs.
  void prepare_abstraction_features(int threads);
  std::uint64_t abstraction_key(NodeId id) const override { return tree_[id].board_mask; }
  void abstraction_strengths(std::uint64_t key, std::vector<std::uint32_t>& out) const override;
  void abstraction_moments(std::uint64_t key, std::vector<double>& mean, std::vector<double>& second,
                           std::vector<std::uint8_t>& valid) const override;
  // Monker's PLO hand classes (plo-bucketing.md 2.3 / 2.4): on the flop the
  // ranks and, per card, how many flop cards share its suit; on the turn and
  // river the ranks and a flush-suit flag per card. Lossy where 4.1 says.
  std::uint32_t abstraction_class_count(std::uint64_t key) const override;
  void abstraction_classes(std::uint64_t key, std::vector<std::uint16_t>& class_of,
                           std::vector<std::uint8_t>& valid) const override;
  std::size_t abstraction_feature_bytes(Street street) const override;

 private:
  // One table per five-card board a terminal sits on, built in parallel, and
  // every terminal resolved to its table once.
  void collect_river_boards();
  void build_evaluators(int threads);
  void build_deal_tables(int threads);
  std::size_t deal_and_feature_bytes() const;
  void build_features(int threads);
  // The river board's pair table row: index by combo_index of the two
  // runout cards.
  const std::uint32_t* river_pairs(Card a, Card b) const {
    return river_pair_best_.data() +
           static_cast<std::size_t>(runout_slot_[static_cast<std::size_t>(combo_index(a, b))]) *
               static_cast<std::size_t>(kNumCombos);
  }
  std::uint32_t deal_strength(const Deal& deal, int seat) const;
  bool sample_ev_deal_multiway(std::uint64_t seed, std::uint64_t iter, Deal& out,
                               double& weight) const;
  // Compact hand -> its row in a turn/river feature array.
  std::uint32_t full_index(std::uint32_t hand) const { return full_of_universe_[hand]; }
  // The feature slot of a river board, by the cards dealt past the root: a
  // runout pair on a flop root, one river card on a turn root, none on a
  // river root.
  std::size_t river_slot(std::uint64_t runout) const;

  PublicTree tree_;
  int num_seats_ = 2;
  Chips root_pot_ = 0;
  std::vector<Card> board_;  // the root board, three, four or five cards
  std::uint64_t board_mask_ = 0;
  PloUniverse universe_;
  std::vector<std::vector<float>> ranges_;  // compact, one per seat
  // Per card, the universe hands holding it; filled only when the tree deals.
  std::array<std::vector<std::uint32_t>, kNumCards> blocking_;
  // Written once before any traversal starts and only read afterwards, like
  // everything else the multithreaded traversal touches. On a flop the
  // evaluators are filled by prepare_exact_terminals, which runs before a
  // traversal that reads them (under exact_once_).
  std::vector<std::uint64_t> evaluator_boards_;  // ascending, parallel to evaluators_
  mutable std::vector<std::unique_ptr<PloRiverEvaluator>> evaluators_;
  // By dense terminal_index: the terminal's river table, or null for a
  // terminal on a shorter board (a fold on the turn or the flop).
  mutable std::vector<const PloRiverEvaluator*> terminal_eval_;
  // Card removal on the root board when it is not a river; and on a flop,
  // per turn card, on the four-card board (folds on the turn).
  std::unique_ptr<PloCompat> root_compat_;
  mutable std::array<std::unique_ptr<PloCompat>, kNumCards> turn_compat_;
  mutable std::once_flag exact_once_;
  mutable bool exact_ready_ = false;
  double profile_weight_ = 0.0;

  // ---- deal tables (flop root) ----
  std::vector<Card> live_deck_;  // the cards off the root board, ascending
  std::vector<std::vector<double>> range_cdf_;  // per seat
  std::vector<double> range_total_;
  // Range mass of seat 1 on hands holding a card / a pair / a triple, for
  // the conditioned deal: by card, by combo_index, by triple index.
  std::vector<double> mass1_card_, mass1_pair_, mass1_triple_;
  // Per river board (unordered runout pair), the PLO pair table: 1,176 x
  // 1,326 strengths, 6.2 MB. runout_slot_ maps combo_index(turn, river) to
  // the row, -1 for a pair touching the root board.
  std::vector<std::uint32_t> river_pair_best_;
  std::vector<std::int32_t> runout_slot_;
  // Universe hands holding each pair of cards (by combo_index).
  std::vector<std::uint32_t> pair_holding_;

  // ---- abstraction features (a flop root when configured; any root through
  // prepare_abstraction_features) ----
  // Every four-card hand off the root board (211,876 on a flop) is the
  // opponent HS is measured against; the universe's hands are a subset.
  std::vector<std::uint32_t> full_of_universe_;
  // Per river board slot and universe hand, HS in 1/65535 units.
  std::vector<std::uint16_t> river_hs_;
  // Per turn board (each turn card of a flop root; the root itself on a turn
  // root) and universe hand: mean and second moment of HS over the river
  // cards; per universe hand of a flop root, the same over the turn and river.
  std::vector<float> turn_mean_, turn_second_;
  std::vector<double> flop_mean_, flop_second_;
  bool features_ = false;
};

}  // namespace engine
