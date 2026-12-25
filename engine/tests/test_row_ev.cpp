#include <doctest/doctest.h>

#include <cmath>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <string>
#include <vector>

#include "config/schema.hpp"
#include "game/nlhe_river.hpp"
#include "game/plo_river.hpp"
#include "io/artifact_reader.hpp"
#include "io/artifact_writer.hpp"
#include "io/artifact_store.hpp"
#include "io/spot.hpp"
#include "solver/best_response.hpp"
#include "solver/memory.hpp"
#include "solver/sampled_cfr.hpp"
#include "spot_street_check.hpp"

// ROW EVs (algorithm.sampled.row_ev): the pinned hero's walk holds every
// action's sampled value at each of its own nodes, and with the key set the
// solver keeps their weighted mean per storage row. That is the only EV a
// bucketed flop can carry, so these are the gates it has to pass before a
// page prints one: it changes nothing the solve computes, it is bitwise the
// same at any thread count and across a checkpoint, its numbers are the
// game's (a fold is worth exactly the chips put in; the root's mean is the
// profile's value), the estimator bounds what it holds, and the bucketed
// artifact and `engine spot` hand back what the solver kept.

using namespace engine;

namespace {

bool same_bits(const std::vector<float>& a, const std::vector<float>& b) {
  return a.size() == b.size() && std::memcmp(a.data(), b.data(), a.size() * sizeof(float)) == 0;
}

SolveConfig river_config() {
  SolveConfig config;
  config.game = "nlhe";
  config.board = "9c 5d Jc 7s 2h";
  config.pot = 60;
  config.isomorphism = false;
  const char* range =
      "AA,KK,QQ,JJ,TT,99,88,77,66,55,AKs,AQs,AJs,ATs,A5s,A4s,KQs,KJs,QJs,JTs,T9s,98s,87s,"
      "AKo,AQo,AJo,KQo";
  config.players.push_back({"OOP", 200, range});
  config.players.push_back({"IP", 200, range});
  StreetSizing sizing;
  sizing.oop.bets = {60.0};
  sizing.ip.bets = {60.0};
  sizing.oop.raises = {100.0};
  sizing.ip.raises = {100.0};
  sizing.max_raises = 2;
  config.flop_sizing = sizing;
  config.turn_sizing = sizing;
  config.river_sizing = sizing;
  config.threads = 0;
  return config;
}

SampledConfig pinned_cfg(bool row_ev) {
  SampledConfig c;
  c.enabled = true;
  c.seed = 20261208;
  c.batch = 256;
  c.lanes = 8;
  c.hero = HeroMode::Pinned;
  c.update = UpdateScheme::External;
  c.range_deal = true;
  c.row_ev = row_ev;
  return c;
}

SolveConfig plo_flop_config() {
  SolveConfig config;
  config.game = "plo";
  config.board = "Qs Jh 2h";
  config.pot = 100;
  config.isomorphism = false;
  config.players.push_back({"OOP", 400, "AKQT, JJ99, 7766, QQ:0.5"});
  config.players.push_back({"IP", 400, "KKTT, AT98, QQ66, 9876"});
  StreetSizing flop, later;
  flop.oop.bets = {50.0};
  flop.ip.bets = {50.0};
  flop.oop.raises = {100.0};
  flop.ip.raises = {100.0};
  flop.max_raises = 2;
  later.oop.bets = {100.0};
  later.ip.bets = {100.0};
  later.max_raises = 1;
  config.flop_sizing = flop;
  config.turn_sizing = later;
  config.river_sizing = later;
  config.threads = 0;
  config.raw = nlohmann::json::object();
  return config;
}

SampledConfig plo_cfg(bool row_ev) {
  SampledConfig c = pinned_cfg(row_ev);
  c.seed = 7;
  c.abstraction.enabled = true;
  c.abstraction.method = "levels";
  c.abstraction.flop = AbstractionConfig::kClasses;
  c.abstraction.turn = AbstractionConfig::kClasses;
  c.abstraction.river = AbstractionConfig::kClasses;
  return c;
}

}  // namespace

