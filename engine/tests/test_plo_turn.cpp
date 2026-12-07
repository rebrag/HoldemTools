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
#include "solver/bucket_projection.hpp"
#include "solver/cfr.hpp"
#include "solver/fork_plan.hpp"
#include "solver/infoset_indexer.hpp"
#include "solver/strategy_source.hpp"
#include "solver/updates.hpp"
#include "util/parallel.hpp"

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

// The flop's own hand features on a turn root: what tools/bucket_probe.cpp
// projects an exact turn onto, to rate the part of a flop's abstraction that
// lies below the flop. A turn board's moments are the means of its river
// boards' HS, the levels bucket every street the way a flop solve does, and
// a projection onto per-hand streets is the exact strategy itself.
TEST_CASE("PLO features on a turn root: the turn's moments are its rivers' means") {
  SolveConfig config = plo_turn_config(kOop, kIp, true);
  PloPostflopGame game(config);
  CHECK_FALSE(game.abstraction_supported());
  game.prepare_abstraction_features(0);
  CHECK(game.abstraction_supported());

  const std::uint64_t board = cards_mask(game.board());
  std::vector<double> mean, second;
  std::vector<std::uint8_t> valid;
  game.abstraction_moments(board, mean, second, valid);
  const std::size_t H = mean.size();
  std::vector<double> sum(H, 0.0), sum2(H, 0.0);
  std::vector<int> n(H, 0);
  std::vector<double> rm, rs;
  std::vector<std::uint8_t> rv;
  std::uint64_t bad_river = 0;
  for (int c = 0; c < kNumCards; ++c) {
    if (board & (1ULL << c)) continue;
    game.abstraction_moments(board | (1ULL << c), rm, rs, rv);
    for (std::size_t h = 0; h < H; ++h) {
      // A river card the hand holds blocks it there, and nowhere else.
      const bool holds = (game.universe().masks[h] & (1ULL << c)) != 0;
      if (rv[h] == (holds ? 1 : 0)) ++bad_river;
      if (!rv[h]) continue;
      if (rm[h] < 0.0 || rm[h] > 1.0 || rs[h] != rm[h] * rm[h]) ++bad_river;
      sum[h] += rm[h];
      sum2[h] += rm[h] * rm[h];
      ++n[h];
    }
  }
  CHECK(bad_river == 0);
  std::uint64_t bad_turn = 0;
  for (std::size_t h = 0; h < H; ++h) {
    if (!valid[h] || n[h] != 44) {
      ++bad_turn;
      continue;
    }
    if (std::abs(mean[h] - sum[h] / 44.0) > 1e-6 || std::abs(second[h] - sum2[h] / 44.0) > 1e-6) ++bad_turn;
  }
  CHECK(bad_turn == 0);

  SampledConfig sc;
  sc.enabled = true;
  sc.abstraction.enabled = true;
  sc.abstraction.method = "levels";
  sc.abstraction.turn = 5;
  sc.abstraction.river = 4;
  sc.abstraction.tiers = 2;
  const auto fit = [&](const SampledConfig& c, int threads) {
    InfosetIndexer ix = InfosetIndexer::plan(game, game, c, {}, 0);
    ThreadPool pool(threads);
    ix.fit(game, c, pool);
    return ix;
  };
  const InfosetIndexer ix = fit(sc, 1);
  CHECK(ix.fingerprint() == fit(sc, 8).fingerprint());
  std::uint64_t wrong_rows = 0, out_of_range = 0;
  for (const Node& node : game.tree().nodes) {
    if (node.kind != NodeKind::Decision) continue;
    const std::uint32_t rows = node.street == Street::Turn ? 10u : 4u;
    wrong_rows += ix.rows(node.decision_index) != rows ? 1 : 0;
    const std::uint16_t* map = ix.map(node.decision_index);
    const std::uint8_t* ok = ix.valid(node.decision_index);
    for (std::uint32_t h = 0; h < ix.num_hands; ++h) {
      if (ok[h] && map[h] >= rows) ++out_of_range;
    }
  }
  CHECK(wrong_rows == 0);
  CHECK(out_of_range == 0);

  // Projected onto per-hand streets the strategy is unchanged; onto buckets
  // it is another strategy, whose chips still conserve.
  CfrSolver solver(game, config.update, config.threads, recalc_off());
  solver.run(30);
  const CfrStrategySource exact(solver);
  const BrResult reference = compute_best_response(game, exact);
  SampledConfig per_hand = sc;
  per_hand.abstraction.turn = 0;
  per_hand.abstraction.river = 0;
  const InfosetIndexer identity = fit(per_hand, 4);
  const BrResult same = compute_best_response(game, BucketProjectedSource(game, exact, identity));
  CHECK(same.nashconv() == reference.nashconv());
  const BrResult bucketed = compute_best_response(game, BucketProjectedSource(game, exact, ix));
  CHECK(bucketed.nashconv() != reference.nashconv());
  CHECK(std::abs(bucketed.ev[0] + bucketed.ev[1] - static_cast<double>(config.pot)) < 1e-3);
}

