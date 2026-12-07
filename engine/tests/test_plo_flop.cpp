#include <doctest/doctest.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

#include "cards/cards.hpp"
#include "config/schema.hpp"
#include "eval/hand_eval.hpp"
#include "game/plo_river.hpp"
#include "io/artifact_writer.hpp"
#include "solver/best_response.hpp"
#include "solver/infoset_indexer.hpp"
#include "solver/memory.hpp"
#include "solver/sampled_cfr.hpp"
#include "solver/updates.hpp"
#include "util/parallel.hpp"

// A PLO FLOP on the sampled core: the pinned hero with external sampling over
// hand classes or buckets (engine/docs/plo-plan.md). What is new against the
// turn is the deal - both seats' four cards and a two-card runout drawn from
// the 49 cards the flop leaves, seat 1 conditioned on seat 0 - and a showdown
// read from per-river-board pair tables rather than a vectorized sweep. Each
// is checked against the slow way first; then the solve as a whole, against
// the exact best response the game still offers on a flop.

using namespace engine;

namespace {

const char* kOop = "AKQT, JJ99, 7766, QQ:0.5";
const char* kIp = "KKTT, AT98, QQ66, 9876";

SolveConfig plo_flop_config(bool betting) {
  SolveConfig config;
  config.game = "plo";
  config.board = "Qs Jh 2h";
  config.pot = 100;
  config.isomorphism = false;
  config.players.push_back({"OOP", 400, kOop});
  config.players.push_back({"IP", 400, kIp});
  StreetSizing flop, later;
  if (betting) {
    flop.oop.bets = {50.0};
    flop.ip.bets = {50.0};
    flop.oop.raises = {100.0};
    flop.ip.raises = {100.0};
    flop.max_raises = 2;  // a bet and one raise
    later.oop.bets = {100.0};
    later.ip.bets = {100.0};
    later.max_raises = 1;  // a bet nobody can raise
  }
  config.flop_sizing = flop;
  config.turn_sizing = later;
  config.river_sizing = later;
  config.threads = 0;
  return config;
}

SampledConfig classes_cfg(std::uint64_t seed = 7) {
  SampledConfig c;
  c.enabled = true;
  c.seed = seed;
  c.batch = 256;
  c.lanes = 8;
  c.hero = HeroMode::Pinned;
  c.update = UpdateScheme::External;
  c.range_deal = true;
  c.abstraction.enabled = true;
  c.abstraction.method = "levels";
  c.abstraction.flop = AbstractionConfig::kClasses;
  c.abstraction.turn = AbstractionConfig::kClasses;
  c.abstraction.river = AbstractionConfig::kClasses;
  return c;
}

bool same_bits(const std::vector<float>& a, const std::vector<float>& b) {
  return a.size() == b.size() && std::memcmp(a.data(), b.data(), a.size() * sizeof(float)) == 0;
}

// The PLO showdown value of four hole cards on five board cards, the slow
// way: exactly two from the hand and three from the board, every choice.
std::uint32_t plo_value(const std::uint8_t* hole, const std::vector<Card>& five) {
  std::uint32_t best = 0;
  Card cards[5];
  for (int i = 0; i < 4; ++i) {
    for (int j = i + 1; j < 4; ++j) {
      for (int a = 0; a < 5; ++a) {
        for (int b = a + 1; b < 5; ++b) {
          for (int c = b + 1; c < 5; ++c) {
            cards[0] = static_cast<Card>(hole[i]);
            cards[1] = static_cast<Card>(hole[j]);
            cards[2] = five[static_cast<std::size_t>(a)];
            cards[3] = five[static_cast<std::size_t>(b)];
            cards[4] = five[static_cast<std::size_t>(c)];
            best = std::max(best, evaluate7(cards, 5));
          }
        }
      }
    }
  }
  return best;
}

std::filesystem::path temp_file(const std::string& name, const std::string& body) {
  const std::filesystem::path dir = std::filesystem::temp_directory_path() / "engine_plo_flop";
  std::filesystem::create_directories(dir);
  const std::filesystem::path path = dir / name;
  std::ofstream out(path);
  out << body;
  return path;
}

}  // namespace