TEST_CASE("row EVs change nothing the solve computes, and are bitwise the same at any thread count") {
  const SolveConfig config = river_config();
  NlhePostflopGame game(config);
  const std::uint64_t kIters = 8192;

  SampledCfrSolver plain(game, game, pinned_cfg(false), 4);
  plain.run(kIters);
  CHECK(plain.ev_store().empty());
  CHECK_FALSE(plain.row_ev());

  SampledCfrSolver one(game, game, pinned_cfg(true), 1);
  one.run(kIters);
  SampledCfrSolver eight(game, game, pinned_cfg(true), 8);
  eight.run(kIters);
  REQUIRE(one.row_ev());
  // An observer: the regrets and the average strategy are the plain solve's.
  CHECK(same_bits(plain.regrets(), one.regrets()));
  CHECK(same_bits(plain.strategy_sums(), one.strategy_sums()));
  // And its own numbers do not depend on the threads.
  REQUIRE(!one.ev_sums().empty());
  CHECK(same_bits(one.ev_sums(), eight.ev_sums()));
  CHECK(same_bits(one.ev_weights(), eight.ev_weights()));

  // Slicing on batch boundaries and a checkpoint restore are exact too.
  SampledCfrSolver first(game, game, pinned_cfg(true), 4);
  first.run(kIters / 2);
  SampledCfrSolver second(game, game, pinned_cfg(true), 4);
  second.restore(first.iteration(), first.store(), first.ev_store(), first.frozen_seats(),
                 first.frozen_rows());
  second.run(kIters / 2);
  CHECK(same_bits(one.ev_sums(), second.ev_sums()));
  CHECK(same_bits(one.ev_weights(), second.ev_weights()));
  // The canonical arrays restore the same state (a version-1 style restore).
  SampledCfrSolver third(game, game, pinned_cfg(true), 4);
  third.restore_canonical(first.iteration(), first.regrets(), first.strategy_sums(),
                          first.ev_sums(), first.ev_weights(), first.frozen_seats(),
                          first.frozen_rows());
  third.run(kIters / 2);
  CHECK(same_bits(one.ev_sums(), third.ev_sums()));
  // A checkpoint without the EV store is not this solve's.
  SampledCfrSolver refuses(game, game, pinned_cfg(true), 4);
  CHECK_THROWS(refuses.restore(plain.iteration(), plain.store(), plain.ev_store(),
                               plain.frozen_seats(), plain.frozen_rows()));
}

TEST_CASE("row EVs are the game's: a fold is the chips put in, and the root's mean is the profile's value") {
  const SolveConfig config = river_config();
  NlhePostflopGame game(config);
  SampledCfrSolver solver(game, game, pinned_cfg(true), 8);
  solver.run(1500000);
  const PublicTree& tree = game.tree();

  // Every row's EV for folding is exactly minus what the seat has put in
  // since the root: each visit's fold value is that constant times the
  // visit's weight, so the ratio is the constant to float rounding.
  std::vector<float> ev, weight;
  std::size_t folds = 0, visited = 0, rows_total = 0;
  for (NodeId id = 0; id < tree.size(); ++id) {
    const Node& node = tree[id];
    if (node.kind != NodeKind::Decision) continue;
    REQUIRE(solver.bucket_action_ev(solver.indexer().group(node.decision_index), ev, weight));
    REQUIRE(ev.size() == weight.size() * node.num_children);
    for (std::size_t r = 0; r < weight.size(); ++r) {
      ++rows_total;
      if (!(weight[r] > 0.0f)) continue;
      ++visited;
      CHECK(weight[r] <= 1.0f + 1e-5f);
      for (std::uint16_t a = 0; a < node.num_children; ++a) {
        const Node& child = tree[node.first_child + a];
        const double got = ev[r * node.num_children + a];
        // No action is worth more than the pot it can win or less than the
        // stack it can lose.
        CHECK(got <= static_cast<double>(config.pot) + 200.0 + 1e-3);
        CHECK(got >= -200.0 - 1e-3);
        if (child.kind == NodeKind::Terminal && child.terminal_kind == TerminalKind::Fold &&
            child.fold_winner != node.actor) {
          CHECK(got == doctest::Approx(-static_cast<double>(child.commit[node.actor])).epsilon(1e-4));
          ++folds;
        }
      }
    }
  }
  CHECK(folds > 0);
  CHECK(visited > rows_total / 2);

  // The root's rows hold every deal's weight, so their weights are shares
  // that sum to one, and the weighted mean of what each row's strategy makes
  // of its action EVs is the first seat's value - the exact one of the
  // average profile, to the sampling noise of an average over the iterates.
  const Node& root = tree[tree.root()];
  REQUIRE(root.kind == NodeKind::Decision);
  REQUIRE(solver.bucket_action_ev(solver.indexer().group(root.decision_index), ev, weight));
  std::vector<float> sigma;
  solver.bucket_strategy(solver.indexer().group(root.decision_index), sigma);
  double share = 0.0, mean = 0.0;
  for (std::size_t r = 0; r < weight.size(); ++r) {
    share += weight[r];
    for (std::uint16_t a = 0; a < root.num_children; ++a) {
      mean += static_cast<double>(weight[r]) * sigma[r * root.num_children + a] *
              ev[r * root.num_children + a];
    }
  }
  CHECK(share == doctest::Approx(1.0).epsilon(1e-4));
  const BrResult br = compute_best_response(game, solver);
  MESSAGE("root value by row EVs " << mean << ", exact under the average profile " << br.ev[root.actor]
                                   << " (pot " << config.pot << ", nashconv " << br.nashconv() << ")");
  CHECK(std::abs(mean - br.ev[root.actor]) < 0.01 * static_cast<double>(config.pot));
}

