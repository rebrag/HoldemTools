#include <doctest/doctest.h>

#include <algorithm>
#include <bit>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <stdexcept>
#include <vector>

#include "cards/cards.hpp"
#include "config/schema.hpp"
#include "eval/plo_terminal.hpp"
#include "game/plo_river.hpp"
#include "solver/best_response.hpp"
#include "solver/cfr.hpp"
#include "solver/fork_plan.hpp"
#include "solver/updates.hpp"

// A PLO TURN on the vectorized core: turn betting, one of 48 river cards,
// river betting, showdown. test_plo_river.cpp gates the river on its own; what
// is new here is everything a dealt card brings - a showdown table per river
// card over a universe that still holds the hands that card blocks, card
// removal on a four-card board, the chance node's weights and its 32-bit
// blocking lists - and each of those is checked against a count done the slow
// way before the solve as a whole is.

using namespace engine;

namespace {

SolveConfig plo_turn_config(const char* oop, const char* ip, bool betting) {
  SolveConfig config;
  config.game = "plo";
  config.board = "Qs Jh 2h 8d";
  config.pot = 100;
  config.isomorphism = false;
  config.players.push_back({"OOP", 400, oop});
  config.players.push_back({"IP", 400, ip});
  StreetSizing sizing;
  if (betting) {
    sizing.oop.bets = {100.0};
    sizing.ip.bets = {100.0};
    sizing.max_raises = 1;  // a bet nobody can raise
  }
  config.turn_sizing = sizing;
  config.river_sizing = sizing;
  config.threads = 0;
  return config;
}

RecalcConfig recalc_off() {
  RecalcConfig r;
  r.enabled = false;
  return r;
}

// A few hundred hands a side: straights and wraps, sets, two pair, with both
// ranges holding queens and tens so the two block each other.
const char* kOop = "AKQT, JJ99, 7766, QQ:0.5";
const char* kIp = "KKTT, AT98, QQ66, 9876";

// A reach vector with nothing regular about it, and no zeros.
std::vector<float> scrambled(std::size_t n, std::uint32_t seed) {
  std::vector<float> out(n);
  std::uint32_t x = seed;
  for (float& v : out) {
    x = x * 1664525u + 1013904223u;
    v = 0.25f + static_cast<float>((x >> 8) & 0xFFFF) / 65536.0f;
  }
  return out;
}

}  // namespace

TEST_CASE("PLO turn game deals 48 rivers under one shared universe") {
  const SolveConfig config = plo_turn_config(kOop, kIp, true);
  const PloPostflopGame game(config);
  const PloUniverse& universe = game.universe();
  const std::uint64_t board = cards_mask(game.board());
  REQUIRE(game.num_hands(0) > 300);
  CHECK(game.num_river_boards() == 48);

  // Every chance node deals every card not on the board, each at 1 in 40:
  // the deck less the board and less both seats' hole cards.
  const PublicTree& tree = game.tree();
  int chance_nodes = 0;
  for (NodeId id = 0; id < tree.size(); ++id) {
    const Node& n = tree[id];
    if (n.kind == NodeKind::Terminal) {
      // A terminal on a river board has that board's table; one on the turn
      // board is a fold and has none.
      const bool river = std::popcount(n.board_mask) == 5;
      CHECK((game.evaluator(n.board_mask) != nullptr) == river);
      if (!river) {
        CHECK(n.terminal_kind == TerminalKind::Fold);
      }
    }
    if (n.kind != NodeKind::Chance) continue;
    ++chance_nodes;
    CHECK(n.num_children == 48);
    CHECK(game.chance_weight(id) == doctest::Approx(1.0 / 40.0));
    std::uint64_t dealt = 0;
    for (std::uint16_t c = 0; c < n.num_children; ++c) {
      const Node& child = tree[n.first_child + c];
      REQUIRE(child.dealt_card >= 0);
      dealt |= 1ULL << child.dealt_card;
      CHECK(child.board_mask == (board | (1ULL << child.dealt_card)));
    }
    CHECK(std::popcount(dealt) == 48);
    CHECK((dealt & board) == 0);
  }
  CHECK(chance_nodes > 0);

  // The blocking lists are the hands holding the card, in hand order, and
  // nobody holds a board card.
  for (int card = 0; card < kNumCards; ++card) {
    std::vector<std::uint32_t> expected;
    for (std::uint32_t h = 0; h < static_cast<std::uint32_t>(universe.size()); ++h) {
      if (universe.masks[h] & (1ULL << card)) expected.push_back(h);
    }
    CAPTURE(card);
    CHECK(game.hands_blocking_card(0, card) == expected);
    if (board & (1ULL << card)) {
      CHECK(expected.empty());
    }
  }

  // A river tree deals nothing and keeps no lists.
  SolveConfig river = plo_turn_config(kOop, kIp, true);
  river.board = "Qs Jh 2h 8d 6c";
  const PloPostflopGame river_game(river);
  CHECK(river_game.num_river_boards() == 1);
  for (int card = 0; card < kNumCards; ++card) {
    CHECK(river_game.hands_blocking_card(0, card).empty());
  }

  // A flop deals a turn and a river, and is the sampled core's
  // (tests/test_plo_flop.cpp); six cards are no street at all.
  SolveConfig flop = plo_turn_config(kOop, kIp, true);
  flop.board = "Qs Jh 2h 8d 6c 5s";
  CHECK_THROWS_AS(PloPostflopGame{flop}, std::runtime_error);
}

