#include <doctest/doctest.h>

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <initializer_list>
#include <random>
#include <vector>

#include "cards/cards.hpp"
#include "cards/plo_hands.hpp"
#include "eval/plo_terminal.hpp"

// The PLO showdown sweep against the O(H^2) definition.
//
// The sweep's blocker correction is a four-level inclusion-exclusion with
// alternating signs, read at three different moments of the sweep. Every one
// of those is a place to be wrong by a sign or by one group, so the gate is
// the brute force over card-disjoint pairs, on universes built to stress the
// part that matters: hands that share one, two and three cards with each
// other.

using namespace engine;

namespace {

const char* kBoards[] = {
    "Qs Jh 2h 8d 6c",  // unpaired, no flush possible
    "Kh 9h 5h 3h 2c",  // four to a flush: one-heart hands do not have it
    "As Ah Kd Kc 7s",  // two pair on board: many ties
    "9c 8d 7h 6s 5c",  // a straight on board that nobody plays
    "Ts Td Tc 4h 4d",  // a full house on board
};

// Every four-card hand from the `count` highest cards not on the board. A
// small deck makes the universe DENSE - most pairs of hands collide in one
// to three cards - which is exactly the regime the correction exists for.
std::vector<PloHand> dense_universe(const std::vector<Card>& board, int count) {
  const std::uint64_t board_mask = cards_mask(board);
  std::vector<Card> deck;
  for (int c = kNumCards - 1; c >= 0 && static_cast<int>(deck.size()) < count; --c) {
    if ((board_mask & (1ULL << c)) == 0) deck.push_back(static_cast<Card>(c));
  }
  std::vector<PloHand> hands;
  for (std::size_t a = 0; a < deck.size(); ++a) {
    for (std::size_t b = a + 1; b < deck.size(); ++b) {
      for (std::size_t c = b + 1; c < deck.size(); ++c) {
        for (std::size_t d = c + 1; d < deck.size(); ++d) {
          hands.push_back(make_plo_hand(deck[a], deck[b], deck[c], deck[d]));
        }
      }
    }
  }
  return hands;
}

// Every `stride`-th canonical hand, board-blocked ones included: the
// evaluator has to skip those itself.
std::vector<PloHand> strided_universe(int stride, int offset) {
  const std::vector<PloHand>& all = canonical_plo_hands();
  std::vector<PloHand> hands;
  for (std::size_t i = static_cast<std::size_t>(offset); i < all.size();
       i += static_cast<std::size_t>(stride)) {
    hands.push_back(all[i]);
  }
  return hands;
}

std::vector<float> random_reach(std::size_t hands, std::mt19937& rng, float density) {
  std::uniform_real_distribution<float> dist(0.0f, 1.0f);
  std::vector<float> reach(hands, 0.0f);
  for (float& r : reach) {
    if (dist(rng) < density) r = dist(rng);
  }
  return reach;
}

// Largest |fast - slow| over the universe, as a multiple of what a float can
// resolve at the size of these values. Both sides are doubles rounded to
// float at the end, so agreement is to a couple of float steps and no better:
// the values run up to pot times the whole reach.
double worst_gap(const PloRiverEvaluator& eval, const std::vector<float>& reach, double pot,
                 double delta) {
  const std::size_t hands = static_cast<std::size_t>(eval.num_hands());
  std::vector<float> fast(hands), slow(hands);
  eval.showdown_2p(reach.data(), pot, delta, fast.data());
  eval.showdown_2p_slow(reach.data(), pot, delta, slow.data());
  double total = 0.0;
  for (std::size_t i = 0; i < hands; ++i) {
    if (eval.valid(static_cast<int>(i))) total += reach[i];
  }
  const double step = 1.2e-7 * pot * total + 1e-6;
  double worst = 0.0;
  for (std::size_t i = 0; i < hands; ++i) {
    worst = std::max(worst, std::abs(static_cast<double>(fast[i]) - static_cast<double>(slow[i])));
  }
  return worst / step;
}

}  // namespace