TEST_CASE("a row a hundred million visits old still takes every deal") {
  // The master's sums are floats that grow with the square of the deal count
  // (the fold's linear weight), so after N visits one more visit is 2/N of
  // the row's sum - under half an ulp past about 2^24 visits. Folded one log
  // entry at a time, such a row stopped moving: on a three-way flop at 1.43
  // billion deals a narrow range's root row weights came out 46% short, its
  // row EVs 1.85 times too big, and its strategy sums had stopped following
  // the solve. The rows above the first deal are the ones every deal visits,
  // so the pinned walk keeps their sums per lane and the master takes one
  // addition a cell a batch (SampledCfrSolver::fold_hot).
  //
  // A hundred million real visits are minutes, so the state is made instead:
  // a short solve's sums scaled to what 1.43 billion deals would have left,
  // restored at that deal count, and run on. The six root rows of a seat
  // holding only aces take every deal.
  SolveConfig config = river_config();
  config.players[0].range = "AA";
  NlhePostflopGame game(config);
  SampledConfig sc = pinned_cfg(true);
  sc.batch = 4096;
  const std::uint64_t kBatches = 50;
  const std::uint64_t kDeals = kBatches * sc.batch;
  const std::uint64_t kLate = 350000ull * sc.batch;  // 1,433,600,000 deals in

  const PublicTree& tree = game.tree();
  const Node& root = tree[tree.root()];
  REQUIRE(root.kind == NodeKind::Decision);
  REQUIRE(root.actor == 0);

  // Every deal's weight reaches the root twice: as the row's EV weight on the
  // actor's own walk, and as the row's strategy weight (over its actions) on
  // the other seat's.
  const auto root_strategy_weight = [&](const SampledCfrSolver& s) {
    const std::uint32_t group = s.indexer().group(root.decision_index);
    std::vector<float> ev, weight;
    REQUIRE(s.bucket_action_ev(group, ev, weight));
    const std::size_t cells = weight.size() * root.num_children;
    const std::size_t first = s.indexer().group_offset[group];
    double total = 0.0;
    for (std::size_t c = 0; c < cells; ++c) {
      total += static_cast<double>(s.store()[2 * (first + c) + 1]);
    }
    return total;
  };
  // What kDeals deals after `from` fold in, for a mean deal weight of one.
  const auto linear_weight = [&](std::uint64_t from) {
    double total = 0.0;
    for (std::uint64_t b = 1; b <= kBatches; ++b) {
      total += static_cast<double>(static_cast<float>(static_cast<double>(from + b * sc.batch))) *
               static_cast<double>(sc.batch);
    }
    return total;
  };

  SampledCfrSolver early(game, game, sc, 8);
  early.run(kDeals);
  const double mean_weight = early.row_ev_total() / linear_weight(0);
  REQUIRE(mean_weight > 0.0);
  CHECK(root_strategy_weight(early) == doctest::Approx(early.row_ev_total()).epsilon(1e-3));

  const double ratio = static_cast<double>(kLate) / static_cast<double>(kDeals);
  const double scale = ratio * ratio;
  std::vector<float> store = early.store();
  std::vector<float> ev_store = early.ev_store();
  for (std::size_t i = 1; i < store.size(); i += 2) {
    store[i] = static_cast<float>(static_cast<double>(store[i]) * scale);
  }
  for (float& v : ev_store) v = static_cast<float>(static_cast<double>(v) * scale);

  SampledCfrSolver late(game, game, sc, 8);
  late.restore(kLate, store, ev_store, early.frozen_seats(), early.frozen_rows());
  const double ev_before = late.row_ev_total();
  const double strategy_before = root_strategy_weight(late);
  late.run(kDeals);
  const double expected = mean_weight * linear_weight(kLate);
  const double ev_added = late.row_ev_total() - ev_before;
  const double strategy_added = root_strategy_weight(late) - strategy_before;
  MESSAGE("root rows " << kLate << " deals in: " << kDeals << " more should add " << expected
                       << "; the row weights took " << ev_added << ", the strategy sums "
                       << strategy_added << " (one deal is "
                       << static_cast<double>(kLate) * mean_weight / (ev_before / 6.0)
                       << " of a row's sum)");
  CHECK(ev_added == doctest::Approx(expected).epsilon(0.01));
  CHECK(strategy_added == doctest::Approx(expected).epsilon(0.01));
}

