// What does an exact PLO river showdown cost?
//
// A full-range PLO river holds 178,365 hands a seat on a five-card board,
// 135 times a hold'em river's 1,081 (the 1,326 combos less the board's), and
// the sweep's blocker correction is fourteen running totals per hand
// (4 cards, 6 pairs, 4 triples) where hold'em's is two. This tool measures
// what that comes to, which is what a solve's wall time is made of: every
// iteration pays one showdown per showdown terminal per seat.
//
// Reports:
//   1. scaling   - time per hand against H. Flat means the sweep is O(H).
//   2. setup     - building one board's evaluator (the sort, the slot table).
//   3. constant  - against the hold'em sweep, per hand.
//   4. reference - against the O(H^2) walk, on a universe it can finish.
//
// `plo_showdown_bench --turn-load [threads]` instead measures what a turn
// solve's terminals look like: the 48 river tables of one turn board over its
// whole universe (194,580 hands), called from many threads at once, each
// thread moving from board to board. One hot board, as above, keeps its table
// in cache; a solve's 48 do not fit, and that is a different cost.
//
// Correctness is gated separately, in tests/test_plo_terminal.cpp.

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <iomanip>
#include <iostream>
#include <memory>
#include <random>
#include <string>
#include <thread>
#include <vector>

#include "cards/cards.hpp"
#include "cards/combos.hpp"
#include "cards/plo_hands.hpp"
#include "eval/plo_terminal.hpp"
#include "eval/terminal.hpp"

using namespace engine;

namespace {

std::vector<PloHand> strided_universe(std::size_t stride) {
  std::vector<PloHand> out;
  const std::vector<PloHand>& all = canonical_plo_hands();
  for (std::size_t i = 0; i < all.size(); i += stride) out.push_back(all[i]);
  return out;
}

std::vector<float> random_reach(std::size_t n, std::uint64_t seed) {
  std::mt19937_64 rng(seed);
  std::uniform_real_distribution<double> u(0.05, 1.0);
  std::vector<float> r(n);
  for (std::size_t i = 0; i < n; ++i) r[i] = static_cast<float>(u(rng));
  return r;
}

double seconds_since(std::chrono::steady_clock::time_point t0) {
  return std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
}

template <typename F>
double time_calls(int reps, const F& f) {
  const auto t0 = std::chrono::steady_clock::now();
  for (int i = 0; i < reps; ++i) f();
  return seconds_since(t0) / static_cast<double>(reps);
}

// Showdowns and card-removal passes per second over a turn's 48 river tables,
// `threads` at once.
void turn_load(int threads) {
  const std::vector<Card> turn = parse_cards("Ah Kd 7c 4s");
  const std::uint64_t turn_mask = cards_mask(turn);
  std::vector<PloHand> universe;
  for (const PloHand& h : canonical_plo_hands()) {
    if ((plo_hand_mask(h) & turn_mask) == 0) universe.push_back(h);
  }
  std::vector<std::unique_ptr<PloRiverEvaluator>> evals;
  for (int c = 0; c < kNumCards; ++c) {
    if (turn_mask & (1ULL << c)) continue;
    std::vector<Card> board = turn;
    board.push_back(static_cast<Card>(c));
    evals.push_back(std::make_unique<PloRiverEvaluator>(board, universe));
  }
  const std::size_t n = universe.size();
  const std::vector<float> reach = random_reach(n, 7);
  std::size_t table_bytes = 0;
  for (const auto& e : evals) table_bytes += e->bytes();
  std::cout << "turn load: " << evals.size() << " river tables over " << n << " hands ("
            << (table_bytes >> 20) << " MB of tables), " << threads << " threads\n";
  // Per mode, what one call costs on one thread's share. `pair` values TWO
  // terminals, a fold and a showdown against the same reach, so it compares
  // with showdown + fold_2p.
  const char* names[] = {"showdown", "compat  ", "fold_2p ", "pair    "};
  for (int mode = 0; mode < 4; ++mode) {
    const int calls = mode == 1 || mode == 2 ? 48 : 24;
    std::vector<std::thread> pool;
    std::vector<double> sinks(static_cast<std::size_t>(threads), 0.0);
    const auto t0 = std::chrono::steady_clock::now();
    for (int t = 0; t < threads; ++t) {
      pool.emplace_back([&, t] {
        std::vector<float> out(n), out2(n);
        for (int i = 0; i < calls; ++i) {
          const auto& e = *evals[static_cast<std::size_t>(t * 7 + i * 5) % evals.size()];
          if (mode == 0) e.showdown_2p(reach.data(), 300.0, 40.0, out.data());
          else if (mode == 1) e.compat_reach(reach.data(), out.data());
          else if (mode == 2) e.fold_2p(reach.data(), -40.0, out.data());
          else e.fold_and_showdown_2p(reach.data(), -40.0, out2.data(), 300.0, 40.0, out.data());
          sinks[static_cast<std::size_t>(t)] += out[n / 2] + out2[n / 3];
        }
      });
    }
    for (auto& th : pool) th.join();
    const double s = seconds_since(t0);
    const double total = static_cast<double>(threads) * calls;
    std::cout << "  " << names[mode] << std::fixed << std::setprecision(2) << "  "
              << (total / s) << " a second, " << (s * 1e3 * threads / total)
              << " ms a call on one thread's share\n";
  }
}

}  // namespace

