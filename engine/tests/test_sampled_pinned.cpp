#include <doctest/doctest.h>

#include <cmath>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

#include "config/schema.hpp"
#include "game/nlhe_river.hpp"
#include "game/toy/kuhn.hpp"
#include "game/toy/leduc.hpp"
#include "io/checkpoint.hpp"
#include "solver/agents.hpp"
#include "solver/best_response.hpp"
#include "solver/cfr.hpp"
#include "solver/memory.hpp"
#include "solver/sampled_cfr.hpp"

// The PINNED hero (algorithm.sampled.hero "pinned"): the hero is dealt a hand
// like every other seat and walks the tree as a scalar, reading and writing
// the storage row of its dealt hand. With algorithm.sampled.update
// "external" the other seats sample one action each. These are the gates
// every sampled scheme in this engine passes: convergence on the toys whose
// best response is exact, bitwise identity across thread counts, across
// run() slicing on batch boundaries, across a checkpoint, and the memory
// estimator's lane term bounding what a lane actually held.

using namespace engine;

namespace {

SampledConfig cfg(std::uint64_t seed, std::uint32_t batch, std::uint32_t lanes,
                  HeroMode hero, UpdateScheme update) {
  SampledConfig c;
  c.enabled = true;
  c.seed = seed;
  c.batch = batch;
  c.lanes = lanes;
  c.hero = hero;
  c.update = update;
  return c;
}

const char* kRange =
    "AA,KK,QQ,JJ,TT,99,88,77,66,55,"
    "AKs,AQs,AJs,ATs,A5s,A4s,KQs,KJs,QJs,JTs,T9s,98s,87s,"
    "AKo,AQo,AJo,KQo";

SolveConfig multiway_config(int seats, Chips stack) {
  SolveConfig config;
  config.game = "nlhe";
  config.board = "9c 5d Jc 7s 2h";
  config.pot = 30 * seats;
  config.isomorphism = false;
  static const char* kSeatNames[] = {"S0", "S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"};
  for (int s = 0; s < seats; ++s) {
    config.players.push_back({kSeatNames[s], stack, kRange});
  }
  StreetSizing sizing;
  sizing.oop.bets = {60.0};
  sizing.ip.bets = {60.0};
  sizing.oop.raises = {100.0};
  sizing.ip.raises = {100.0};
  sizing.max_raises = 1;
  config.flop_sizing = sizing;
  config.turn_sizing = sizing;
  config.river_sizing = sizing;
  config.threads = 0;
  return config;
}

SolveConfig flop_config() {
  SolveConfig config;
  config.game = "nlhe";
  config.board = "Qs Jh 2h";
  config.pot = 100;
  config.isomorphism = false;
  config.players = {{"OOP", 200, "AA,KK,QQ,AKs,A5s,KQs,76s"},
                    {"IP", 200, "JJ,TT,99,AQs,KQs,T9s"}};
  StreetSizing sizing;
  sizing.oop.bets = {75.0};
  sizing.ip.bets = {75.0};
  sizing.oop.raises = {100.0};
  sizing.ip.raises = {100.0};
  sizing.max_raises = 1;
  config.flop_sizing = sizing;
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

bool same_bits(const std::vector<float>& a, const std::vector<float>& b) {
  return a.size() == b.size() &&
         std::memcmp(a.data(), b.data(), a.size() * sizeof(float)) == 0;
}

}  // namespace

TEST_CASE("pinned hero converges on Kuhn under both update schemes") {
  for (UpdateScheme update : {UpdateScheme::Chance, UpdateScheme::External}) {
    toy::KuhnGame game;
    SampledCfrSolver solver(game, game, cfg(20260830, 32, 4, HeroMode::Pinned, update));
    solver.run(400000);
    const BrResult br = compute_best_response(game, solver);
    MESSAGE("kuhn pinned " << (update == UpdateScheme::External ? "external" : "chance")
                           << " nashconv " << br.nashconv());
    CHECK(br.nashconv() >= 0.0);
    CHECK(br.nashconv() < 0.03);
    CHECK(br.ev[0] + br.ev[1] == doctest::Approx(2.0).epsilon(1e-4));
  }
}

TEST_CASE("pinned hero converges on Leduc through its chance nodes, both schemes") {
  for (UpdateScheme update : {UpdateScheme::Chance, UpdateScheme::External}) {
    toy::LeducGame game;
    SampledCfrSolver solver(game, game, cfg(20260830, 32, 4, HeroMode::Pinned, update));
    solver.run(100000);
    const BrResult early = compute_best_response(game, solver);
    solver.run(700000);
    const BrResult late = compute_best_response(game, solver);
    MESSAGE("leduc pinned " << (update == UpdateScheme::External ? "external" : "chance")
                            << " nashconv " << early.nashconv() << " -> " << late.nashconv());
    CHECK(late.nashconv() >= 0.0);
    CHECK(late.nashconv() < 0.08);
    CHECK(late.nashconv() < early.nashconv());
    CHECK(late.ev[0] + late.ev[1] == doctest::Approx(2.0).epsilon(1e-4));
  }
}

TEST_CASE("pinned hero is bitwise identical at any thread count and any shard count") {
  for (UpdateScheme update : {UpdateScheme::Chance, UpdateScheme::External}) {
    auto leduc = [update](int threads, std::uint32_t shards) {
      toy::LeducGame game;
      SampledConfig c = cfg(7, 32, 8, HeroMode::Pinned, update);
      c.fold_shards = shards;
      SampledCfrSolver solver(game, game, c, threads);
      solver.run(20000);
      return std::make_pair(solver.regrets(), solver.strategy_sums());
    };
    const auto one = leduc(1, 1);
    const auto eight = leduc(8, 64);
    CHECK(same_bits(one.first, eight.first));
    CHECK(same_bits(one.second, eight.second));

    auto flop = [update](int threads, std::uint32_t shards) {
      const SolveConfig config = flop_config();
      NlhePostflopGame game(config);
      SampledConfig c = cfg(7, 64, 8, HeroMode::Pinned, update);
      c.range_deal = true;
      c.fold_shards = shards;
      SampledCfrSolver solver(game, game, c, threads);
      solver.run(4096);
      return std::make_pair(solver.regrets(), solver.strategy_sums());
    };
    const auto serial = flop(1, 1);
    const auto parallel = flop(8, 64);
    CHECK(same_bits(serial.first, parallel.first));
    CHECK(same_bits(serial.second, parallel.second));
  }
}

TEST_CASE("pinned hero: run() slicing on batch boundaries and a checkpoint are bitwise exact") {
  const SolveConfig config = flop_config();
  NlhePostflopGame game(config);
  SampledConfig c = cfg(7, 64, 8, HeroMode::Pinned, UpdateScheme::External);
  c.range_deal = true;
  const std::uint64_t kIters = 4096;

  SampledCfrSolver whole(game, game, c, config.threads);
  whole.run(kIters);

  SampledCfrSolver sliced(game, game, c, config.threads);
  for (std::uint64_t done = 0; done < kIters; done += c.batch * 3) {
    sliced.run(std::min<std::uint64_t>(c.batch * 3, kIters - done));
  }
  CHECK(same_bits(whole.regrets(), sliced.regrets()));
  CHECK(same_bits(whole.strategy_sums(), sliced.strategy_sums()));

  SampledCfrSolver first(game, game, c, config.threads);
  first.run(kIters / 2);
  SampledCfrSolver second(game, game, c, config.threads);
  second.restore(first.iteration(), first.store(), first.ev_store(), first.frozen_seats(),
                 first.frozen_rows());
  second.run(kIters / 2);
  CHECK(same_bits(whole.regrets(), second.regrets()));
  CHECK(same_bits(whole.strategy_sums(), second.strategy_sums()));
}

TEST_CASE("pinned hero: the 3-way sampled core agrees with the exact core and conserves") {
  const SolveConfig config = multiway_config(3, 200);
  NlhePostflopGame game(config);

  CfrSolver exact(game, config.update, config.threads, recalc_off());
  exact.run(1500);
  const BrResult exact_br = compute_best_response(game, exact);

  for (UpdateScheme update : {UpdateScheme::Chance, UpdateScheme::External}) {
    SampledConfig c = cfg(20260920, 1024, 16, HeroMode::Pinned, update);
    c.range_deal = true;
    SampledCfrSolver sampled(game, game, c, config.threads);
    sampled.run(update == UpdateScheme::External ? 2000000 : 400000);
    const std::vector<double> ev = sampled.sampled_ev(200000, c.seed ^ 0x5EEDULL);
    double sum = 0.0;
    for (double v : ev) sum += v;
    CHECK(std::abs(sum - static_cast<double>(config.pot)) < 1e-3);
    const BrResult br = compute_best_response(game, sampled);
    MESSAGE("3-way pinned " << (update == UpdateScheme::External ? "external" : "chance")
                            << ": nashconv " << br.nashconv() << " (exact " << exact_br.nashconv()
                            << "); EVs " << ev[0] << " " << ev[1] << " " << ev[2] << " vs exact "
                            << exact_br.ev[0] << " " << exact_br.ev[1] << " " << exact_br.ev[2]);
    for (int s = 0; s < 3; ++s) {
      CHECK(std::abs(ev[static_cast<std::size_t>(s)] - exact_br.ev[static_cast<std::size_t>(s)]) <
            1.5);
    }
    CHECK(br.nashconv() < static_cast<double>(config.pot) * 0.15);
  }
}

TEST_CASE("pinned hero: the memory estimator's log term bounds what a lane held") {
  for (UpdateScheme update : {UpdateScheme::Chance, UpdateScheme::External}) {
    const SolveConfig config = multiway_config(3, 200);
    NlhePostflopGame game(config);
    SampledConfig c = cfg(3, 512, 4, HeroMode::Pinned, update);
    c.range_deal = true;
    SampledCfrSolver solver(game, game, c, config.threads);
    solver.run(8192);
    const std::size_t bound = pinned_log_entries_per_lane(game, c);
    MESSAGE("log entries per lane: held " << solver.max_log_entries() << ", bound " << bound);
    CHECK(solver.max_log_entries() > 0);
    CHECK(solver.max_log_entries() <= bound);
    const MemoryEstimate est = estimate_memory(game, config.threads, false, Precision::F32, &c);
    CHECK(est.regret_strategy_bytes >= 2 * solver.store_total() * sizeof(float) + bound * 24);
  }
}

// Negative-regret pruning (algorithm.sampled.prune): on a pruning iteration
// the hero skips an action whose regret is below a negative cut. Such an
// action has probability zero, so the node's value is the full walk's; what
// is dropped is the subtree and the action's own update. The gates: a cut no
// regret reaches is bitwise the unpruned solve (the field costs nothing when
// it never fires), a cut that fires is still bitwise identical at any thread
// count, and the pruned solve still converges on the toys whose best
// response is exact. Before the lift (updates below a cut action weighted by
// 1 / (1 - probability) on the iterations that walk it), and under the first
// cut, a fixed number of pots, Leduc's exploitability GREW with iterations
// (0.128 -> 0.133 -> 0.170 at 100 pots, 0.1M / 0.8M / 3.2M iterations).
// With the lift every cut converges, slower per iteration than the unpruned
// solve's 0.120 -> 0.048 -> 0.020: the ratio cut at 10 is 0.138 -> 0.054 ->
// 0.021 at probability 0.8 and 0.167 -> 0.056 -> 0.029 at 0.95, at 1 it is
// 0.157 -> 0.061 -> 0.028 at 0.8 (2026-12-07, seed 20260830, external).
TEST_CASE("pinned hero pruning: off-equivalent when nothing is cut, thread-invariant when it is") {
  for (UpdateScheme update : {UpdateScheme::Chance, UpdateScheme::External}) {
    auto leduc = [update](double ratio, double probability, int threads) {
      toy::LeducGame game;
      SampledConfig c = cfg(7, 32, 8, HeroMode::Pinned, update);
      c.prune_ratio = ratio;
      c.prune_probability = probability;
      SampledCfrSolver solver(game, game, c, threads);
      solver.run(40000);
      return std::make_pair(solver.regrets(), solver.strategy_sums());
    };
    const auto off = leduc(0.0, 0.95, 4);
    const auto unreachable = leduc(1e30, 0.95, 4);
    CHECK(same_bits(off.first, unreachable.first));
    CHECK(same_bits(off.second, unreachable.second));

    const auto pruned_one = leduc(0.05, 0.95, 1);
    const auto pruned_eight = leduc(0.05, 0.95, 8);
    CHECK(same_bits(pruned_one.first, pruned_eight.first));
    CHECK(same_bits(pruned_one.second, pruned_eight.second));
    // And the cut did fire: a pruned solve is not the unpruned one.
    CHECK_FALSE(same_bits(off.first, pruned_one.first));
  }

  auto flop = [](double ratio, int threads) {
    const SolveConfig config = flop_config();
    NlhePostflopGame game(config);
    SampledConfig c = cfg(7, 64, 8, HeroMode::Pinned, UpdateScheme::External);
    c.range_deal = true;
    c.prune_ratio = ratio;
    SampledCfrSolver solver(game, game, c, threads);
    solver.run(8192);
    return std::make_pair(solver.regrets(), solver.strategy_sums());
  };
  const auto serial = flop(0.05, 1);
  const auto parallel = flop(0.05, 8);
  CHECK(same_bits(serial.first, parallel.first));
  CHECK(same_bits(serial.second, parallel.second));
}

TEST_CASE("pinned hero pruning converges on Kuhn and Leduc") {
  for (UpdateScheme update : {UpdateScheme::Chance, UpdateScheme::External}) {
    toy::KuhnGame kuhn;
    SampledConfig kc = cfg(20260830, 32, 4, HeroMode::Pinned, update);
    kc.prune_ratio = 10.0;
    kc.prune_probability = 0.8;
    SampledCfrSolver ks(kuhn, kuhn, kc);
    ks.run(400000);
    const BrResult kbr = compute_best_response(kuhn, ks);
    CHECK(kbr.nashconv() >= 0.0);
    CHECK(kbr.nashconv() < 0.03);

    toy::LeducGame leduc;
    SampledConfig lc = cfg(20260830, 32, 4, HeroMode::Pinned, update);
    lc.prune_ratio = 10.0;
    lc.prune_probability = 0.8;
    SampledCfrSolver ls(leduc, leduc, lc);
    ls.run(100000);
    const BrResult early = compute_best_response(leduc, ls);
    ls.run(700000);
    const BrResult late = compute_best_response(leduc, ls);
    MESSAGE("pruned pinned " << (update == UpdateScheme::External ? "external" : "chance")
                             << ": kuhn nashconv " << kbr.nashconv() << ", leduc "
                             << early.nashconv() << " -> " << late.nashconv());
    CHECK(late.nashconv() >= 0.0);
    CHECK(late.nashconv() < 0.08);
    CHECK(late.nashconv() < early.nashconv());
    CHECK(late.ev[0] + late.ev[1] == doctest::Approx(2.0).epsilon(1e-4));
  }
}