TEST_CASE("row EVs agree with the exact per-hand EVs of the average profile, node by node") {
  // Without an abstraction a row is a hand, so each row's EVs can be held to
  // the exact pass's (the per-hand export of the same solve): the same
  // convention, at every decision of the tree, for both seats.
  //
  // The two are the same number only where the seat's own play leads. A row
  // EV is "take the action, then play as the solve was playing"; the exact
  // pass is "take it, then play the AVERAGE strategy", and below an action
  // the seat never takes the average holds whatever the first iterations
  // left there (it is weighted by the seat's own reach, which is zero). So
  // the comparison is over the cells on the actor's own path - a hand it
  // arrives with, an action it takes - where what is left is sampling noise:
  // a cell twenty thousand deals stand behind is within a chip or so of a
  // 60-chip pot. Off that path the gap is tens of chips and the row EV is
  // the better number; it is printed, not held to anything.
  SolveConfig config = river_config();
  config.raw = nlohmann::json::object();
  NlhePostflopGame game(config);
  SampledCfrSolver solver(game, game, pinned_cfg(true), 8);
  const std::uint64_t kDeals = 3000000;
  solver.run(kDeals);
  SolveStats stats;
  stats.iterations = kDeals;
  const std::filesystem::path dir = std::filesystem::temp_directory_path() / "engine_row_ev";
  std::filesystem::create_directories(dir);
  const std::string path = (dir / "river_exact.hta").string();
  LocalStore store;
  write_artifact(store, path, game, solver, config, stats);
  ArtifactReader reader(store, path);
  REQUIRE_FALSE(reader.bucketed());
  REQUIRE(reader.metadata().value("per_hand_ev", false));

  const PublicTree& tree = game.tree();
  const double pot = static_cast<double>(config.pot);
  std::vector<float> ev, weight;
  double mass = 0.0, abs_mass = 0.0, worst_busy = 0.0;
  double on_mass = 0.0, on_abs = 0.0, on_worst = 0.0;
  std::size_t busy = 0, on_busy = 0;
  for (NodeId id = 0; id < tree.size(); ++id) {
    const Node& node = tree[id];
    if (node.kind != NodeKind::Decision) continue;
    const ArtifactNodeData exact = reader.read_node(id);
    REQUIRE(solver.bucket_action_ev(solver.indexer().group(node.decision_index), ev, weight));
    const auto map = solver.indexer().map(node.decision_index);
    const ArtifactSeatData& actor = exact.seats[exact.actor];
    for (std::size_t i = 0; i < actor.idx.size(); ++i) {
      const std::size_t row = map[actor.idx[i]];
      const double visits = static_cast<double>(weight[row]) * static_cast<double>(kDeals);
      if (!(visits > 0.0)) continue;
      for (std::size_t k = 0; k < exact.num_actions; ++k) {
        const double diff = std::abs(static_cast<double>(ev[row * exact.num_actions + k]) -
                                     static_cast<double>(exact.action_ev[i * exact.num_actions + k]));
        mass += visits;
        abs_mass += visits * diff;
        if (visits >= 20000.0) {
          ++busy;
          worst_busy = std::max(worst_busy, diff);
        }
        if (actor.reach[i] >= 0.05f && exact.strategy[i * exact.num_actions + k] >= 0.05f) {
          on_mass += visits;
          on_abs += visits * diff;
          if (visits >= 20000.0) {
            ++on_busy;
            on_worst = std::max(on_worst, diff);
          }
        }
      }
    }
  }
  REQUIRE(mass > 0.0);
  MESSAGE("row EV against exact, every cell: visit-weighted mean gap "
          << abs_mass / mass << " chips, worst of " << busy << " busy cells " << worst_busy << " (pot "
          << pot << ")");
  MESSAGE("on the actor's own path: mean gap " << on_abs / on_mass << ", worst of " << on_busy
                                                 << " busy cells " << on_worst);
  CHECK(on_busy > 100);
  CHECK(on_abs / on_mass < 0.01 * pot);
  CHECK(on_worst < 0.03 * pot);
}

