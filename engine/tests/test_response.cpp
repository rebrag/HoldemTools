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
#include "solver/best_response.hpp"
#include "solver/sampled_cfr.hpp"

// The TRAINED best response (SampledCfrSolver::respond_to / rate_response):
// the rating for sampled solves that have no exact best response. Every seat
// trains alone against the other seats' average strategy, and the summed
// gain, measured on fresh deals, is a LOWER BOUND on the solve's nashconv.
//
// These are the cases where the exact figure exists, so the bound can be held
// to it from both sides: it must never sit above the exact best response
// (beyond its own standard error), and with enough responder deals it must
// get close to it. Kuhn and Leduc, then a three-seat hold'em river, which is
// the only seat count past two with an exact best response - and bitwise
// identity across thread counts, like every sampled scheme in this engine.
//
// Two starts are held: cold (the responder knows nothing, and may use any row
// layout) and warm (the responder is the solve itself, carried on with every
// other seat frozen - what `engine rate` does by default). And two readouts
// of one responder: each row's most-weighted action, which is the rating, and
// its average strategy beside it. Both are lower bounds.

using namespace engine;

namespace {

SampledConfig cfg(std::uint64_t seed, std::uint32_t batch, std::uint32_t lanes,
                  UpdateScheme update) {
  SampledConfig c;
  c.enabled = true;
  c.seed = seed;
  c.batch = batch;
  c.lanes = lanes;
  c.hero = HeroMode::Pinned;
  c.update = update;
  return c;
}

const char* kRange =
    "AA,KK,QQ,JJ,TT,99,88,77,66,55,"
    "AKs,AQs,AJs,ATs,A5s,A4s,KQs,KJs,QJs,JTs,T9s,98s,87s,"
    "AKo,AQo,AJo,KQo";

SolveConfig river3_config() {
  SolveConfig config;
  config.game = "nlhe";
  config.board = "9c 5d Jc 7s 2h";
  config.pot = 90;
  config.isomorphism = false;
  for (const char* seat : {"S0", "S1", "S2"}) config.players.push_back({seat, 200, kRange});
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

bool same_bits(const std::vector<float>& a, const std::vector<float>& b) {
  return a.size() == b.size() &&
         std::memcmp(a.data(), b.data(), a.size() * sizeof(float)) == 0;
}

bool same_bits(const std::vector<double>& a, const std::vector<double>& b) {
  return a.size() == b.size() &&
         std::memcmp(a.data(), b.data(), a.size() * sizeof(double)) == 0;
}

// The bound against the exact figure: never above it by more than its own
// noise, and at least `floor` of it (0 = not asked: an undertrained responder
// may do worse than the strategy it replaces, and the gain is then negative).
void check_bound(const SampledCfrSolver::ResponseRating& r, const BrResult& exact, double floor) {
  const double nashconv = exact.nashconv();
  CHECK(r.lower_bound <= nashconv + 4.0 * r.lower_bound_se + 1e-6);
  CHECK(r.mixed_lower_bound <= nashconv + 4.0 * r.mixed_lower_bound_se + 1e-6);
  if (floor > 0.0) CHECK(r.lower_bound >= floor * nashconv);
  double gains = 0.0;
  for (double g : r.gain) gains += g;
  CHECK(gains == doctest::Approx(r.lower_bound).epsilon(1e-9));
  for (std::size_t q = 0; q < r.gain.size(); ++q) {
    // Seat by seat as well: a responder cannot beat its seat's best response.
    CHECK(r.gain[q] <= exact.br_value[q] - exact.ev[q] + 4.0 * r.gain_se[q] + 1e-6);
  }
}

}  // namespace

TEST_CASE("trained best response: Kuhn converges to the exact figure, both schemes") {
  toy::KuhnGame game;
  // A solve stopped early, so there is something to find: a few thousand
  // deals leave Kuhn several percent of the pot exploitable.
  SampledConfig sc = cfg(20260830, 32, 4, UpdateScheme::External);
  SampledCfrSolver source(game, game, sc);
  source.run(2048);
  const BrResult exact = compute_best_response(game, source);
  REQUIRE(exact.nashconv() > 0.01);

  for (UpdateScheme update : {UpdateScheme::External, UpdateScheme::Chance}) {
    SampledCfrSolver responder(game, game, cfg(77, 32, 4, update));
    responder.respond_to(source);
    responder.run(200000);
    const auto r = responder.rate_response(200000, 991);
    MESSAGE("kuhn " << std::string(update == UpdateScheme::External ? "external" : "chance")
                    << ": trained bound " << r.lower_bound << " +- " << r.lower_bound_se
                    << " against exact " << exact.nashconv());
    check_bound(r, exact, 0.97);
    // The source's own values are the EV pass's, and conserve.
    CHECK(r.ev[0] + r.ev[1] == doctest::Approx(2.0).epsilon(1e-5));
    CHECK(std::abs(r.ev[0] - exact.ev[0]) < 0.02);
  }
}

TEST_CASE("trained best response: an untrained profile is rated at its exact nashconv") {
  // The source never iterates: every row is uniform, the most exploitable
  // profile there is, and the bound has the most to find.
  toy::KuhnGame game;
  SampledCfrSolver source(game, game, cfg(1, 32, 4, UpdateScheme::External));
  const BrResult exact = compute_best_response(game, source);
  SampledCfrSolver responder(game, game, cfg(77, 32, 4, UpdateScheme::External));
  responder.respond_to(source);
  responder.run(200000);
  const auto r = responder.rate_response(200000, 991);
  MESSAGE("kuhn uniform: trained bound " << r.lower_bound << " against exact "
                                         << exact.nashconv());
  check_bound(r, exact, 0.98);
}

TEST_CASE("trained best response: Leduc approaches the exact figure as responder deals grow") {
  toy::LeducGame game;
  SampledCfrSolver source(game, game, cfg(20260830, 32, 4, UpdateScheme::External));
  source.run(20000);
  const BrResult exact = compute_best_response(game, source);
  REQUIRE(exact.nashconv() > 0.05);

  SampledCfrSolver responder(game, game, cfg(77, 64, 4, UpdateScheme::External));
  responder.respond_to(source);
  std::vector<double> curve;
  for (const std::uint64_t mark : {20000ULL, 200000ULL, 2000000ULL}) {
    responder.run(mark - responder.response_deals());
    const auto r = responder.rate_response(200000, 991);
    MESSAGE("leduc cold at " << mark << " responder deals: trained bound " << r.lower_bound
                             << " +- " << r.lower_bound_se << " (mixed readout "
                             << r.mixed_lower_bound << ") against exact " << exact.nashconv());
    check_bound(r, exact, 0.0);
    curve.push_back(r.lower_bound);
  }
  CHECK(curve.back() > curve.front());
  CHECK(curve.back() >= 0.93 * exact.nashconv());

  // Warm: the solve carried on. It is rated before it trains at all - the
  // solve's own average, each row played pure, already a deviation worth
  // something - and from there it must rise to the exact figure too.
  SampledCfrSolver warm(game, game, cfg(77, 64, 4, UpdateScheme::External));
  warm.respond_to(source, true);
  CHECK(warm.response_deals() == 0);
  CHECK(warm.iteration() == source.iteration());
  std::vector<double> warm_curve;
  for (const std::uint64_t mark : {0ULL, 20000ULL, 200000ULL, 2000000ULL}) {
    warm.run(mark - warm.response_deals());
    CHECK(warm.response_deals() == mark);
    const auto r = warm.rate_response(200000, 991);
    MESSAGE("leduc warm at " << mark << " responder deals: trained bound " << r.lower_bound
                             << " +- " << r.lower_bound_se << " (mixed readout "
                             << r.mixed_lower_bound << ") against exact " << exact.nashconv());
    check_bound(r, exact, 0.0);
    if (mark == 0) {
      // Untrained, the mixed readout IS the solve's average: no gain at all.
      CHECK(std::abs(r.mixed_lower_bound) < 1e-9);
    }
    warm_curve.push_back(r.lower_bound);
  }
  CHECK(warm_curve.back() > warm_curve.front());
  CHECK(warm_curve.back() >= 0.93 * exact.nashconv());
}

TEST_CASE("trained best response: a three-seat hold'em river sits under the exact best response") {
  // Three seats is the one count past two with an exact best response, and
  // the count the bound exists to go beyond.
  const SolveConfig config = river3_config();
  NlhePostflopGame game(config);
  SampledConfig sc = cfg(20260920, 256, 16, UpdateScheme::External);
  sc.range_deal = true;
  SampledCfrSolver source(game, game, sc, config.threads);
  source.run(60000);
  const BrResult exact = compute_best_response(game, source);
  REQUIRE(exact.nashconv() > 0.5);

  SampledConfig rc = cfg(4242, 256, 16, UpdateScheme::External);
  rc.range_deal = true;
  SampledCfrSolver responder(game, game, rc, config.threads);
  responder.respond_to(source);
  std::vector<double> curve;
  for (const std::uint64_t mark : {50000ULL, 400000ULL, 3200000ULL}) {
    responder.run(mark - responder.response_deals());
    const auto r = responder.rate_response(100000, 991);
    MESSAGE("3-way river cold at " << mark << " responder deals: trained bound " << r.lower_bound
                                   << " +- " << r.lower_bound_se << " (mixed readout "
                                   << r.mixed_lower_bound << ") against exact "
                                   << exact.nashconv() << " (pot " << config.pot << ")");
    check_bound(r, exact, 0.0);
    double sum = 0.0;
    for (double v : r.ev) sum += v;
    CHECK(std::abs(sum - static_cast<double>(config.pot)) < 1e-3);
    curve.push_back(r.lower_bound);
  }
  CHECK(curve.back() > curve.front());
  CHECK(curve.back() >= 0.8 * exact.nashconv());

  SampledCfrSolver warm(game, game, rc, config.threads);
  warm.respond_to(source, true);
  std::vector<double> warm_curve;
  for (const std::uint64_t mark : {0ULL, 50000ULL, 400000ULL, 3200000ULL}) {
    warm.run(mark - warm.response_deals());
    const auto r = warm.rate_response(100000, 991);
    MESSAGE("3-way river warm at " << mark << " responder deals: trained bound " << r.lower_bound
                                   << " +- " << r.lower_bound_se << " (mixed readout "
                                   << r.mixed_lower_bound << ") against exact "
                                   << exact.nashconv());
    check_bound(r, exact, 0.0);
    warm_curve.push_back(r.lower_bound);
  }
  // Before any training a warm responder already has a deviation in hand,
  // which a cold one at 50,000 deals does not.
  CHECK(warm_curve.front() > 0.0);
  CHECK(warm_curve.front() > curve.front());
  CHECK(warm_curve.back() > warm_curve.front());
  CHECK(warm_curve.back() >= 0.8 * exact.nashconv());
}

TEST_CASE("trained best response: training and rating are bitwise identical at any thread count") {
  const SolveConfig config = river3_config();
  NlhePostflopGame game(config);
  SampledConfig sc = cfg(20260920, 256, 16, UpdateScheme::External);
  sc.range_deal = true;
  SampledCfrSolver source(game, game, sc, config.threads);
  source.run(8192);

  struct Out {
    std::vector<float> regrets, sums;
    SampledCfrSolver::ResponseRating rating;
  };
  for (UpdateScheme update : {UpdateScheme::External, UpdateScheme::Chance}) {
    for (bool warm : {false, true}) {
      auto run = [&](int threads, std::uint32_t shards) {
        SampledConfig rc = cfg(4242, 64, 8, update);
        rc.range_deal = true;
        rc.fold_shards = shards;
        SampledCfrSolver responder(game, game, rc, threads);
        responder.respond_to(source, warm);
        responder.run(8192);
        return Out{responder.regrets(), responder.strategy_sums(),
                   responder.rate_response(5000, 991)};
      };
      const Out one = run(1, 1);
      const Out eight = run(8, 64);
      CHECK(same_bits(one.regrets, eight.regrets));
      CHECK(same_bits(one.sums, eight.sums));
      CHECK(same_bits(one.rating.ev, eight.rating.ev));
      CHECK(same_bits(one.rating.response_ev, eight.rating.response_ev));
      CHECK(same_bits(one.rating.gain, eight.rating.gain));
      CHECK(same_bits(one.rating.gain_se, eight.rating.gain_se));
      CHECK(same_bits(one.rating.mixed_gain, eight.rating.mixed_gain));
      CHECK(one.rating.lower_bound == eight.rating.lower_bound);
      CHECK(one.rating.lower_bound_se == eight.rating.lower_bound_se);
      CHECK(one.rating.mixed_lower_bound == eight.rating.mixed_lower_bound);
      CHECK(one.rating.mixed_lower_bound_se == eight.rating.mixed_lower_bound_se);
    }
  }
}

TEST_CASE("trained best response: what it refuses") {
  toy::KuhnGame game;
  SampledConfig pinned = cfg(1, 32, 4, UpdateScheme::External);
  SampledCfrSolver source(game, game, pinned);
  source.run(64);
  {
    // The vectorized hero has no responder walk.
    SampledConfig vec = pinned;
    vec.hero = HeroMode::Vectorized;
    SampledCfrSolver responder(game, game, vec);
    CHECK_THROWS(responder.respond_to(source));
  }
  {
    // Another game object, even of the same game.
    toy::KuhnGame other;
    SampledCfrSolver responder(other, other, pinned);
    CHECK_THROWS(responder.respond_to(source));
  }
  {
    SampledCfrSolver responder(game, game, pinned);
    CHECK_THROWS(responder.respond_to(responder));
    CHECK_THROWS(responder.rate_response(10, 1));  // not a responder yet
    responder.respond_to(source);
    responder.run(64);
    // A responder is not a solve to respond to.
    SampledCfrSolver second(game, game, pinned);
    CHECK_THROWS(second.respond_to(responder));
  }
  {
    // A source on the vectorized hero is fine: only its sums are read.
    SampledConfig vec = pinned;
    vec.hero = HeroMode::Vectorized;
    vec.update = UpdateScheme::Chance;
    SampledCfrSolver vsource(game, game, vec);
    vsource.run(2048);
    const BrResult exact = compute_best_response(game, vsource);
    SampledCfrSolver responder(game, game, pinned);
    responder.respond_to(vsource);
    responder.run(100000);
    const auto r = responder.rate_response(100000, 991);
    CHECK(r.lower_bound <= exact.nashconv() + 4.0 * r.lower_bound_se + 1e-6);
    CHECK(r.lower_bound >= 0.9 * exact.nashconv() - 1e-3);
    // But never warm: its strategy sums are not a pinned walk's.
    SampledCfrSolver warm(game, game, pinned);
    CHECK_THROWS(warm.respond_to(vsource, true));
  }
}

TEST_CASE("trained best response: a responder may use another row layout than the solve's") {
  // The solve is bucketed on the river; one responder shares its buckets and
  // one keeps a row a hand. Each is a lower bound within ITS layout, so the
  // per-hand one may find what the bucketed one cannot, and neither may pass
  // the exact best response, which is per hand.
  const SolveConfig config = river3_config();
  NlhePostflopGame game(config);
  SampledConfig sc = cfg(20260920, 256, 16, UpdateScheme::External);
  sc.range_deal = true;
  sc.abstraction.enabled = true;
  sc.abstraction.method = "equity";
  sc.abstraction.river = 6;
  SampledCfrSolver source(game, game, sc, config.threads);
  source.run(400000);
  const BrResult exact = compute_best_response(game, source);

  SampledConfig same = sc;
  same.seed = 4242;
  SampledCfrSolver bucketed(game, game, same, config.threads);
  bucketed.respond_to(source, true);
  bucketed.run(800000);
  const auto in_layout = bucketed.rate_response(100000, 991);

  SampledConfig per_hand = cfg(4242, 256, 16, UpdateScheme::External);
  per_hand.range_deal = true;
  SampledCfrSolver wide(game, game, per_hand, config.threads);
  // Not warm: the rows are not the solve's.
  CHECK_THROWS(wide.respond_to(source, true));
  wide.respond_to(source);
  wide.run(3200000);
  const auto out_of_layout = wide.rate_response(100000, 991);
  MESSAGE("bucketed 3-way river: within the solve's buckets " << in_layout.lower_bound << " +- "
          << in_layout.lower_bound_se << ", a row a hand " << out_of_layout.lower_bound << " +- "
          << out_of_layout.lower_bound_se << ", exact " << exact.nashconv());
  check_bound(in_layout, exact, 0.0);
  check_bound(out_of_layout, exact, 0.0);
  // What six buckets hide from the solve, a per-hand responder finds.
  CHECK(out_of_layout.lower_bound > in_layout.lower_bound);
}