TEST_CASE("a PLO flop deals card-disjoint hands, a clean runout and the ranges' pair mass") {
  const SolveConfig config = plo_flop_config(false);
  const PloPostflopGame game(config);
  REQUIRE(game.flop_root());
  const PloUniverse& u = game.universe();
  const std::vector<float>& r0 = game.initial_range(0);
  const std::vector<float>& r1 = game.initial_range(1);
  double total0 = 0.0;
  for (float w : r0) total0 += static_cast<double>(w);
  const std::uint64_t board = cards_mask(game.board());

  const std::uint64_t n = 200000;
  double weight_sum = 0.0;
  std::uint64_t zero = 0, bad = 0;
  for (std::uint64_t t = 0; t < n; ++t) {
    Deal deal;
    double w = 0.0;
    REQUIRE(game.sample_ev_deal(11, t, deal, w));
    if (w == 0.0) {
      ++zero;
      continue;
    }
    const std::uint32_t h0 = deal.hand[0];
    const std::uint32_t h1 = deal.hand[1];
    if (h0 >= static_cast<std::uint32_t>(u.size()) || h1 >= static_cast<std::uint32_t>(u.size())) {
      ++bad;
      continue;
    }
    const std::uint64_t m0 = u.masks[h0];
    const std::uint64_t m1 = u.masks[h1];
    std::uint64_t hole = 0;
    for (int k = 0; k < 8; ++k) hole |= 1ULL << deal.hole[static_cast<std::size_t>(k)];
    const std::uint64_t runout = (1ULL << deal.board[0]) | (1ULL << deal.board[1]);
    // Disjoint hands off the board, each in its seat's range, the hole cards
    // they name, and two distinct runout cards off everything dealt.
    const bool ok = (m0 & m1) == 0 && ((m0 | m1) & board) == 0 && r0[h0] > 0.0f && r1[h1] > 0.0f &&
                    hole == (m0 | m1) && deal.board_count == 2 && deal.board[0] != deal.board[1] &&
                    (runout & (board | m0 | m1)) == 0;
    bad += ok ? 0 : 1;
    if (t < 300) {
      // The weight is seat 0's range total times seat 1's mass on the hands
      // its four cards leave: the inclusion-exclusion, counted directly.
      double mass = 0.0;
      for (std::size_t h = 0; h < u.masks.size(); ++h) {
        if ((u.masks[h] & m0) == 0) mass += static_cast<double>(r1[h]);
      }
      CHECK(w == doctest::Approx(total0 * mass).epsilon(1e-9));
    }
    weight_sum += w;
  }
  CHECK(bad == 0);
  CHECK(zero == 0);
  // Unbiased for the card-disjoint pair mass the exact game normalizes by.
  CHECK(weight_sum / static_cast<double>(n) ==
        doctest::Approx(game.total_profile_weight()).epsilon(0.01));
}

TEST_CASE("a PLO flop deal's showdown strengths are the two-plus-three best hand") {
  const SolveConfig config = plo_flop_config(false);
  const PloPostflopGame game(config);
  std::vector<std::uint32_t> strengths;
  for (std::uint64_t t = 0; t < 3000; ++t) {
    Deal deal;
    double w = 0.0;
    REQUIRE(game.sample_ev_deal(5, t, deal, w));
    if (w == 0.0) continue;
    game.deal_strengths(deal, strengths);
    REQUIRE(strengths.size() == 2);
    std::vector<Card> five = game.board();
    five.push_back(static_cast<Card>(deal.board[0]));
    five.push_back(static_cast<Card>(deal.board[1]));
    for (int s = 0; s < 2; ++s) {
      CHECK(strengths[static_cast<std::size_t>(s)] == plo_value(deal.hole.data() + 4 * s, five));
    }
  }
}