TEST_CASE("PLO showdown sweep matches brute force on dense universes") {
  std::mt19937 rng(20261204);
  for (const char* text : kBoards) {
    const std::vector<Card> board = parse_cards(text);
    const std::vector<PloHand> hands = dense_universe(board, 14);
    REQUIRE(hands.size() == 1001);  // C(14,4)
    const PloRiverEvaluator eval(board, hands);
    for (float density : {1.0f, 0.5f, 0.05f}) {
      const std::vector<float> reach = random_reach(hands.size(), rng, density);
      const double gap = worst_gap(eval, reach, 120.0, 35.0);
      CHECK_MESSAGE(gap < 2.0, "board " << text << " density " << density << ": " << gap
                                        << " float steps apart");
    }
  }
}

TEST_CASE("PLO showdown sweep matches brute force on sparse universes, blocked hands included") {
  std::mt19937 rng(7);
  for (const char* text : kBoards) {
    const std::vector<Card> board = parse_cards(text);
    const std::uint64_t board_mask = cards_mask(board);
    const std::vector<PloHand> hands = strided_universe(131, 17);
    const PloRiverEvaluator eval(board, hands);
    int blocked = 0;
    for (std::size_t i = 0; i < hands.size(); ++i) {
      const bool hit = (plo_hand_mask(hands[i]) & board_mask) != 0;
      CHECK(eval.valid(static_cast<int>(i)) == !hit);
      if (hit) ++blocked;
    }
    REQUIRE(blocked > 0);

    // Reach on blocked hands is garbage the evaluator must ignore.
    const std::vector<float> reach = random_reach(hands.size(), rng, 0.7f);
    const double gap = worst_gap(eval, reach, 300.0, 100.0);
    CHECK_MESSAGE(gap < 2.0, "board " << text << ": " << gap << " float steps apart");

    std::vector<float> out(hands.size());
    eval.showdown_2p(reach.data(), 300.0, 100.0, out.data());
    for (std::size_t i = 0; i < hands.size(); ++i) {
      if (!eval.valid(static_cast<int>(i))) CHECK(out[i] == 0.0f);
    }
  }
}

TEST_CASE("PLO compatible reach is exact card removal") {
  const std::vector<Card> board = parse_cards("Qs Jh 2h 8d 6c");
  const std::uint64_t board_mask = cards_mask(board);

  // Brute force on a dense universe.
  {
    std::mt19937 rng(99);
    const std::vector<PloHand> hands = dense_universe(board, 13);
    const PloRiverEvaluator eval(board, hands);
    const std::vector<float> reach = random_reach(hands.size(), rng, 0.6f);
    std::vector<float> compat(hands.size());
    eval.compat_reach(reach.data(), compat.data());
    double worst = 0.0;
    for (std::size_t i = 0; i < hands.size(); ++i) {
      double want = 0.0;
      for (std::size_t o = 0; o < hands.size(); ++o) {
        if ((plo_hand_mask(hands[i]) & plo_hand_mask(hands[o])) == 0) want += reach[o];
      }
      worst = std::max(worst, std::abs(want - static_cast<double>(compat[i])));
    }
    CHECK(worst < 1e-3);
  }

  // The whole universe at uniform weight: every hand sees exactly the
  // C(43,4) = 123,410 hands made of the 43 cards it and the board leave.
  {
    std::vector<PloHand> hands;
    for (const PloHand& h : canonical_plo_hands()) {
      if ((plo_hand_mask(h) & board_mask) == 0) hands.push_back(h);
    }
    REQUIRE(hands.size() == 178365);  // C(47,4)
    const PloRiverEvaluator eval(board, hands);
    const std::vector<float> ones(hands.size(), 1.0f);
    std::vector<float> compat(hands.size());
    eval.compat_reach(ones.data(), compat.data());
    bool exact = true;
    for (float c : compat) {
      if (c != 123410.0f) exact = false;
    }
    CHECK(exact);
    // 178,365 * 123,410 ordered disjoint pairs.
    CHECK(eval.total_profile_weight_2p(ones.data(), ones.data()) == 178365.0 * 123410.0);
  }
}

