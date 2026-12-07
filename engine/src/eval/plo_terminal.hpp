#pragma once
#include <array>
#include <cstddef>
#include <cstdint>
#include <utility>
#include <vector>

#include "cards/cards.hpp"
#include "cards/plo_hands.hpp"

namespace engine {

// Where a board's running totals live: its live cards numbered 0..n-1 in
// ascending card order, then every pair of those numbers, then every triple
// (described under PloRiverEvaluator). A hand is stored as its four live
// numbers packed in a u32, ascending from the low byte, and its fourteen
// positions are computed from them when it is read: four bytes a hand where a
// table of the fourteen was twenty-eight, which halves a turn's 48 river
// tables (382 MB to 186 MB on the default turn). It did not make a showdown
// faster (measured 2026-12-05): the sweep is bound by its arithmetic and its
// reads of the totals, not by streaming the table.
struct PloSlotMath {
  std::uint32_t pair[kNumCards] = {};    // pair base + j(j-1)/2: pair (i, j) is pair[j] + i
  std::uint32_t triple[kNumCards] = {};  // triple base + k(k-1)(k-2)/6
  std::uint32_t tri[kNumCards] = {};     // j(j-1)/2: triple (i, j, k) is triple[k] + tri[j] + i
  std::array<std::uint32_t, kNumCards> live{};  // card -> its live number
  std::size_t num_slots = 0;

  explicit PloSlotMath(std::uint64_t board_mask);
  // The hand's four live numbers, packed (it holds no board card).
  std::uint32_t pack(const PloHand& hand) const;
};

// Card removal alone, on a board of any length: for each hero hand, how much
// of an opponent's range shares no card with it. This is what a fold is paid
// against and what turns a counterfactual sum into a per-hand EV, and it needs
// no hand strengths - so it is what a street BEFORE the river uses, where there
// is no showdown order to sweep in. Same inclusion-exclusion and the same
// running totals as the evaluator below (described there), walked in compact
// hand order because nothing here is sorted.
class PloCompat {
 public:
  PloCompat(std::uint64_t board_mask, const std::vector<PloHand>& universe);

  int num_hands() const { return static_cast<int>(valid_.size()); }

  // out[h] = total opponent reach on hands sharing no card with h; 0 for a
  // hand the board blocks.
  void compat_reach(const float* opp_reach, float* out) const;

  // Sum over disjoint hand pairs of r0[i] * r1[j] (profile normalizer).
  double total_profile_weight_2p(const float* r0, const float* r1) const;

  std::size_t bytes() const;

 private:
  PloSlotMath math_;
  std::vector<std::uint8_t> valid_;
  std::vector<std::uint32_t> quads_;  // per compact hand, its packed live numbers
};

// Showdown machinery for one five-card board over a PLO HAND UNIVERSE: the
// four-card counterpart of `RiverEvaluator` (eval/terminal.hpp), with the same
// interface, the same indexing (every array and every pointer argument is by
// compact hand) and the same sort-by-strength single sweep. It is O(H) per
// call after an O(H log H) setup per board.
//
// What changes with four hole cards is the blocker correction. The opponent
// mass compatible with a hero hand {a, b, c, d} is, by inclusion-exclusion
// over the hero's own cards,
//
//     total - sum over cards + sum over pairs - sum over triples + own
//
// where each sum is of the opponent reach on hands CONTAINING that subset,
// and "own" is the reach of the identical hand (the only hand containing all
// four). Hold'em stops at the cards because two cards have one pair, which is
// the hand itself. So the sweep keeps one running total per live card, per
// pair of live cards and per triple - 47 + 1,081 + 16,215 doubles on a
// five-card board - and every hand reads and writes the fourteen it belongs
// to. Their positions are precomputed per hand, in sweep order.
//
// Two seats only. A third seat adds the opponents' mutual card removal, which
// for hold'em is `Showdown3`; nothing here attempts it.
class PloRiverEvaluator {
 public:
  // `universe` is the hand universe in compact order; pass
  // canonical_plo_hands() to evaluate over all 270,725.
  PloRiverEvaluator(const std::vector<Card>& board, const std::vector<PloHand>& universe);

  int num_hands() const { return static_cast<int>(strength_.size()); }