TEST_CASE("a checked-down PLO flop: the sampled deals and the exact tables agree") {
  // No bets: every street is checked through, so the value is the pot times
  // the equity, which the exact best response computes hand by hand over all
  // 1,176 river boards and the deals estimate. Two independent showdowns.
  const SolveConfig config = plo_flop_config(false);
  const PloPostflopGame game(config);
  SampledCfrSolver solver(game, game, classes_cfg(), 8);
  solver.run(256);
  const std::vector<double> sampled = solver.sampled_ev(200000, 3);
  CHECK(sampled[0] + sampled[1] == doctest::Approx(100.0).epsilon(1e-6));

  game.prepare_exact_terminals(8);
  CHECK(game.deferred_exact_bytes() == 0);
  const BrResult br = compute_best_response(game, solver);
  CHECK(br.ev[0] + br.ev[1] == doctest::Approx(100.0).epsilon(1e-4));
  CHECK(std::abs(br.nashconv()) < 1e-3);  // nothing to choose
  // Five standard errors of a per-deal value in [0, 100].
  CHECK(std::abs(br.ev[0] - sampled[0]) < 0.6);
  MESSAGE("checked-down flop: exact " << br.ev[0] << " vs sampled " << sampled[0]);
}

TEST_CASE("a PLO flop solve is bitwise identical at any thread count, and chips conserve") {
  const SolveConfig config = plo_flop_config(true);
  const PloPostflopGame game(config);
  auto solve = [&](int threads) {
    SampledCfrSolver solver(game, game, classes_cfg(), threads);
    solver.run(4096);
    return std::make_pair(solver.regrets(), solver.strategy_sums());
  };
  const auto one = solve(1);
  const auto eight = solve(8);
  REQUIRE(!one.first.empty());
  CHECK(same_bits(one.first, eight.first));
  CHECK(same_bits(one.second, eight.second));

  // The exact best response against the class strategy expanded per hand.
  // Untrained it rates the uniform strategy; trained, the strategy has to be
  // a real one: clearly less exploitable (206 -> 127 chips measured; classes
  // are lossy and 60k deals is little), with its own value the one the deals
  // estimate.
  SampledCfrSolver solver(game, game, classes_cfg(), 8);
  game.prepare_exact_terminals(8);
  const double uniform = compute_best_response(game, solver).nashconv();
  solver.run(60000);
  const std::vector<double> sampled = solver.sampled_ev(200000, 99);
  // Float strategy probabilities: the sum is the pot to float precision.
  CHECK(sampled[0] + sampled[1] == doctest::Approx(100.0).epsilon(1e-6));
  const BrResult br = compute_best_response(game, solver);
  CHECK(br.ev[0] + br.ev[1] == doctest::Approx(100.0).epsilon(1e-4));
  CHECK(br.nashconv() >= 0.0);
  CHECK(br.nashconv() < 0.75 * uniform);
  CHECK(std::abs(br.ev[0] - sampled[0]) < 1.5);
  MESSAGE("PLO flop, classes: nashconv " << uniform << " uniform, " << br.nashconv()
                                         << " after 60k deals; ev " << br.ev[0] << " exact vs "
                                         << sampled[0] << " sampled");
}