TEST_CASE("row EVs: the estimator bounds the EV log and counts the second store") {
  // A turn tree: the root street's rows are kept as per-lane sums and never
  // enter a log (SampledCfrSolver::fold_hot), so a tree needs a deal for its
  // log to hold anything.
  SolveConfig config = river_config();
  config.board = "9c 5d Jc 7s";
  NlhePostflopGame game(config);
  for (UpdateScheme update : {UpdateScheme::Chance, UpdateScheme::External}) {
    SampledConfig c = pinned_cfg(true);
    c.update = update;
    SampledCfrSolver solver(game, game, c, 4);
    solver.run(4096);
    const std::size_t bound = pinned_ev_log_entries_per_lane(game, c);
    CHECK(solver.max_ev_log_entries() > 0);
    CHECK(solver.max_ev_log_entries() <= bound);
    CHECK(bound <= pinned_log_entries_per_lane(game, c));
    SampledConfig off = c;
    off.row_ev = false;
    const MemoryEstimate with = estimate_memory(game, 4, false, Precision::F32, &c);
    const MemoryEstimate without = estimate_memory(game, 4, false, Precision::F32, &off);
    CHECK(with.regret_strategy_bytes >=
          without.regret_strategy_bytes + 2 * solver.store_total() * sizeof(float) +
              static_cast<std::size_t>(c.lanes) * 2 * bound * 12);
  }
}