TEST_CASE("a full-range PLO showdown pays out exactly the pot") {
  // The check brute force cannot reach: at 178,365 hands the O(H^2) reference
  // is thirty billion pairs. But every card-disjoint pair of hands splits the
  // pot between the two seats, so summed over both seats' values
  //
  //   sum_i r0[i] * v0[i] + sum_j r1[j] * v1[j] = Z * (pot - d0 - d1)
  //
  // with Z the disjoint-pair mass. O(H), and it fails if the sweep miscounts
  // a single tie group or blocker term.
  std::mt19937 rng(424242);
  for (const char* text : kBoards) {
    const std::vector<Card> board = parse_cards(text);
    const std::uint64_t board_mask = cards_mask(board);
    std::vector<PloHand> hands;
    for (const PloHand& h : canonical_plo_hands()) {
      if ((plo_hand_mask(h) & board_mask) == 0) hands.push_back(h);
    }
    const PloRiverEvaluator eval(board, hands);
    const std::vector<float> r0 = random_reach(hands.size(), rng, 0.8f);
    const std::vector<float> r1 = random_reach(hands.size(), rng, 0.3f);
    const double pot = 500.0, d0 = 150.0, d1 = 150.0;
    std::vector<float> v0(hands.size()), v1(hands.size());
    eval.showdown_2p(r1.data(), pot, d0, v0.data());
    eval.showdown_2p(r0.data(), pot, d1, v1.data());
    double paid = 0.0;
    for (std::size_t i = 0; i < hands.size(); ++i) {
      paid += static_cast<double>(r0[i]) * static_cast<double>(v0[i]) +
              static_cast<double>(r1[i]) * static_cast<double>(v1[i]);
    }
    const double z = eval.total_profile_weight_2p(r0.data(), r1.data());
    REQUIRE(z > 0.0);
    // Per profile: the two seats' values are float-rounded sums of about
    // 60,000 terms each, so the identity holds to float precision of the
    // per-hand values, not to double precision of the total.
    const double per_profile = paid / z;
    CHECK_MESSAGE(std::abs(per_profile - (pot - d0 - d1)) < 1e-3,
                  "board " << text << ": profiles pay " << per_profile << " of " << (pot - d0 - d1));
  }
}

// A fold and a showdown on one board valued in one sweep (what the solver
// does for the two terminal children of a river decision facing a bet) must
// write what the separate calls write, to the bit: the solver takes that path
// only to do less work. Compared as bytes, so a signed zero counts.
TEST_CASE("a PLO fold and showdown in one sweep match the separate calls bit for bit") {
  std::mt19937 rng(5);
  const auto same_bits = [](const std::vector<float>& a, const std::vector<float>& b) {
    return a.size() == b.size() &&
           std::memcmp(a.data(), b.data(), a.size() * sizeof(float)) == 0;
  };
  for (const char* text : kBoards) {
    const std::vector<Card> board = parse_cards(text);
    for (const std::vector<PloHand>& hands :
         {strided_universe(131, 17), dense_universe(board, 14)}) {
      const PloRiverEvaluator eval(board, hands);
      const std::size_t n = hands.size();
      const std::vector<float> showdown_reach = random_reach(n, rng, 0.7f);
      const std::vector<float> fold_reach = random_reach(n, rng, 0.5f);
      for (double utility : {-35.0, 85.0}) {
        // fold_2p is compat_reach scaled in a second pass, as the game used to.
        std::vector<float> two_pass(n), fold(n);
        eval.compat_reach(fold_reach.data(), two_pass.data());
        for (float& v : two_pass) v = static_cast<float>(static_cast<double>(v) * utility);
        eval.fold_2p(fold_reach.data(), utility, fold.data());
        CHECK(same_bits(fold, two_pass));

        // The pair: a fold and a showdown against the same reach.
        std::vector<float> showdown(n), same_fold(n);
        eval.showdown_2p(showdown_reach.data(), 120.0, 35.0, showdown.data());
        eval.fold_2p(showdown_reach.data(), utility, same_fold.data());
        std::vector<float> paired_fold(n, 7.0f), paired_showdown(n, 7.0f);
        eval.fold_and_showdown_2p(showdown_reach.data(), utility, paired_fold.data(), 120.0, 35.0,
                                  paired_showdown.data());
        CHECK(same_bits(paired_fold, same_fold));
        CHECK(same_bits(paired_showdown, showdown));
      }
    }
  }
}