TEST_CASE("PLO flop buckets: levels x tiers per street, the same at any thread count") {
  SolveConfig config = plo_flop_config(true);
  config.sampled = classes_cfg();
  AbstractionConfig& ab = config.sampled.abstraction;
  ab.flop = 6;
  ab.turn = 5;
  ab.river = 4;
  ab.tiers = 2;
  const PloPostflopGame game(config);
  const auto fit = [&](int threads) {
    InfosetIndexer ix = InfosetIndexer::plan(game, game, config.sampled, {}, 0);
    ThreadPool pool(threads);
    ix.fit(game, config.sampled, pool);
    return ix;
  };
  const InfosetIndexer one = fit(1);
  const InfosetIndexer eight = fit(8);
  CHECK(one.fingerprint() == eight.fingerprint());
  const PublicTree& tree = game.tree();
  bool streets[3] = {false, false, false};
  // Counted, not asserted per hand: a wrong layout is wrong at every node.
  std::uint64_t wrong_rows = 0, out_of_range = 0, blocked_valid = 0;
  for (const Node& node : tree.nodes) {
    if (node.kind != NodeKind::Decision) continue;
    const std::uint32_t d = node.decision_index;
    // Levels x tiers on the flop and the turn; the river has no second
    // feature (its HS is known), so its rows are the levels alone.
    const std::uint32_t rows = node.street == Street::Flop ? 12u : node.street == Street::Turn ? 10u : 4u;
    wrong_rows += one.rows(d) != rows ? 1 : 0;
    streets[node.street == Street::Flop ? 0 : node.street == Street::Turn ? 1 : 2] = true;
    const std::uint16_t* map = one.map(d);
    const std::uint8_t* valid = one.valid(d);
    for (std::uint32_t h = 0; h < one.num_hands; ++h) {
      if (valid[h] && map[h] >= rows) ++out_of_range;
      // A hand the node's board blocks is never valid there.
      if ((game.universe().masks[h] & node.board_mask) && valid[h]) ++blocked_valid;
    }
  }
  CHECK(wrong_rows == 0);
  CHECK(out_of_range == 0);
  CHECK(blocked_valid == 0);
  CHECK(streets[0]);
  CHECK(streets[1]);
  CHECK(streets[2]);

  // HS is an equity: the moments are in [0, 1] and the second is at least
  // the mean squared (it is a mean of squares).
  std::vector<double> mean, second;
  std::vector<std::uint8_t> valid;
  game.abstraction_moments(cards_mask(game.board()), mean, second, valid);
  std::uint64_t bad = 0, counted = 0;
  for (std::size_t h = 0; h < mean.size(); ++h) {
    if (!valid[h]) continue;
    ++counted;
    if (mean[h] < 0.0 || mean[h] > 1.0 || second[h] < mean[h] * mean[h] - 1e-12) ++bad;
  }
  CHECK(counted > 0);
  CHECK(bad == 0);
}

TEST_CASE("a PLO flop's memory estimate counts the bucket maps, the index and the export") {
  // The estimate for the page's default flop was 0.97 GB against a measured
  // peak of 2.90 GB (2026-12-07): it left out the maps (three bytes per
  // board and hand), the solver's per-node arrays, the fit pass's scratch,
  // and the export's section buffers. Each is now counted from the same
  // arithmetic its allocation is made from, which is what this holds.
  SolveConfig config = plo_flop_config(true);
  config.sampled = classes_cfg();
  AbstractionConfig& ab = config.sampled.abstraction;
  ab.flop = 6;
  ab.turn = 5;
  ab.river = 4;
  ab.tiers = 2;
  const SampledConfig& sc = config.sampled;
  const PloPostflopGame game(config);
  constexpr int kThreads = 4;

  // plan() holds the identity map alone; fit() allocates the others at
  // exactly the size fitted_bytes() counts, so the planned indexer the
  // estimator sees answers for the fitted one the solver holds.
  const InfosetIndexer planned = InfosetIndexer::plan(game, game, sc, {}, 0);
  CHECK(planned.map_storage.size() == planned.num_hands);
  SampledCfrSolver solver(game, game, sc, kThreads);
  const InfosetIndexer& fitted = solver.indexer();
  const std::size_t map_cells = static_cast<std::size_t>(fitted.num_maps) * fitted.num_hands;
  REQUIRE(fitted.num_maps > 1);
  CHECK(fitted.map_storage.size() == map_cells);
  CHECK(fitted.map_storage.capacity() == map_cells);
  CHECK(fitted.valid_storage.capacity() == map_cells);
  CHECK(planned.fitted_bytes() == fitted.fitted_bytes());
  CHECK(fitted.fitted_bytes() > 3 * map_cells);

  const MemoryEstimate est =
      estimate_memory(game, kThreads, false, Precision::F32, &sc, true, false);
  CHECK(est.index_bytes == SampledCfrSolver::index_bytes(game, fitted, sc, 0));
  CHECK(est.index_bytes > fitted.fitted_bytes());
  CHECK(est.export_bytes == bucketed_export_bytes(game, fitted));
  // No best response, so the only workspace is the fit pass: one board's
  // scratch per worker, the game's feature call included.
  const std::size_t fit = planned.fit_workspace_bytes(game, sc, kThreads);
  CHECK(est.workspace_bytes == fit);
  CHECK(fit >= kThreads * game.abstraction_feature_bytes(Street::Flop));
  CHECK(est.total() == est.regret_strategy_bytes + est.tree_bytes + est.showdown_bytes +
                           est.recalc_bytes + est.workspace_bytes + est.export_bytes +
                           est.index_bytes);
  // A best response's arenas and the fit pass never coexist: the larger
  // stands for both.
  const MemoryEstimate with_br =
      estimate_memory(game, kThreads, false, Precision::F32, &sc, true, true);
  CHECK(with_br.workspace_bytes >= fit);
}