TEST_CASE("row EVs travel in the bucketed artifact, and engine spot prints them") {
  SolveConfig config = plo_flop_config();
  const PloPostflopGame game(config);
  SampledCfrSolver solver(game, game, plo_cfg(true), 8);
  const std::uint64_t kDeals = 2000000;
  solver.run(kDeals);
  SolveStats stats;
  stats.iterations = kDeals;
  const std::vector<double> root_ev = solver.sampled_ev(200000, 99);
  stats.ev_chips = root_ev;
  const std::filesystem::path dir = std::filesystem::temp_directory_path() / "engine_row_ev";
  std::filesystem::create_directories(dir);
  const std::string path = (dir / "flop.hta").string();
  const std::string plain_path = (dir / "flop_plain.hta").string();
  LocalStore store;
  config.export_bucketed = true;
  write_artifact(store, path, game, solver, config, stats);
  SampledCfrSolver plain(game, game, plo_cfg(false), 8);
  plain.run(4096);
  write_artifact(store, plain_path, game, plain, config, stats);

  ArtifactReader reader(store, path);
  REQUIRE(reader.bucketed());
  REQUIRE(reader.row_ev());
  CHECK_FALSE(reader.metadata().value("per_hand_ev", true));
  CHECK(reader.metadata().at("row_ev").value("kind", "") == "sampled_row_mean");
  CHECK(reader.metadata().at("row_ev").value("deals", std::uint64_t{0}) == kDeals);
  ArtifactReader plain_reader(store, plain_path);
  CHECK_FALSE(plain_reader.row_ev());
  CHECK_FALSE(plain_reader.metadata().contains("row_ev"));
  // The blobs before their row EVs are the same bytes' worth of strategy: a
  // reader that knows nothing of them reads what it read.
  CHECK_FALSE(plain_reader.read_node(0).row_ev);

  // Every decision node: each of the actor's hands reads its row's EVs.
  const PublicTree& tree = game.tree();
  std::vector<float> ev, weight;
  std::size_t checked = 0, blank = 0;
  for (NodeId id = 0; id < tree.size(); ++id) {
    const Node& node = tree[id];
    if (node.kind != NodeKind::Decision) continue;
    if (checked > 20000) break;
    const ArtifactNodeData data = reader.read_node(id);
    REQUIRE(data.row_ev);
    REQUIRE(solver.bucket_action_ev(solver.indexer().group(node.decision_index), ev, weight));
    const auto map = solver.indexer().map(node.decision_index);
    const ArtifactSeatData& actor = data.seats[data.actor];
    REQUIRE(data.ev_weight.size() == actor.idx.size());
    for (std::size_t i = 0; i < actor.idx.size(); ++i) {
      const std::size_t row = map[actor.idx[i]];
      CHECK(data.ev_weight[i] == weight[row]);
      if (!(weight[row] > 0.0f)) {
        CHECK(std::isnan(actor.ev[i]));
        CHECK(std::isnan(data.action_ev[i * data.num_actions]));
        ++blank;
        continue;
      }
      double mean = 0.0;
      for (std::size_t k = 0; k < data.num_actions; ++k) {
        CHECK(data.action_ev[i * data.num_actions + k] == ev[row * data.num_actions + k]);
        mean += static_cast<double>(data.strategy[i * data.num_actions + k]) *
                ev[row * data.num_actions + k];
      }
      CHECK(actor.ev[i] == doctest::Approx(mean).epsilon(1e-5));
      ++checked;
    }
    for (float v : data.seats[1 - data.actor].ev) CHECK(std::isnan(v));
  }
  CHECK(checked > 0);
  MESSAGE("row EVs read back for " << checked << " hand rows, " << blank << " with no visit");

  // engine spot at the root: the seat to act has an EV per listed hand, the
  // two seats' EVs sum to the pot, and the first seat's is the profile's
  // value as the sampled EV pass measures it.
  SpotOptions options;
  options.response = SpotResponse::Players;
  const nlohmann::json players = spot_json(store, path, options);
  const auto& report = players.at("players_report");
  REQUIRE(report.size() == 2);
  REQUIRE(report[0].at("ev").is_number());
  REQUIRE(report[1].at("ev").is_number());
  // Spot prints money in the artifact's units (chips over the chip scale).
  const double scale = reader.metadata().value("chip_scale", 1.0);
  const double pot = static_cast<double>(config.pot);
  const double seat0 = report[0].at("ev").get<double>() * scale;
  const double seat1 = report[1].at("ev").get<double>() * scale;
  CHECK(seat0 + seat1 == doctest::Approx(pot).epsilon(1e-9));
  MESSAGE("spot seat EVs " << seat0 << " / " << seat1 << " chips, sampled EV pass " << root_ev[0]
                           << " / " << root_ev[1]);
  // A twelve-class range on a bucketed flop is far from settled at two
  // million deals, and a row EV is a mean over the iterates rather than the
  // value of their average, so this is loose; the river case above and the
  // exact comparison are the tight ones.
  CHECK(std::abs(seat0 - root_ev[0]) < 0.05 * pot);
  CHECK(report[0].at("ev_data").size() == 101);

  options.response = SpotResponse::Solution;
  options.limit = 50;
  const nlohmann::json solution = spot_json(store, path, options);
  std::size_t with_ev = 0;
  for (const auto& action : solution.at("action_solutions")) {
    double last = 1e300;
    for (const auto& hand : action.at("hands")) {
      if (hand.at("ev").is_null()) {
        CHECK(hand.at("ev_diff").is_null());
        last = -1e300;  // the hands with no EV come after every hand with one
        continue;
      }
      const double v = hand.at("ev").get<double>();
      CHECK(v <= last);
      last = v;
      ++with_ev;
    }
  }
  CHECK(with_ev > 0);

  // Past the flop the deals thin out, and the two floors show. A row fewer
  // than a hundred deals reached lists no EV for its hands; the seat's EV is
  // still the mean over every row a deal reached, as long as a thousand
  // deals reached the node, and the two seats' still share the pot.
  std::size_t thin_with_seat_ev = 0, nodes_with_seat_ev = 0;
  for (const char* card : {"2c", "5d", "8s", "9h", "Kc", "Ad", "3s", "Th"}) {
    SpotOptions turn;
    turn.flop_actions = "X-X";
    turn.board = std::string("QsJh2h") + card;
    turn.response = SpotResponse::Players;
    const nlohmann::json turn_report = spot_json(store, path, turn).at("players_report");
    turn.response = SpotResponse::Solution;
    turn.limit = 100000;
    turn.show_zero_action_combos = true;
    const nlohmann::json turn_solution = spot_json(store, path, turn);
    bool any_null = false;
    for (const auto& hand : turn_solution.at("action_solutions")[0].at("hands")) {
      any_null = any_null || hand.at("ev").is_null();
    }
    if (!turn_report[0].at("ev").is_number()) {
      CHECK(turn_report[1].at("ev").is_null());
      continue;
    }
    ++nodes_with_seat_ev;
    CHECK((turn_report[0].at("ev").get<double>() + turn_report[1].at("ev").get<double>()) * scale ==
          doctest::Approx(pot).epsilon(1e-9));
    if (any_null) ++thin_with_seat_ev;
  }
  MESSAGE(nodes_with_seat_ev << " of 8 turns have a seat EV, " << thin_with_seat_ev
                             << " of them with hands too thin to list one");
  CHECK(nodes_with_seat_ev > 0);
  CHECK(thin_with_seat_ev > 0);

  // Without row EVs the same documents carry null, as they did.
  options.response = SpotResponse::Players;
  const nlohmann::json none = spot_json(store, plain_path, options);
  CHECK(none.at("players_report")[0].at("ev").is_null());
  CHECK(none.at("players_report")[1].at("ev").is_null());

  // And a street of either, read in one process, is the batch's documents
  // byte for byte - row EVs, thin rows and all (spot_street_check.hpp).
  const street_check::Totals with_evs =
      street_check::check_streets(store, path, "row_ev_flop", {"5c", "Ad"}, 1);
  CHECK(with_evs.streets == 3);
  const street_check::Totals without =
      street_check::check_streets(store, plain_path, "row_ev_plain", {"5c", "Ad"}, 1);
  CHECK(without.streets == 3);
}