TEST_CASE("PLO card removal on a four-card board matches the pairwise count") {
  const SolveConfig config = plo_turn_config(kOop, kIp, true);
  const PloPostflopGame game(config);
  const PloUniverse& universe = game.universe();
  const std::size_t hands = static_cast<std::size_t>(universe.size());
  const PloCompat compat(cards_mask(game.board()), universe.hands);
  REQUIRE(compat.num_hands() == universe.size());

  const std::vector<float> reach = scrambled(hands, 7u);
  std::vector<float> fast(hands, -1.0f);
  compat.compat_reach(reach.data(), fast.data());
  for (std::size_t i = 0; i < hands; ++i) {
    double slow = 0.0;
    for (std::size_t j = 0; j < hands; ++j) {
      if ((universe.masks[i] & universe.masks[j]) == 0) slow += reach[j];
    }
    CAPTURE(i);
    CHECK(static_cast<double>(fast[i]) == doctest::Approx(slow).epsilon(1e-5));
  }

  // And the game's profile mass is the count of card-disjoint pairs.
  const std::vector<float>& r0 = game.initial_range(0);
  const std::vector<float>& r1 = game.initial_range(1);
  double z = 0.0;
  for (std::size_t i = 0; i < hands; ++i) {
    if (r0[i] == 0.0f) continue;
    for (std::size_t j = 0; j < hands; ++j) {
      if ((universe.masks[i] & universe.masks[j]) == 0) {
        z += static_cast<double>(r0[i]) * static_cast<double>(r1[j]);
      }
    }
  }
  CHECK(game.total_profile_weight() == doctest::Approx(z).epsilon(1e-12));
}

TEST_CASE("a river table over a turn universe skips the hands its river card blocks") {
  const SolveConfig config = plo_turn_config(kOop, kIp, true);
  const PloPostflopGame game(config);
  const PloUniverse& universe = game.universe();
  const std::size_t hands = static_cast<std::size_t>(universe.size());
  const std::uint64_t board = cards_mask(game.board());

  // Reach is non-zero on EVERY hand, blocked ones included: the solver zeroes
  // those before it gets here, and the table must not need it to.
  const std::vector<float> reach = scrambled(hands, 11u);
  std::vector<float> fast(hands), slow(hands), compat(hands);
  int blocked_somewhere = 0;
  for (const Card river : parse_cards("Ts 6c Kh 2c")) {
    const std::uint64_t bit = 1ULL << river;
    const PloRiverEvaluator* eval = game.evaluator(board | bit);
    REQUIRE(eval != nullptr);
    eval->showdown_2p(reach.data(), 300.0, 100.0, fast.data());
    eval->showdown_2p_slow(reach.data(), 300.0, 100.0, slow.data());
    eval->compat_reach(reach.data(), compat.data());
    for (std::size_t i = 0; i < hands; ++i) {
      const bool blocked = (universe.masks[i] & bit) != 0;
      CAPTURE(i);
      CHECK(eval->valid(static_cast<int>(i)) == !blocked);
      if (blocked) {
        ++blocked_somewhere;
        CHECK(fast[i] == 0.0f);
        CHECK(compat[i] == 0.0f);
        continue;
      }
      CHECK(static_cast<double>(fast[i]) ==
            doctest::Approx(static_cast<double>(slow[i])).epsilon(1e-4).scale(1.0));
      double mass = 0.0;
      for (std::size_t j = 0; j < hands; ++j) {
        if ((universe.masks[j] & (universe.masks[i] | bit)) == 0) mass += reach[j];
      }
      CHECK(static_cast<double>(compat[i]) == doctest::Approx(mass).epsilon(1e-5));
    }
  }
  CHECK(blocked_somewhere > 0);
}