TEST_CASE("PLO features on a river root: one board, its HS and nothing to come") {
  SolveConfig config = plo_turn_config(kOop, kIp, true);
  config.board = "Qs Jh 2h 8d 3c";
  PloPostflopGame game(config);
  game.prepare_abstraction_features(0);
  std::vector<double> mean, second;
  std::vector<std::uint8_t> valid;
  game.abstraction_moments(cards_mask(game.board()), mean, second, valid);
  std::uint64_t counted = 0, bad = 0;
  for (std::size_t h = 0; h < mean.size(); ++h) {
    if (!valid[h]) continue;
    ++counted;
    if (mean[h] < 0.0 || mean[h] > 1.0 || second[h] != mean[h] * mean[h]) ++bad;
  }
  CHECK(counted == mean.size());
  CHECK(bad == 0);
}

// The abstract game on the vectorized core (CfrSolver::tie_rows): the hands
// of one bucket play one strategy, at any thread count, and the solve is
// still a solve of the real game's chips.
TEST_CASE("a tied PLO turn solve plays one strategy per bucket") {
  SolveConfig config = plo_turn_config(kOop, kIp, true);
  PloPostflopGame game(config);
  game.prepare_abstraction_features(0);
  SampledConfig sc;
  sc.enabled = true;
  sc.abstraction.enabled = true;
  sc.abstraction.method = "levels";
  sc.abstraction.turn = 5;
  sc.abstraction.river = 4;
  sc.abstraction.tiers = 2;
  InfosetIndexer ix = InfosetIndexer::plan(game, game, sc, {}, 0);
  ThreadPool pool(4);
  ix.fit(game, sc, pool);

  // CFR+ clamps each cell on its own sign, so a bucket's summed regret would
  // not be its own: refused.
  {
    UpdateConfig plus = config.update;
    plus.rule = UpdateRule::CfrPlus;
    CfrSolver cfr_plus(game, plus, 1, recalc_off());
    CHECK_THROWS(cfr_plus.tie_rows(&ix));
  }

  CfrSolver serial(game, config.update, 1, recalc_off());
  CfrSolver parallel(game, config.update, 8, recalc_off());
  serial.tie_rows(&ix);
  parallel.tie_rows(&ix);
  serial.run(40);
  parallel.run(40);

  std::uint64_t split = 0, differ = 0;
  std::vector<float> a, b;
  for (const Node& node : game.tree().nodes) {
    if (node.kind != NodeKind::Decision) continue;
    const NodeId id = static_cast<NodeId>(&node - game.tree().nodes.data());
    serial.average_strategy(id, a);
    parallel.average_strategy(id, b);
    if (a != b) ++differ;
    const std::uint32_t d = node.decision_index;
    const std::uint16_t* map = ix.map(d);
    const std::uint8_t* ok = ix.valid(d);
    const std::size_t actions = node.num_children;
    std::vector<int> first(ix.rows(d), -1);
    for (std::uint32_t h = 0; h < ix.num_hands; ++h) {
      if (!ok[h]) continue;
      int& f = first[map[h]];
      if (f < 0) {
        f = static_cast<int>(h);
        continue;
      }
      for (std::size_t k = 0; k < actions; ++k) {
        if (a[h * actions + k] != a[static_cast<std::size_t>(f) * actions + k]) {
          ++split;
          break;
        }
      }
    }
  }
  CHECK(differ == 0);
  CHECK(split == 0);
  const BrResult br = compute_best_response(game, serial);
  CHECK(std::abs(br.ev[0] + br.ev[1] - static_cast<double>(config.pot)) < 1e-3);
  CHECK(br.nashconv() == compute_best_response(game, parallel).nashconv());

  // Monker's hand classes merge only what card removal barely tells apart,
  // so their abstract game is nearly the real one and its tied solve must
  // converge about as the exact solve does (under 0.5% of the pot in 150
  // iterations, "PLO turn solves on the vectorized core"), on the same DCFR
  // schedule.
  SampledConfig by_class = sc;
  by_class.abstraction.turn = AbstractionConfig::kClasses;
  by_class.abstraction.river = AbstractionConfig::kClasses;
  InfosetIndexer classes = InfosetIndexer::plan(game, game, by_class, {}, 0);
  classes.fit(game, by_class, pool);
  CfrSolver class_solve(game, config.update, 4, recalc_off());
  class_solve.tie_rows(&classes);
  class_solve.run(150);
  const BrResult class_br = compute_best_response(game, class_solve);
  MESSAGE("tied PLO turn on classes: nashconv " << class_br.nashconv() << " chips");
  CHECK(class_br.nashconv() * 0.5 < 0.01 * static_cast<double>(config.pot));
}