TEST_CASE("config: row_ev is the pinned hero's") {
  const auto base = [] {
    nlohmann::json j = {
        {"schema", 1},
        {"game", "plo"},
        {"board", "Qs Jh 2h"},
        {"pot", 100},
        {"players",
         {{{"seat", "OOP"}, {"stack", 400}, {"range", "AKQT"}},
          {{"seat", "IP"}, {"stack", 400}, {"range", "KKTT"}}}},
        {"bet_sizing",
         {{"flop", {{"bets", {50}}}}, {"turn", {{"bets", {100}}}}, {"river", {{"bets", {100}}}}}},
        {"algorithm",
         {{"family", "sampled"},
          {"sampled", {{"abstraction", {{"preset", "monker_plo"}}}, {"row_ev", true}}}}},
        {"budget", {{"iterations", 1000}}},
        {"output", {{"path", "x.hta"}, {"export", "bucketed"}}}};
    return j;
  };
  const SolveConfig on = parse_config(base());
  CHECK(on.sampled.row_ev);
  nlohmann::json off = base();
  off["algorithm"]["sampled"].erase("row_ev");
  CHECK_FALSE(parse_config(off).sampled.row_ev);
  nlohmann::json bad = base();
  bad["algorithm"]["sampled"]["row_ev"] = "yes";
  CHECK_THROWS(parse_config(bad));
}