TEST_CASE("a PLO turn that is checked down is worth the pot times the hand-by-hand equity") {
  // No bets on either street, so there is one strategy and the root EV is an
  // average of showdowns: over every pair of hands sharing no card, over the
  // 40 river cards neither holds. Counted here pair by pair, card by card,
  // with nothing from the solver but each board's hand strengths.
  const SolveConfig config = plo_turn_config(kOop, kIp, false);
  const PloPostflopGame game(config);
  const PloUniverse& universe = game.universe();
  const std::size_t hands = static_cast<std::size_t>(universe.size());
  const std::uint64_t board = cards_mask(game.board());
  const std::vector<float>& r0 = game.initial_range(0);
  const std::vector<float>& r1 = game.initial_range(1);

  double won = 0.0, mass = 0.0;
  for (std::size_t i = 0; i < hands; ++i) {
    if (r0[i] == 0.0f) continue;
    for (std::size_t j = 0; j < hands; ++j) {
      if (r1[j] == 0.0f || (universe.masks[i] & universe.masks[j]) != 0) continue;
      const double w = static_cast<double>(r0[i]) * static_cast<double>(r1[j]);
      double share = 0.0;
      int rivers = 0;
      for (int card = 0; card < kNumCards; ++card) {
        const std::uint64_t bit = 1ULL << card;
        if ((board | universe.masks[i] | universe.masks[j]) & bit) continue;
        const PloRiverEvaluator* eval = game.evaluator(board | bit);
        REQUIRE(eval != nullptr);
        const std::uint32_t mine = eval->strength(static_cast<int>(i));
        const std::uint32_t theirs = eval->strength(static_cast<int>(j));
        share += mine > theirs ? 1.0 : mine == theirs ? 0.5 : 0.0;
        ++rivers;
      }
      REQUIRE(rivers == 40);
      won += w * share / 40.0;
      mass += w;
    }
  }
  REQUIRE(mass > 0.0);
  const double equity = won / mass;

  CfrSolver solver(game, config.update, config.threads, recalc_off());
  solver.run(1);
  const BrResult br = compute_best_response(game, solver);
  const double pot = static_cast<double>(config.pot);
  MESSAGE("PLO turn checked down: " << hands << " hands, OOP equity " << equity);
  CHECK(br.ev[0] == doctest::Approx(pot * equity).epsilon(1e-5));
  CHECK(br.ev[1] == doctest::Approx(pot * (1.0 - equity)).epsilon(1e-5));
  // One strategy, so nothing to gain by deviating.
  CHECK(br.nashconv() < 1e-3);
}

TEST_CASE("PLO turn solves on the vectorized core and conserves chips") {
  const SolveConfig config = plo_turn_config(kOop, kIp, true);
  const PloPostflopGame game(config);

  CfrSolver solver(game, config.update, config.threads, recalc_off());
  solver.run(20);
  const BrResult early = compute_best_response(game, solver);
  double sum = 0.0;
  for (double ev : early.ev) sum += ev;
  MESSAGE("PLO turn: " << game.num_hands(0) << " hands, " << game.tree().size()
                       << " nodes, conservation residual "
                       << (sum - static_cast<double>(config.pot)) << " chips");
  CHECK(std::abs(sum - static_cast<double>(config.pot)) < 1e-3);

  solver.run(130);
  const BrResult late = compute_best_response(game, solver);
  MESSAGE("PLO turn nashconv " << early.nashconv() << " -> " << late.nashconv() << " chips");
  CHECK(late.nashconv() < early.nashconv());
  // Under 0.5% of the pot per player after 150 iterations.
  CHECK(late.nashconv() * 0.5 < 0.005 * static_cast<double>(config.pot));
  sum = 0.0;
  for (double ev : late.ev) sum += ev;
  CHECK(std::abs(sum - static_cast<double>(config.pot)) < 1e-3);
}

