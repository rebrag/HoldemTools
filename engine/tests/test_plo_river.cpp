#include <doctest/doctest.h>

#include <cmath>
#include <cstddef>
#include <cstdint>
#include <stdexcept>
#include <vector>

#include "config/schema.hpp"
#include "game/plo_river.hpp"
#include "solver/best_response.hpp"
#include "solver/cfr.hpp"
#include "solver/fork_plan.hpp"
#include "solver/updates.hpp"

// A PLO river solved on the vectorized core: the game layer over the tree,
// the evaluator and CfrSolver. test_plo_terminal.cpp gates the showdown
// against brute force; this gates that the pieces make one game - chips are
// conserved, the solve converges, and it is the same solve on any number of
// threads.

using namespace engine;

namespace {

SolveConfig plo_river_config(const char* oop, const char* ip) {
  SolveConfig config;
  config.game = "plo";
  config.board = "Qs Jh 2h 8d 6c";
  config.pot = 100;
  config.isomorphism = false;
  config.players.push_back({"OOP", 400, oop});
  config.players.push_back({"IP", 400, ip});
  StreetSizing sizing;
  sizing.oop.bets = {50.0, 100.0};
  sizing.ip.bets = {50.0, 100.0};
  sizing.oop.raises = {100.0};
  sizing.ip.raises = {100.0};
  sizing.max_raises = 2;
  config.river_sizing = sizing;
  config.threads = 0;
  return config;
}

RecalcConfig recalc_off() {
  RecalcConfig r;
  r.enabled = false;
  return r;
}

// A few thousand hands a side: sets, two pair, wraps and air, with the two
// ranges overlapping so blockers matter.
const char* kOop = "QQ, JJ, 88, AKQT, KT9, AhKh:0.5";
const char* kIp = "QQ:0.5, 22, 66, J8xx, T9xx, AKT";

}  // namespace

TEST_CASE("PLO river game refuses what it cannot solve") {
  // A flop is the sampled core's (tests/test_plo_flop.cpp): the game takes
  // one, and the parser is what keeps it off the vectorized core. Two cards
  // are no street at all.
  SolveConfig flop = plo_river_config(kOop, kIp);
  flop.board = "Qs Jh 2h";
  CHECK(PloPostflopGame{flop}.flop_root());
  flop.board = "Qs Jh";
  CHECK_THROWS_AS(PloPostflopGame{flop}, std::runtime_error);

  SolveConfig three = plo_river_config(kOop, kIp);
  three.players.push_back({"BTN", 400, kIp});
  CHECK_THROWS_AS(PloPostflopGame{three}, std::runtime_error);

  SolveConfig uneven = plo_river_config(kOop, kIp);
  uneven.players[1].stack = 300;
  CHECK_THROWS_AS(PloPostflopGame{uneven}, std::runtime_error);

  // Every hand in this range holds a board card.
  SolveConfig dead = plo_river_config("QsJh", kIp);
  CHECK_THROWS_AS(PloPostflopGame{dead}, std::runtime_error);
}

TEST_CASE("PLO river game is pot-limit and carries one shared universe") {
  const SolveConfig config = plo_river_config(kOop, kIp);
  const PloPostflopGame game(config);
  REQUIRE(game.num_seats() == 2);
  REQUIRE(game.num_hands(0) == game.num_hands(1));
  REQUIRE(game.num_hands(0) > 1000);
  CHECK(game.hand_dictionary(0) == game.hand_dictionary(1));
  CHECK(game.hand_dictionary(0).size() == static_cast<std::size_t>(game.num_hands(0)));
  CHECK(game.auxiliary_bytes() > 0);

  // No chance nodes, and no bet over the pot.
  const PublicTree& tree = game.tree();
  for (NodeId id = 0; id < tree.size(); ++id) {
    const Node& n = tree[id];
    CHECK(n.kind != NodeKind::Chance);
    if (n.action_kind != ActionKind::Bet) continue;
    const Node& parent = tree[n.parent];
    Chips bet = 0;
    for (Chips c : parent.commit) bet = c > bet ? c : bet;
    const Chips facing = bet - parent.commit[parent.actor];
    CHECK(n.action_amount <= bet + parent.pot + facing);
  }

  // Root ranges hold no board card and the profile mass is the brute-force
  // count of card-disjoint pairs.
  const std::vector<float>& r0 = game.initial_range(0);
  const std::vector<float>& r1 = game.initial_range(1);
  const PloUniverse& universe = game.universe();
  double z = 0.0;
  for (std::size_t i = 0; i < r0.size(); ++i) {
    if (r0[i] == 0.0f) continue;
    for (std::size_t j = 0; j < r1.size(); ++j) {
      if ((universe.masks[i] & universe.masks[j]) == 0) {
        z += static_cast<double>(r0[i]) * static_cast<double>(r1[j]);
      }
    }
  }
  CHECK(game.total_profile_weight() == doctest::Approx(z).epsilon(1e-12));
}

TEST_CASE("PLO river solves on the vectorized core and conserves chips") {
  const SolveConfig config = plo_river_config(kOop, kIp);
  const PloPostflopGame game(config);

  CfrSolver solver(game, config.update, config.threads, recalc_off());
  solver.run(50);
  const BrResult early = compute_best_response(game, solver);
  double sum = 0.0;
  for (double ev : early.ev) sum += ev;
  MESSAGE("PLO river: " << game.num_hands(0) << " hands, " << game.tree().size()
                        << " nodes, conservation residual "
                        << (sum - static_cast<double>(config.pot)) << " chips");
  CHECK(std::abs(sum - static_cast<double>(config.pot)) < 1e-3);

  CfrSolver longer(game, config.update, config.threads, recalc_off());
  longer.run(600);
  const BrResult late = compute_best_response(game, longer);
  MESSAGE("PLO river nashconv " << early.nashconv() << " -> " << late.nashconv() << " chips");
  CHECK(late.nashconv() < early.nashconv());
  // Under 0.1% of the pot per player after 600 iterations (measured: 0.0024%).
  CHECK(late.nashconv() * 0.5 < 0.001 * static_cast<double>(config.pot));
  sum = 0.0;
  for (double ev : late.ev) sum += ev;
  CHECK(std::abs(sum - static_cast<double>(config.pot)) < 1e-3);
}

TEST_CASE("a PLO river solves identically on one thread and on eight") {
  const SolveConfig config = plo_river_config(kOop, kIp);
  const PloPostflopGame game(config);
  // Fork at every node: the tree would fork on its own (its terminals are
  // expensive and say so), but everywhere is the hardest case.
  const ScopedForkWork fork_everywhere(0.0);
  CfrSolver serial(game, UpdateConfig{}, 1);
  CfrSolver parallel(game, UpdateConfig{}, 8);
  REQUIRE(parallel.pool().threads() > 1);
  serial.run(30);
  parallel.run(30);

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
    serial.current_strategy(id, a);
    parallel.current_strategy(id, b);
    CHECK(a == b);
    ++compared;
  }
  CHECK(compared > 0);
  const BrResult br_serial = compute_best_response(game, serial);
  const BrResult br_parallel = compute_best_response(game, parallel);
  CHECK(br_serial.ev == br_parallel.ev);
  CHECK(br_serial.nashconv() == br_parallel.nashconv());
}