  bool valid(int hand) const { return valid_[static_cast<std::size_t>(hand)] != 0; }
  std::uint32_t strength(int hand) const { return strength_[static_cast<std::size_t>(hand)]; }
  // Every compact hand's strength on this board, 0 where the board blocks it.
  const std::vector<std::uint32_t>& strengths() const { return strength_; }

  // Counterfactual showdown values for the hero against one opponent range:
  // out[h] = sum over compatible opponent hands o of
  //          reach[o] * (win ? pot : tie ? pot/2 : 0)  -  R(h) * my_delta
  // where R(h) is the total compatible opponent reach and my_delta is the
  // hero's post-root commitment. out[h] = 0 for hands the board blocks.
  void showdown_2p(const float* opp_reach, double pot, double my_delta, float* out) const;

  // A fold's values: compat_reach(opp_reach) times `utility` (the folder's
  // loss or the winner's gain), bit for bit what scaling compat_reach's
  // output in a second pass wrote.
  void fold_2p(const float* opp_reach, double utility, float* out) const;

  // A fold and a showdown on this board against the SAME opponent reach, in
  // one sweep: the two terminal children of a river decision where the hero
  // is the one facing a bet. Writes exactly what fold_2p(opp_reach,
  // fold_utility) and showdown_2p(opp_reach, pot, my_delta) write, bit for
  // bit, for the cost of the showdown alone - its last pass reads every
  // hand's R(h), and that is the whole of a fold.
  //
  // There is deliberately no form for two DIFFERENT reach vectors (the
  // opponent deciding): carrying the fold's reach on a second lane of the
  // same running totals was measured slower than two sweeps (25.4 ms against
  // 23.7 ms a pair, twenty threads on one socket, 2026-12-05), because the
  // doubled totals no longer fit in a core's L2 beside its sibling thread's.
  void fold_and_showdown_2p(const float* opp_reach, double fold_utility, float* fold_out,
                            double pot, double my_delta, float* out) const;

  // Brute-force O(H^2) reference implementation for tests.
  void showdown_2p_slow(const float* opp_reach, double pot, double my_delta, float* out) const;

  // out[h] = total opponent reach compatible with hand h (fold terminals,
  // conditional-EV normalization).
  void compat_reach(const float* opp_reach, float* out) const;

  // Sum over disjoint hand pairs of r0[i] * r1[j] (profile normalizer).
  double total_profile_weight_2p(const float* r0, const float* r1) const;

  // Bytes held, for the memory estimator.
  std::size_t bytes() const;

  // Passes over a hand vector that one call costs, roughly: what a game
  // reports as `visit_cost` so the fork plan sees these terminals as the
  // work they are. Random reads and writes into the running totals, counted
  // as one pass per fourteen-slot gather or scatter and weighted up for being
  // cache-hostile where a plain pass is not.
  static constexpr double kShowdownVisitCost = 50.0;
  static constexpr double kCompatVisitCost = 20.0;

 private:
  void showdown_sweep(const float* opp_reach, double pot, double my_delta, float* out,
                      double fold_utility, float* fold_out) const;

  std::vector<std::uint64_t> masks_;
  std::vector<std::uint32_t> strength_;
  // Valid vs this board. A universe member can still be blocked by a runout
  // card that was not on the ROOT board the universe was built against.
  std::vector<std::uint8_t> valid_;
  // The hands the board blocks, which every output zeroes (the rest are all
  // written by the sweep, so nothing else needs a pass to clear it).
  std::vector<std::uint32_t> blocked_;
  // Valid hands in sweep order: ascending (strength, compact index). The
  // index is in the key so the order is one total order rather than whatever
  // a library's sort does with ties, which differs between standard
  // libraries and would move the last bit of every sum.
  std::vector<std::uint32_t> sorted_;
  // Tie groups as [begin, end) into sorted_.
  std::vector<std::pair<std::uint32_t, std::uint32_t>> groups_;
  // Per SORTED position, the hand's packed live numbers (PloSlotMath), in
  // sweep order so the sweep reads them front to back. 17,343 running totals
  // on five cards.
  PloSlotMath math_;
  std::vector<std::uint32_t> quads_;
};

}  // namespace engine