TEST_CASE("the fork plan's ceiling follows the hand count past a hold'em universe") {
  // Every hand for both seats: 194,580 of them. One showdown is then worth
  // nearly ten million hand-visits, so the fixed 1e6 ceiling that suits a
  // thousand hold'em hands would fork every node with two children, down to
  // the last call-or-fold of every river - 48 rivers a line - and that
  // measured two to four times SLOWER than not forking them (fork_plan.hpp).
  const SolveConfig config = plo_turn_config("*", "*", true);
  const PloPostflopGame game(config);
  const PublicTree& tree = game.tree();
  const double hands = static_cast<double>(game.num_hands(0));
  REQUIRE(hands > 150000.0);

  const NodeId count = static_cast<NodeId>(tree.size());
  std::vector<double> work(count);
  for (NodeId id = 0; id < count; ++id) work[id] = hands * game.visit_cost(id);
  for (NodeId id = count - 1; id > 0; --id) work[tree[id].parent] += work[id];
  const double ceiling = kForkWorkCeiling * hands / kForkCeilingHands;
  const double threshold = std::min(work[0] / kForkWorkShare, ceiling);
  REQUIRE(threshold > 20.0 * kForkWorkCeiling);

  const ForkPlan plan(game, 8);
  int forked = 0, forked_below = 0, held_back = 0;
  for (NodeId id = 0; id < count; ++id) {
    const Node& n = tree[id];
    if (n.kind == NodeKind::Terminal || n.num_children < 2) continue;
    if (plan.fork(id)) {
      ++forked;
      if (work[id] < threshold) ++forked_below;
    } else if (work[id] >= kForkWorkCeiling) {
      ++held_back;  // the fixed ceiling would have forked this one
    }
    // A deal is the natural grain and always forks: 48 river subtrees.
    if (n.kind == NodeKind::Chance) CHECK(plan.fork(id));
  }
  CHECK(forked > 0);
  CHECK(forked_below == 0);
  CHECK(held_back > forked);
  MESSAGE("PLO turn fork plan at full range: " << forked << " nodes fork, " << held_back
                                                << " more would have under the fixed ceiling");
}

TEST_CASE("a PLO turn solves identically on one thread and on eight") {
  const SolveConfig config = plo_turn_config(kOop, kIp, true);
  const PloPostflopGame game(config);
  // Fork at every node, chance nodes included: 48 river subtrees handed to the
  // pool at once, each masking its own copy of both ranges.
  const ScopedForkWork fork_everywhere(0.0);
  CfrSolver serial(game, UpdateConfig{}, 1);
  CfrSolver parallel(game, UpdateConfig{}, 8);
  REQUIRE(parallel.pool().threads() > 1);
  serial.run(8);
  parallel.run(8);

  // Bitwise, not Approx: threads change when the arithmetic happens, never
  // the arithmetic.
  std::vector<float> a, b;
  int compared = 0;
  const PublicTree& tree = game.tree();
  for (NodeId id = 0; id < tree.size(); ++id) {
    if (tree[id].kind != NodeKind::Decision) continue;
    serial.average_strategy(id, a);
    parallel.average_strategy(id, b);
    REQUIRE(a.size() == b.size());
    CHECK(a == b);
    ++compared;
  }
  CHECK(compared > 100);
  const BrResult br_serial = compute_best_response(game, serial);
  const BrResult br_parallel = compute_best_response(game, parallel);
  CHECK(br_serial.ev == br_parallel.ev);
  CHECK(br_serial.nashconv() == br_parallel.nashconv());
}