int main(int argc, char** argv) {
  if (argc >= 2 && std::string(argv[1]) == "--turn-load") {
    turn_load(argc >= 3 ? std::stoi(argv[2]) : 20);
    return 0;
  }
  const std::vector<Card> board = parse_cards("Ah Kd 7c 4s 2d");
  double sink = 0.0;

  std::cout << "PLO river showdown sweep, board Ah Kd 7c 4s 2d, one thread\n\n"
            << "       H   setup (ms)   showdown (us)   ns/hand   compat (us)   ns/hand\n";

  double full_ns_per_hand = 0.0;
  for (std::size_t stride : {256, 64, 16, 4, 1}) {
    const std::vector<PloHand> universe = strided_universe(stride);
    const auto t0 = std::chrono::steady_clock::now();
    const PloRiverEvaluator eval(board, universe);
    const double setup = seconds_since(t0);
    const std::size_t n = universe.size();
    const std::vector<float> reach = random_reach(n, 1);
    std::vector<float> out(n);

    // Only hands the board does not block do any work.
    std::size_t live = 0;
    for (std::size_t i = 0; i < n; ++i) {
      if (eval.valid(static_cast<int>(i))) ++live;
    }

    const int reps = n > 50000 ? 20 : n > 5000 ? 100 : 1000;
    const double show = time_calls(reps, [&] {
      eval.showdown_2p(reach.data(), 300.0, 40.0, out.data());
      sink += out[n / 2];
    });
    const double compat = time_calls(reps, [&] {
      eval.compat_reach(reach.data(), out.data());
      sink += out[n / 2];
    });
    if (stride == 1) full_ns_per_hand = show * 1e9 / static_cast<double>(live);

    std::cout << std::setw(8) << live << std::setw(13) << std::fixed << std::setprecision(1)
              << (setup * 1e3) << std::setw(16) << std::setprecision(1) << (show * 1e6)
              << std::setw(10) << std::setprecision(2) << (show * 1e9 / static_cast<double>(live))
              << std::setw(14) << std::setprecision(1) << (compat * 1e6) << std::setw(10)
              << std::setprecision(2) << (compat * 1e9 / static_cast<double>(live)) << "\n";
  }

  // The hold'em sweep on the same board, full range: the constant to beat.
  {
    const RiverEvaluator eval(board, canonical_combos());
    const std::size_t n = canonical_combos().size();
    const std::vector<float> reach = random_reach(n, 1);
    std::vector<float> out(n);
    std::size_t live = 0;
    for (std::size_t i = 0; i < n; ++i) {
      if ((combo_mask(static_cast<int>(i)) & cards_mask(board)) == 0) ++live;
    }
    const double show = time_calls(20000, [&] {
      eval.showdown_2p(reach.data(), 300.0, 40.0, out.data());
      sink += out[n / 2];
    });
    const double ns = show * 1e9 / static_cast<double>(live);
    std::cout << "\nhold'em sweep, full range (H = " << live << "): " << std::setprecision(2)
              << (show * 1e6) << " us, " << ns << " ns/hand\n"
              << "PLO full range costs " << std::setprecision(1) << (full_ns_per_hand / ns)
              << "x per hand and " << std::setprecision(0)
              << (full_ns_per_hand * 178365.0 / (ns * static_cast<double>(live)))
              << "x per showdown\n";
  }

  // Against the reference, on a universe small enough for it to finish.
  {
    const std::vector<PloHand> universe = strided_universe(64);
    const PloRiverEvaluator eval(board, universe);
    const std::size_t n = universe.size();
    const std::vector<float> reach = random_reach(n, 1);
    std::vector<float> out(n);
    std::size_t live = 0;
    for (std::size_t i = 0; i < n; ++i) {
      if (eval.valid(static_cast<int>(i))) ++live;
    }
    const double fast = time_calls(200, [&] {
      eval.showdown_2p(reach.data(), 300.0, 40.0, out.data());
      sink += out[n / 2];
    });
    const double slow = time_calls(3, [&] {
      eval.showdown_2p_slow(reach.data(), 300.0, 40.0, out.data());
      sink += out[n / 2];
    });
    std::cout << "\nagainst the O(H^2) reference at H = " << live << ":\n"
              << "  sweep     " << std::setprecision(1) << (fast * 1e6) << " us\n"
              << "  reference " << (slow * 1e6) << " us  (" << std::setprecision(0) << (slow / fast)
              << "x slower; the gap grows with H)\n";
  }

  if (sink == 12345.678) std::cout << "";  // keep the calls
  return 0;
}