TEST_CASE("config: a PLO flop is the sampled core's, with the pinned hero") {
  const std::string base = R"({
    "schema": 1, "game": "plo", "board": "BOARD", "pot": 100, "chip_scale": 100,
    "players": [{"seat": "OOP", "stack": 400, "range": "AA"},
                {"seat": "IP", "stack": 400, "range": "KK"}],
    "bet_sizing": {"flop": {"bets": [50], "max_raises": 1},
                   "turn": {"bets": [50], "max_raises": 1},
                   "river": {"bets": [50], "max_raises": 1}},
    "algorithm": ALGO,
    "budget": {"iterations": 100},
    "output": {"path": "out/x.hta", "export": "bucketed"}
  })";
  const auto make = [&](const std::string& name, const std::string& board, const std::string& algo,
                        const std::string& bet_sizing = "") {
    std::string body = base;
    body.replace(body.find("BOARD"), 5, board);
    body.replace(body.find("ALGO"), 4, algo);
    if (!bet_sizing.empty()) {
      const std::size_t at = body.find("\"bet_sizing\"");
      const std::size_t end = body.find("\"algorithm\"");
      body.replace(at, end - at, bet_sizing + ",\n    ");
    }
    return temp_file(name + ".json", body).string();
  };
  const std::string preset = R"({"family": "sampled", "sampled": {"abstraction": {"preset": "monker_plo"}}})";
  const SolveConfig ok = load_config(make("ok", "Kh 9h 4c", preset));
  CHECK(ok.sampled.enabled);
  CHECK(ok.sampled.hero == HeroMode::Pinned);
  CHECK(ok.sampled.update == UpdateScheme::External);
  CHECK(ok.sampled.range_deal);
  CHECK(ok.sampled.abstraction.method == "levels");
  CHECK(ok.sampled.abstraction.flop == 30);
  CHECK(ok.sampled.abstraction.turn == 30);
  CHECK(ok.sampled.abstraction.river == 30);
  CHECK(ok.sampled.abstraction.tiers == 4);
  const SolveConfig classes = load_config(make(
      "classes", "Kh 9h 4c",
      R"({"family": "sampled", "sampled": {"abstraction": {"method": "levels", "flop": "classes", "turn": 30, "river": 30}}})"));
  CHECK(classes.sampled.abstraction.flop == AbstractionConfig::kClasses);
  CHECK(classes.sampled.abstraction.turn == 30);

  // A flop needs the sampled core; a turn or river refuses it.
  CHECK_THROWS_WITH_AS(load_config(make("vec", "Kh 9h 4c", "{}")), doctest::Contains("sampled core"),
                       std::runtime_error);
  CHECK_THROWS_WITH_AS(load_config(make("turn", "Kh 9h 4c 2d", preset,
                                        R"("bet_sizing": {"turn": {"bets": [50], "max_raises": 1},
                                           "river": {"bets": [50], "max_raises": 1}})")),
                       doctest::Contains("vectorized core"), std::runtime_error);
  // The vectorized hero, no; histogram buckets, no; auto, no.
  CHECK_THROWS(load_config(make(
      "hero", "Kh 9h 4c",
      R"({"family": "sampled", "sampled": {"hero": "vectorized", "abstraction": {"preset": "monker_plo"}}})")));
  CHECK_THROWS(load_config(make(
      "hist", "Kh 9h 4c",
      R"({"family": "sampled", "sampled": {"abstraction": {"method": "histogram", "river": 20}}})")));
  CHECK_THROWS(load_config(make("auto", "Kh 9h 4c", R"({"family": "auto"})")));
}