// Frozen rows (CfrSolver::freeze_rows): the turn held at a bucketed solve's
// strategy while the rivers are solved exactly under it, which is what
// bucket_probe --resolve measures.
TEST_CASE("a frozen PLO turn plays its rows and re-solves the rivers under them") {
  SolveConfig config = plo_turn_config(kOop, kIp, true);
  PloPostflopGame game(config);
  game.prepare_abstraction_features(0);
  SampledConfig sc;
  sc.enabled = true;
  sc.abstraction.enabled = true;
  sc.abstraction.method = "levels";
  sc.abstraction.turn = 5;
  sc.abstraction.river = 4;
  sc.abstraction.tiers = 2;
  InfosetIndexer ix = InfosetIndexer::plan(game, game, sc, {}, 0);
  ThreadPool pool(4);
  ix.fit(game, sc, pool);
  CfrSolver blueprint(game, config.update, 4, recalc_off());
  blueprint.tie_rows(&ix);
  blueprint.run(60);
  const BrResult blueprint_br = compute_best_response(game, blueprint);

  const PublicTree& tree = game.tree();
  std::vector<std::vector<float>> turn_rows(tree.num_decision_nodes);
  std::vector<std::vector<float>> all_rows(tree.num_decision_nodes);
  std::size_t turn_nodes = 0;
  for (NodeId id = 0; id < static_cast<NodeId>(tree.size()); ++id) {
    const Node& node = tree[id];
    if (node.kind != NodeKind::Decision) continue;
    blueprint.average_strategy(id, all_rows[node.decision_index]);
    if (node.street != Street::Turn) continue;
    turn_rows[node.decision_index] = all_rows[node.decision_index];
    ++turn_nodes;
  }
  REQUIRE(turn_nodes > 0);
  REQUIRE(turn_nodes < tree.num_decision_nodes);

  // Every node frozen is the blueprint itself, whatever is run.
  {
    CfrSolver all(game, config.update, 4, recalc_off());
    all.freeze_rows(all_rows);
    all.run(5);
    CHECK(compute_best_response(game, all).nashconv() == doctest::Approx(blueprint_br.nashconv()).epsilon(1e-6));
  }

  // Refused: after the first iteration, a row of the wrong width, QRE.
  {
    CfrSolver late(game, config.update, 1, recalc_off());
    late.run(1);
    CHECK_THROWS(late.freeze_rows(turn_rows));
    std::vector<std::vector<float>> wrong = turn_rows;
    for (auto& r : wrong) {
      if (!r.empty()) {
        r.pop_back();
        break;
      }
    }
    CfrSolver narrow(game, config.update, 1, recalc_off());
    CHECK_THROWS(narrow.freeze_rows(wrong));
    QreConfig qre;
    qre.enabled = true;
    qre.lambda = {10.0, 10.0};
    CfrSolver regularized(game, config.update, 1, recalc_off(), {}, qre);
    CHECK_THROWS(regularized.freeze_rows(turn_rows));
  }

  CfrSolver serial(game, config.update, 1, recalc_off());
  CfrSolver parallel(game, config.update, 8, recalc_off());
  serial.freeze_rows(turn_rows);
  parallel.freeze_rows(turn_rows);
  serial.run(150);
  parallel.run(150);
  std::uint64_t differ = 0, moved = 0;
  std::vector<float> a, b, cur;
  for (NodeId id = 0; id < static_cast<NodeId>(tree.size()); ++id) {
    const Node& node = tree[id];
    if (node.kind != NodeKind::Decision) continue;
    serial.average_strategy(id, a);
    parallel.average_strategy(id, b);
    if (a != b) ++differ;
    if (node.street == Street::Turn) {
      serial.current_strategy(id, cur);
      if (a != turn_rows[node.decision_index] || cur != turn_rows[node.decision_index]) ++moved;
    }
  }
  CHECK(differ == 0);
  CHECK(moved == 0);
  const BrResult resolved = compute_best_response(game, serial);
  CHECK(std::abs(resolved.ev[0] + resolved.ev[1] - static_cast<double>(config.pot)) < 1e-3);
  CHECK(resolved.nashconv() == compute_best_response(game, parallel).nashconv());
  // The blueprint's rivers are four buckets a board; re-solved exactly under
  // the same turn they give back about half of what its buckets cost here
  // (29.0 chips of nashconv to 13.6), the turn's own five buckets the rest.
  MESSAGE("PLO turn: tied nashconv " << blueprint_br.nashconv() << ", rivers re-solved "
                                     << resolved.nashconv() << " chips");
  CHECK(resolved.nashconv() < blueprint_br.nashconv());
}
