#include <doctest/doctest.h>

#include <algorithm>
#include <array>
#include <bit>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <functional>
#include <map>
#include <string>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#include "cards/cards.hpp"
#include "config/schema.hpp"
#include "eval/hand_eval.hpp"
#include "game/plo_river.hpp"
#include "io/artifact_reader.hpp"
#include "io/artifact_store.hpp"
#include "io/artifact_writer.hpp"
#include "io/spot.hpp"
#include "solver/sampled_cfr.hpp"
#include "solver/updates.hpp"
#include "spot_street_check.hpp"

// Pot-Limit Omaha past two seats: a flop on the sampled core with the pinned
// hero (game/plo_river.*). Three things are new against the heads-up flop and
// each is checked the slow way here:
//
//   the DEAL    every seat from its own range, the whole deal thrown back when
//               two seats share a card - against the product of the ranges
//               over card-disjoint profiles, enumerated;
//   the POTS    a showdown among N dealt hands with side pots - against the
//               rule applied one chip at a time;
//   the SOLVE   a three-seat flop small enough to enumerate - the average
//               strategy's value and each seat's best response computed over
//               every deal, with no sampling and none of the game's showdown.
//
// Two seats are not touched by any of it: tests/test_plo_flop.cpp and the
// digests in tests/test_sampled_digest.cpp hold those bits.

using namespace engine;
using nlohmann::json;

namespace {

// Fifteen named hands on Qs Jh 2h, five a seat, chosen to collide: the ace of
// hearts is in all three ranges, the queens and jacks in two.
const char* kTiny[3] = {
    "AhKhTd9d, QdQc7s6s, JsJd3c3d, AsKs8h7h, Td9s8s7c",
    "AdAc5h4h, KdQhJcTc, 2s2d9h8d, Ah3h6d5d:0.5, KcTh9c8c",
    "QdQcJsJd:0.5, AsAhKsKh, 7h6h5s4s, Kh9h4c4d, Tc9c8c7d",
};

// A few thousand hands, most of them a pair of queens: with one queen on the
// board only one seat can hold that, so several seats of this range collide
// often. kDeep is every double-suited hand, wide enough to deal six seats from.
const char* kWide = "AKQT, JJ99, 7766, KKTT, AT98, 9876, QQ:0.5";
const char* kDeep = "xxyy, AKQT:0.5";

// Betting on the flop only (`flop_raises` aggressive actions: 0 none, 1 a bet,
// 2 a bet and a raise), the turn and river checked through: every runout of
// every line is in the tree, so a street more of betting is gigabytes.
SolveConfig flop_config(const std::vector<std::pair<Chips, std::string>>& seats, Chips pot,
                        int flop_raises) {
  static const char* names[] = {"SB", "BB", "UTG", "MP", "LJ", "CO", "BTN"};
  SolveConfig config;
  config.game = "plo";
  config.board = "Qs Jh 2h";
  config.pot = pot;
  config.isomorphism = false;
  for (std::size_t s = 0; s < seats.size(); ++s) {
    config.players.push_back({names[s], seats[s].first, seats[s].second});
  }
  StreetSizing flop, later;
  if (flop_raises > 0) {
    flop.oop.bets = {50.0};
    flop.ip.bets = {50.0};
    flop.oop.raises = {100.0};
    flop.ip.raises = {100.0};
    flop.max_raises = flop_raises;
  }
  config.flop_sizing = flop;
  config.turn_sizing = later;
  config.river_sizing = later;
  config.threads = 0;
  config.sampled.enabled = true;  // past two seats the game is the sampled core's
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

// What each seat nets at a showdown, one chip at a time. Chip number k of a
// seat's stake is matched by chip k of every seat that put in more than k
// (folded or not), and goes to the best hand among the seats still in that
// put in more than k, split on a tie. The money in the middle before the
// root goes to the best hand of everybody still in. No layers, no levels:
// the rule itself, which is what `showdown_share` has to reproduce.
std::vector<double> chipwise(int seats, const std::array<Chips, kMaxSeats>& commit, Chips dead,
                             std::uint16_t folded, const std::uint32_t* strength) {
  std::vector<double> net(static_cast<std::size_t>(seats), 0.0);
  for (int s = 0; s < seats; ++s) net[static_cast<std::size_t>(s)] = -static_cast<double>(commit[static_cast<std::size_t>(s)]);
  Chips deepest = 0;
  for (int s = 0; s < seats; ++s) deepest = std::max(deepest, commit[static_cast<std::size_t>(s)]);
  // k == -1 is the dead money: one "chip" worth `dead`, open to everyone in.
  for (Chips k = -1; k < deepest; ++k) {
    double worth = k < 0 ? static_cast<double>(dead) : 0.0;
    std::uint32_t best = 0;
    int winners = 0;
    for (int s = 0; s < seats; ++s) {
      const bool paid = k < 0 || commit[static_cast<std::size_t>(s)] > k;
      if (k >= 0 && paid) worth += 1.0;
      if (!paid || (folded & (1u << s))) continue;
      if (strength[s] > best) {
        best = strength[s];
        winners = 1;
      } else if (strength[s] == best) {
        ++winners;
      }
    }
    if (winners == 0) continue;
    for (int s = 0; s < seats; ++s) {
      const bool paid = k < 0 || commit[static_cast<std::size_t>(s)] > k;
      if (!paid || (folded & (1u << s)) || strength[s] != best) continue;
      net[static_cast<std::size_t>(s)] += worth / winners;
    }
  }
  return net;
}

// The child of a chance node that deals `card`.
NodeId dealt_child(const PublicTree& tree, NodeId chance, int card) {
  const Node& node = tree[chance];
  for (std::uint16_t c = 0; c < node.num_children; ++c) {
    if (tree[node.first_child + c].dealt_card == card) return node.first_child + c;
  }
  FAIL("no child deals the card");
  return kNoNode;
}

std::uint64_t hole_mask(const Deal& deal, int seats) {
  std::uint64_t mask = 0;
  for (int k = 0; k < 4 * seats; ++k) mask |= 1ULL << deal.hole[static_cast<std::size_t>(k)];
  return mask;
}

}  // namespace

TEST_CASE("multiway PLO: a deal is every seat's range over card-disjoint profiles, enumerated") {
  const SolveConfig config = flop_config({{400, kTiny[0]}, {400, kTiny[1]}, {400, kTiny[2]}}, 100, 0);
  const PloPostflopGame game(config);
  REQUIRE(game.num_seats() == 3);
  REQUIRE_FALSE(game.vectorized_terminals());
  const PloUniverse& u = game.universe();
  const std::size_t H = static_cast<std::size_t>(u.size());
  REQUIRE(H == 15);
  const std::uint64_t board = cards_mask(game.board());

  // The measure the game is defined on: the product of the three range
  // weights over every triple of hands that share no card.
  std::map<std::array<std::uint32_t, 3>, double> exact;
  std::vector<double> card_mass(kNumCards, 0.0);
  double total = 0.0;
  for (std::uint32_t a = 0; a < H; ++a) {
    for (std::uint32_t b = 0; b < H; ++b) {
      for (std::uint32_t c = 0; c < H; ++c) {
        const double w = static_cast<double>(game.initial_range(0)[a]) *
                         static_cast<double>(game.initial_range(1)[b]) *
                         static_cast<double>(game.initial_range(2)[c]);
        if (w <= 0.0) continue;
        if ((u.masks[a] & u.masks[b]) || (u.masks[a] & u.masks[c]) || (u.masks[b] & u.masks[c])) continue;
        exact[{a, b, c}] = w;
        total += w;
        // The runout is two of the 37 cards nobody holds, so a card left in
        // the deck is on it 2 times in 37.
        const std::uint64_t used = board | u.masks[a] | u.masks[b] | u.masks[c];
        for (int card = 0; card < kNumCards; ++card) {
          if ((used & (1ULL << card)) == 0) card_mass[static_cast<std::size_t>(card)] += w * 2.0 / 37.0;
        }
      }
    }
  }
  REQUIRE(exact.size() > 20);
  REQUIRE(exact.size() < 125);  // some triples collide, or this tests nothing

  const std::uint64_t n = 400000;
  std::map<std::array<std::uint32_t, 3>, std::uint64_t> seen;
  std::vector<std::uint64_t> card_seen(kNumCards, 0);
  std::uint64_t bad = 0;
  for (std::uint64_t t = 0; t < n; ++t) {
    Deal deal;
    double w = 0.0;
    REQUIRE(game.sample_ev_deal(11, t, deal, w));
    // Nothing for a weight to correct: a kept deal is a draw from the measure.
    REQUIRE(w == 1.0);
    const std::array<std::uint32_t, 3> key = {deal.hand[0], deal.hand[1], deal.hand[2]};
    ++seen[key];
    std::uint64_t hands = 0;
    for (int s = 0; s < 3; ++s) hands |= u.masks[key[static_cast<std::size_t>(s)]];
    const std::uint64_t runout = (1ULL << deal.board[0]) | (1ULL << deal.board[1]);
    const bool ok = hole_mask(deal, 3) == hands && deal.hole_per_seat == 4 && deal.board_count == 2 &&
                    deal.board[0] != deal.board[1] && (runout & (board | hands)) == 0;
    bad += ok ? 0 : 1;
    ++card_seen[deal.board[0]];
    ++card_seen[deal.board[1]];
  }
  CHECK(bad == 0);
  // No triple outside the measure, and every one inside it at its own
  // frequency: five standard deviations of a binomial count.
  for (const auto& [key, count] : seen) CHECK(exact.count(key) == 1);
  double worst = 0.0;
  for (const auto& [key, w] : exact) {
    const double p = w / total;
    const double got = static_cast<double>(seen[key]) / static_cast<double>(n);
    const double sd = std::sqrt(p * (1.0 - p) / static_cast<double>(n));
    worst = std::max(worst, std::abs(got - p) / sd);
    CHECK(std::abs(got - p) < 5.0 * sd);
  }
  for (int card = 0; card < kNumCards; ++card) {
    const double p = card_mass[static_cast<std::size_t>(card)] / total;
    const double got = static_cast<double>(card_seen[static_cast<std::size_t>(card)]) / static_cast<double>(n);
    const double sd = std::sqrt(p * (1.0 - p) / static_cast<double>(n)) + 1e-12;
    CHECK(std::abs(got - p) < 5.0 * sd);
  }
  MESSAGE("three-seat deals: " << exact.size() << " disjoint triples, worst " << worst
                               << " standard deviations from the enumerated frequency");

  // The same deal for the same (seed, iteration), whatever else was drawn.
  Deal a, b;
  double wa = 0.0, wb = 0.0;
  game.sample_ev_deal(11, 12345, a, wa);
  game.sample_ev_deal(11, 12345, b, wb);
  CHECK(a.hand == b.hand);
  CHECK(a.board == b.board);
}

TEST_CASE("multiway PLO: four and six seats deal disjoint hands from each seat's own range") {
  for (int seats : {4, 6}) {
    std::vector<std::pair<Chips, std::string>> players(static_cast<std::size_t>(seats),
                                                       {400, seats == 6 ? kDeep : kWide});
    // One seat with a range of its own, so a seat reading another's would show.
    players[1].second = "JJ99, 7766";
    const SolveConfig config = flop_config(players, 100, 0);
    const PloPostflopGame game(config);
    REQUIRE(game.num_seats() == seats);
    const PloUniverse& u = game.universe();
    const std::uint64_t board = cards_mask(game.board());
    std::vector<std::uint32_t> strengths;
    std::uint64_t kept = 0, bad = 0;
    for (std::uint64_t t = 0; t < 4000; ++t) {
      Deal deal;
      double w = 0.0;
      REQUIRE(game.sample_ev_deal(3, t, deal, w));
      if (w == 0.0) continue;
      ++kept;
      std::uint64_t hands = 0;
      bool ok = w == 1.0;
      for (int s = 0; s < seats; ++s) {
        const std::uint32_t h = deal.hand[static_cast<std::size_t>(s)];
        ok = ok && h < static_cast<std::uint32_t>(u.size()) && (hands & u.masks[h]) == 0 &&
             game.initial_range(s)[h] > 0.0f;
        if (h < static_cast<std::uint32_t>(u.size())) hands |= u.masks[h];
      }
      const std::uint64_t runout = (1ULL << deal.board[0]) | (1ULL << deal.board[1]);
      ok = ok && hole_mask(deal, seats) == hands && std::popcount(hands) == 4 * seats &&
           deal.board[0] != deal.board[1] && (runout & (board | hands)) == 0;
      bad += ok ? 0 : 1;
      if (t < 200) {
        // One strength a seat, each the two-plus-three best hand.
        game.deal_strengths(deal, strengths);
        REQUIRE(strengths.size() == static_cast<std::size_t>(seats));
        std::vector<Card> five = game.board();
        five.push_back(static_cast<Card>(deal.board[0]));
        five.push_back(static_cast<Card>(deal.board[1]));
        for (int s = 0; s < seats; ++s) {
          CHECK(strengths[static_cast<std::size_t>(s)] == plo_value(deal.hole.data() + 4 * s, five));
        }
      }
    }
    CAPTURE(seats);
    CHECK(bad == 0);
    CHECK(kept == 4000);  // these ranges always fit together within the draw cap

    // The uniform deal: 4N + 2 distinct cards off the board.
    for (std::uint64_t t = 0; t < 500; ++t) {
      Deal deal;
      game.sample_deal(9, t, deal);
      const std::uint64_t holes = hole_mask(deal, seats);
      const std::uint64_t runout = (1ULL << deal.board[0]) | (1ULL << deal.board[1]);
      CHECK(std::popcount(holes | runout) == 4 * seats + 2);
      CHECK(((holes | runout) & board) == 0);
    }
  }
}

TEST_CASE("multiway PLO: ranges that cannot be dealt together are refused, as are a turn and seven seats") {
  // Three seats that all need the same two aces.
  const char* aces = "AsAh7d6d, AsAh5c4c";
  CHECK_THROWS_WITH_AS(PloPostflopGame(flop_config({{400, aces}, {400, aces}, {400, aces}}, 100, 0)),
                       doctest::Contains("no deal"), std::runtime_error);

  SolveConfig turn = flop_config({{400, kWide}, {400, kWide}, {400, kWide}}, 100, 0);
  turn.board = "Qs Jh 2h 5c";
  CHECK_THROWS_WITH_AS(PloPostflopGame{turn}, doctest::Contains("flop on the sampled core"),
                       std::runtime_error);
  SolveConfig exact = flop_config({{400, kWide}, {400, kWide}, {400, kWide}}, 100, 0);
  exact.sampled.enabled = false;
  CHECK_THROWS_WITH_AS(PloPostflopGame{exact}, doctest::Contains("flop on the sampled core"),
                       std::runtime_error);
  CHECK_THROWS_WITH_AS(
      PloPostflopGame(flop_config(std::vector<std::pair<Chips, std::string>>(7, {400, kWide}), 100, 0)),
      doctest::Contains("2 to 6 players"), std::runtime_error);
  // Heads-up still wants equal stacks: its showdown pays one pot.
  CHECK_THROWS_WITH_AS(PloPostflopGame(flop_config({{300, kWide}, {400, kWide}}, 100, 0)),
                       doctest::Contains("equal stacks"), std::runtime_error);
}

TEST_CASE("multiway PLO: every showdown of every deal pays the pot, side pots included") {
  // Unequal stacks on purpose: the short seat's all-in call makes a side pot
  // the deeper seats go on betting for. Three seats with a bet and a raise;
  // four with a bet, which is already more than the short seat has.
  struct Table {
    std::vector<std::pair<Chips, std::string>> seats;
    int flop_raises;
  };
  const Table tables[] = {
      {{{60, kWide}, {400, kWide}, {250, kWide}}, 2},
      {{{400, kWide}, {45, kWide}, {400, kWide}, {130, kWide}}, 1},
  };
  for (const Table& table : tables) {
    const int seats = static_cast<int>(table.seats.size());
    const SolveConfig config = flop_config(table.seats, 100, table.flop_raises);
    const PloPostflopGame game(config);
    const PublicTree& tree = game.tree();
    const Chips root_pot = tree[tree.root()].pot;
    REQUIRE(root_pot == 100);

    std::vector<std::uint32_t> strengths;
    std::vector<double> pinned;
    std::uint64_t showdowns = 0, side_pots = 0, splits = 0;
    double worst = 0.0;
    for (std::uint64_t t = 0; t < 400; ++t) {
      Deal deal;
      double w = 0.0;
      REQUIRE(game.sample_ev_deal(21, t, deal, w));
      REQUIRE(w == 1.0);
      game.deal_strengths(deal, strengths);
      // Every node this deal can reach: all actions, the dealt cards.
      std::vector<std::pair<NodeId, int>> open = {{tree.root(), 0}};
      while (!open.empty()) {
        const auto [id, dealt] = open.back();
        open.pop_back();
        const Node& node = tree[id];
        if (node.kind == NodeKind::Chance) {
          open.push_back({dealt_child(tree, id, deal.board[static_cast<std::size_t>(dealt)]), dealt + 1});
          continue;
        }
        if (node.kind == NodeKind::Decision) {
          for (std::uint16_t c = 0; c < node.num_children; ++c) open.push_back({node.first_child + c, dealt});
          continue;
        }
        if (node.terminal_kind != TerminalKind::Showdown) continue;
        ++showdowns;
        const std::vector<double> want =
            chipwise(seats, node.commit, root_pot, node.folded_mask, strengths.data());
        game.deal_showdown_pinned(id, deal, strengths, seats, pinned);
        double sum = 0.0;
        Chips low = node.commit[0], high = node.commit[0];
        std::uint32_t best = 0;
        int at_best = 0;
        for (int s = 0; s < seats; ++s) {
          const double got = game.deal_showdown_seat(id, s, deal, strengths);
          CHECK(got == pinned[static_cast<std::size_t>(s)]);
          worst = std::max(worst, std::abs(got - want[static_cast<std::size_t>(s)]));
          sum += got;
          if (node.folded_mask & (1u << s)) continue;
          low = std::min(low, node.commit[static_cast<std::size_t>(s)]);
          high = std::max(high, node.commit[static_cast<std::size_t>(s)]);
          if (strengths[static_cast<std::size_t>(s)] > best) {
            best = strengths[static_cast<std::size_t>(s)];
            at_best = 1;
          } else if (strengths[static_cast<std::size_t>(s)] == best) {
            ++at_best;
          }
        }
        // What the seats net is the money that was in the middle at the root.
        CHECK(sum == doctest::Approx(static_cast<double>(root_pot)).epsilon(1e-12));
        side_pots += low != high ? 1 : 0;
        splits += at_best > 1 ? 1 : 0;
      }
    }
    CAPTURE(seats);
    CHECK(worst < 1e-9);
    CHECK(showdowns > 1000);
    CHECK(side_pots > 100);  // the case this test is for
    MESSAGE(seats << " seats: " << showdowns << " showdowns, " << side_pots << " with a side pot, "
                  << splits << " split, worst difference from the chip-by-chip rule " << worst);
  }
}

// A three-seat flop small enough to enumerate: fifteen named hands, betting on
// the flop only (a bet and one raise), the turn and river checked through. The
// small blind is short, so a raise puts it all-in for a side pot.
TEST_CASE("multiway PLO: a three-seat flop solve against every deal, enumerated") {
  const SolveConfig config = flop_config({{25, kTiny[0]}, {80, kTiny[1]}, {80, kTiny[2]}}, 20, 2);
  const PloPostflopGame game(config);
  const PublicTree& tree = game.tree();
  const PloUniverse& u = game.universe();
  const std::size_t H = static_cast<std::size_t>(u.size());
  const Chips root_pot = tree[tree.root()].pot;
  const std::uint64_t board = cards_mask(game.board());

  // Where the flop's betting ends: a fold that leaves one seat, or the turn's
  // deal, below which nobody has a choice (asserted), so the node's own
  // commitments are the showdown's.
  std::vector<NodeId> ends;
  std::vector<NodeId> decisions;
  {
    std::vector<NodeId> open = {tree.root()};
    while (!open.empty()) {
      const NodeId id = open.back();
      open.pop_back();
      const Node& node = tree[id];
      if (node.kind == NodeKind::Decision) {
        decisions.push_back(id);
        for (std::uint16_t c = 0; c < node.num_children; ++c) open.push_back(node.first_child + c);
      } else {
        ends.push_back(id);
      }
    }
    for (NodeId id : ends) {
      if (tree[id].kind != NodeKind::Chance) {
        REQUIRE(tree[id].terminal_kind == TerminalKind::Fold);
        continue;
      }
      NodeId at = tree[id].first_child;  // any turn card
      while (tree[at].kind != NodeKind::Terminal) {
        REQUIRE((tree[at].kind == NodeKind::Chance || tree[at].num_children == 1));
        at = tree[at].first_child;
      }
      REQUIRE(tree[at].terminal_kind == TerminalKind::Showdown);
      REQUIRE(tree[at].commit == tree[id].commit);
      REQUIRE(tree[at].folded_mask == tree[id].folded_mask);
    }
  }
  REQUIRE(decisions.size() > 6);
  bool short_call = false;
  for (NodeId id : ends) {
    short_call = short_call || (tree[id].kind == NodeKind::Chance && tree[id].commit[0] == 25 &&
                                tree[id].commit[1] > 25 && tree[id].commit[2] > 25);
  }
  REQUIRE(short_call);  // a side pot is in the tree

  // Every hand's showdown value on every runout, the slow way.
  std::vector<std::pair<int, int>> runouts;
  for (int a = 0; a < kNumCards; ++a) {
    for (int b = a + 1; b < kNumCards; ++b) {
      if (((1ULL << a) | (1ULL << b)) & board) continue;
      runouts.push_back({a, b});
    }
  }
  REQUIRE(runouts.size() == 1176);
  std::vector<std::uint32_t> value(H * runouts.size(), 0);
  for (std::size_t h = 0; h < H; ++h) {
    std::uint8_t hole[4];
    for (int i = 0; i < 4; ++i) hole[i] = static_cast<std::uint8_t>(u.hands[h].c[static_cast<std::size_t>(i)]);
    for (std::size_t r = 0; r < runouts.size(); ++r) {
      const std::uint64_t mask = (1ULL << runouts[r].first) | (1ULL << runouts[r].second);
      if (mask & u.masks[h]) continue;
      std::vector<Card> five = game.board();
      five.push_back(static_cast<Card>(runouts[r].first));
      five.push_back(static_cast<Card>(runouts[r].second));
      value[h * runouts.size() + r] = plo_value(hole, five);
    }
  }

  // The deals, and what each seat nets at each end of the flop on each.
  struct Profile {
    std::array<std::uint32_t, 3> hand;
    double weight;
    std::vector<std::array<double, 3>> net;  // by index into `ends`
  };
  std::vector<Profile> profiles;
  double total = 0.0;
  for (std::uint32_t a = 0; a < H; ++a) {
    for (std::uint32_t b = 0; b < H; ++b) {
      for (std::uint32_t c = 0; c < H; ++c) {
        const double w = static_cast<double>(game.initial_range(0)[a]) *
                         static_cast<double>(game.initial_range(1)[b]) *
                         static_cast<double>(game.initial_range(2)[c]);
        if (w <= 0.0) continue;
        if ((u.masks[a] & u.masks[b]) || (u.masks[a] & u.masks[c]) || (u.masks[b] & u.masks[c])) continue;
        Profile p;
        p.hand = {a, b, c};
        p.weight = w;
        p.net.assign(ends.size(), {0.0, 0.0, 0.0});
        const std::uint64_t held = u.masks[a] | u.masks[b] | u.masks[c];
        for (std::size_t e = 0; e < ends.size(); ++e) {
          const Node& node = tree[ends[e]];
          if (node.kind != NodeKind::Chance) {
            // One seat left: it takes everything in the middle.
            for (int s = 0; s < 3; ++s) {
              const bool in = (node.folded_mask & (1u << s)) == 0;
              p.net[e][static_cast<std::size_t>(s)] =
                  -static_cast<double>(node.commit[static_cast<std::size_t>(s)]) +
                  (in ? static_cast<double>(node.pot) : 0.0);
            }
            continue;
          }
          int count = 0;
          for (std::size_t r = 0; r < runouts.size(); ++r) {
            const std::uint64_t mask = (1ULL << runouts[r].first) | (1ULL << runouts[r].second);
            if (mask & held) continue;
            const std::uint32_t str[3] = {value[a * runouts.size() + r], value[b * runouts.size() + r],
                                          value[c * runouts.size() + r]};
            const std::vector<double> net = chipwise(3, node.commit, root_pot, node.folded_mask, str);
            for (std::size_t s = 0; s < 3; ++s) p.net[e][s] += net[s];
            ++count;
          }
          REQUIRE(count == 666);  // 37 cards left, two of them
          for (std::size_t s = 0; s < 3; ++s) p.net[e][s] /= count;
        }
        total += w;
        profiles.push_back(std::move(p));
      }
    }
  }
  REQUIRE(profiles.size() > 20);
  std::map<NodeId, std::size_t> end_index;
  for (std::size_t e = 0; e < ends.size(); ++e) end_index[ends[e]] = e;

  // A strategy's value for every seat, and each seat's best response to it,
  // over all of that.
  struct Rated {
    std::array<double, 3> ev;
    std::array<double, 3> best;
  };
  const auto rate = [&](const SampledCfrSolver& solver) {
    std::map<NodeId, std::vector<float>> strategy;
    for (NodeId id : decisions) solver.average_strategy(id, strategy[id]);
    const auto prob = [&](NodeId id, std::uint32_t hand, std::uint16_t action) {
      return static_cast<double>(strategy[id][hand * tree[id].num_children + action]);
    };
    Rated rated{};
    std::function<std::array<double, 3>(NodeId, const Profile&)> walk = [&](NodeId id, const Profile& p) {
      const Node& node = tree[id];
      if (node.kind != NodeKind::Decision) return p.net[end_index[id]];
      std::array<double, 3> v = {0.0, 0.0, 0.0};
      for (std::uint16_t c = 0; c < node.num_children; ++c) {
        const std::array<double, 3> child = walk(node.first_child + c, p);
        const double pr = prob(id, p.hand[node.actor], c);
        for (std::size_t s = 0; s < 3; ++s) v[s] += pr * child[s];
      }
      return v;
    };
    for (const Profile& p : profiles) {
      const std::array<double, 3> v = walk(tree.root(), p);
      for (std::size_t s = 0; s < 3; ++s) rated.ev[s] += p.weight * v[s] / total;
    }
    // The best response of one seat holding one hand: the others play the
    // strategy, so each deal it might be in carries the probability they
    // played to here; at its own decisions it takes the best action for the
    // hand, over all those deals at once.
    using Reach = std::vector<std::pair<const Profile*, double>>;
    for (int hero = 0; hero < 3; ++hero) {
      std::function<double(NodeId, const Reach&)> best = [&](NodeId id, const Reach& reach) {
        const Node& node = tree[id];
        if (node.kind != NodeKind::Decision) {
          double v = 0.0;
          for (const auto& [p, w] : reach) v += w * p->net[end_index[id]][static_cast<std::size_t>(hero)];
          return v;
        }
        if (node.actor == hero) {
          double top = -1e300;
          for (std::uint16_t c = 0; c < node.num_children; ++c) top = std::max(top, best(node.first_child + c, reach));
          return top;
        }
        double v = 0.0;
        for (std::uint16_t c = 0; c < node.num_children; ++c) {
          Reach next;
          next.reserve(reach.size());
          for (const auto& [p, w] : reach) {
            const double pr = prob(id, p->hand[node.actor], c);
            if (pr > 0.0) next.push_back({p, w * pr});
          }
          v += best(node.first_child + c, next);
        }
        return v;
      };
      for (std::uint32_t h = 0; h < H; ++h) {
        Reach reach;
        for (const Profile& p : profiles) {
          if (p.hand[static_cast<std::size_t>(hero)] == h) reach.push_back({&p, p.weight});
        }
        if (!reach.empty()) rated.best[static_cast<std::size_t>(hero)] += best(tree.root(), reach) / total;
      }
    }
    return rated;
  };
  const auto nashconv = [](const Rated& r) {
    return (r.best[0] - r.ev[0]) + (r.best[1] - r.ev[1]) + (r.best[2] - r.ev[2]);
  };

  SampledCfrSolver untrained(game, game, classes_cfg(), 8);
  const Rated uniform = rate(untrained);
  // Float strategy probabilities: the sum is the pot to float precision.
  CHECK(uniform.ev[0] + uniform.ev[1] + uniform.ev[2] == doctest::Approx(20.0).epsilon(1e-6));

  SampledCfrSolver solver(game, game, classes_cfg(), 8);
  solver.run(400000);
  const Rated trained = rate(solver);
  // Chips conserve in the enumeration and in the solver's own sampled pass,
  // and the two agree on what the strategy is worth to each seat: the pass
  // deals from the game and pays through its showdown, the enumeration uses
  // neither.
  CHECK(trained.ev[0] + trained.ev[1] + trained.ev[2] == doctest::Approx(20.0).epsilon(1e-6));
  const std::vector<double> sampled = solver.sampled_ev(400000, 99);
  REQUIRE(sampled.size() == 3);
  CHECK(sampled[0] + sampled[1] + sampled[2] == doctest::Approx(20.0).epsilon(1e-6));
  for (std::size_t s = 0; s < 3; ++s) {
    CAPTURE(s);
    // Five standard errors of a per-deal net of at most a stack and the pot.
    CHECK(std::abs(sampled[s] - trained.ev[s]) < 0.35);
    // A best response is never worse than the strategy it answers.
    CHECK(trained.best[s] >= trained.ev[s] - 1e-9);
    CHECK(uniform.best[s] >= uniform.ev[s] - 1e-9);
  }
  // Three players have no convergence theorem; what is asserted is that the
  // solve learned to play: far less to gain by deviating than against the
  // untrained strategy.
  MESSAGE("three-seat PLO flop, enumerated: nashconv " << nashconv(uniform) << " chips untrained, "
          << nashconv(trained) << " after 400k deals of a 20-chip pot; ev " << trained.ev[0] << " / "
          << trained.ev[1] << " / " << trained.ev[2] << " against the sampled pass's " << sampled[0]
          << " / " << sampled[1] << " / " << sampled[2]);
  CHECK(nashconv(trained) < 0.25 * nashconv(uniform));

  // And the same bits at any thread count.
  SampledCfrSolver one(game, game, classes_cfg(), 1);
  one.run(8192);
  SampledCfrSolver eight(game, game, classes_cfg(), 8);
  eight.run(8192);
  CHECK(one.regrets() == eight.regrets());
  CHECK(one.strategy_sums() == eight.strategy_sums());
}

// As a recorded hand's flop is solved: buckets, row EVs, the bucketed export,
// read back a decision at a time. The stacks are short enough that a bet is
// all-in, which is what keeps three streets of betting a small tree.
TEST_CASE("multiway PLO: engine spot reads a three-seat bucketed flop") {
  json doc = json::parse(R"({
    "schema": 1,
    "game": "plo",
    "board": "Qs Jh 2h",
    "pot": 100,
    "chip_scale": 100,
    "bet_sizing": {
      "flop": {"bets": [50], "raises": [100], "allin_threshold": 0.67, "max_raises": 1},
      "turn": {"bets": [100], "raises": [100], "allin_threshold": 0.67, "max_raises": 1},
      "river": {"bets": [100], "raises": [100], "allin_threshold": 0.67, "max_raises": 1}
    },
    "algorithm": {
      "family": "sampled",
      "sampled": {"seed": 7, "batch": 256, "lanes": 8, "hero": "pinned", "update": "external",
                  "row_ev": true, "abstraction": {"preset": "monker_plo"}}
    },
    "output": {"export": "bucketed"},
    "budget": {"iterations": 400000}
  })");
  doc["players"] = json::array({{{"seat", "SB"}, {"stack", 40}, {"range", kWide}},
                                {{"seat", "BB"}, {"stack", 60}, {"range", kWide}},
                                {{"seat", "BTN"}, {"stack", 60}, {"range", "JJ99, 7766, KKTT, AT98"}}});
  const SolveConfig config = parse_config(doc);
  REQUIRE(config.export_bucketed);
  const PloPostflopGame game(config);
  SampledCfrSolver solver(game, game, config.sampled, 8);
  const std::uint64_t kDeals = 400000;
  solver.run(kDeals);
  SolveStats stats;
  stats.iterations = kDeals;
  const std::vector<double> root_ev = solver.sampled_ev(100000, 99);
  CHECK(root_ev[0] + root_ev[1] + root_ev[2] == doctest::Approx(100.0).epsilon(1e-6));
  stats.ev_chips = root_ev;
  const std::string path = (std::filesystem::temp_directory_path() / "engine_plo_mw_flop.hta").string();
  LocalStore store;
  write_artifact(store, path, game, solver, config, stats);

  ArtifactReader reader(store, path);
  REQUIRE(reader.bucketed());
  REQUIRE(reader.row_ev());
  REQUIRE(reader.hand_dicts().size() == 3);

  const auto ask = [&](SpotResponse response, const std::string& flop, const std::string& turn = "",
                       const std::string& board = "") {
    SpotOptions options;
    options.response = response;
    options.flop_actions = flop;
    options.turn_actions = turn;
    options.board = board;
    return spot_json(store, path, options);
  };
  const json root = ask(SpotResponse::NextActions, "");
  const json& table = root.at("next_actions").at("game");
  REQUIRE(table.at("players").size() == 3);
  const char* seats[] = {"SB", "BB", "BTN"};
  const char* relative[] = {"OOP", "MP", "IP"};
  for (std::size_t s = 0; s < 3; ++s) {
    CHECK(table.at("players")[s].at("position") == seats[s]);
    CHECK(table.at("players")[s].at("relative_postflop_position") == relative[s]);
  }
  CHECK(table.at("players")[0].at("stack") == "0.400");
  CHECK(table.at("current_street").at("type") == "FLOP");
  CHECK(table.at("active_position") == "SB");

  // The strategy document is the PLO one: four-card hands under each action.
  const json solution = ask(SpotResponse::Solution, "");
  double frequency = 0.0;
  std::size_t with_ev = 0;
  for (const json& a : solution.at("action_solutions")) {
    frequency += a.at("overall_frequency").get<double>();
    REQUIRE_FALSE(a.at("hands").empty());
    CHECK(a.at("hands")[0].at("hand").get<std::string>().size() == 8);
    for (const json& hand : a.at("hands")) with_ev += hand.at("ev").is_number() ? 1 : 0;
  }
  CHECK(frequency == doctest::Approx(1.0).epsilon(1e-6));
  CHECK(with_ev > 0);

  // The seat to act has an EV; nothing splits what is left between the others.
  const json players = ask(SpotResponse::Players, "");
  const json& report = players.at("players_report");
  REQUIRE(report.size() == 3);
  REQUIRE(report[0].at("ev").is_number());
  CHECK(report[1].at("ev").is_null());
  CHECK(report[2].at("ev").is_null());
  CHECK(std::abs(report[0].at("ev").get<double>() * 100.0 - root_ev[0]) < 15.0);
  CHECK(report[0].contains("hand_categories"));

  // The whole range of the seat to act, with what each hand is on the board.
  const json range = ask(SpotResponse::Range, "").at("range");
  CHECK(range.at("hand_chars") == 8);
  CHECK(range.at("classes").is_object());

  // Checked around, the turn is dealt and the first seat acts again.
  const json turn = ask(SpotResponse::NextActions, "X-X-X", "", "QsJh2h5c");
  CHECK(turn.at("next_actions").at("game").at("current_street").at("type") == "TURN");
  CHECK(turn.at("next_actions").at("game").at("active_position") == "SB");
  CHECK(turn.at("next_actions").at("game").at("players").size() == 3);

  // A street read in one process is the batch's documents, byte for byte: the
  // flop, a turn and a river, as a worker reads them (spot_street_check.hpp).
  const street_check::Totals streets =
      street_check::check_streets(store, path, "plo_mw_flop", {"5c", "Ad"}, 1);
  CHECK(streets.streets == 3);
  CHECK(streets.decisions > 6);
}

TEST_CASE("config: multiway PLO is a sampled flop of two to six seats, with a stack a seat") {
  const auto config_of = [](int seats, const std::string& board) {
    json doc = json::parse(R"({
      "schema": 1,
      "game": "plo",
      "pot": 100,
      "bet_sizing": {"river": {"bets": [50], "raises": [100]}},
      "algorithm": {"family": "sampled", "sampled": {"hero": "pinned", "update": "external",
                    "abstraction": {"preset": "monker_plo"}}}
    })");
    doc["board"] = board;
    if (board.size() <= 8) doc["bet_sizing"]["flop"] = {{"bets", {50}}, {"raises", {100}}};
    if (board.size() <= 11) doc["bet_sizing"]["turn"] = {{"bets", {50}}, {"raises", {100}}};
    json players = json::array();
    static const char* names[] = {"SB", "BB", "UTG", "MP", "LJ", "CO", "BTN"};
    for (int s = 0; s < seats; ++s) {
      players.push_back({{"seat", names[s]}, {"stack", 300 + 50 * s}, {"range", kWide}});
    }
    doc["players"] = players;
    return doc;
  };
  const auto refusal = [](json doc) -> std::string {
    try {
      parse_config(doc);
    } catch (const std::exception& e) {
      return e.what();
    }
    return "";
  };
  for (int seats = 3; seats <= kMaxPloSeats; ++seats) {
    CAPTURE(seats);
    const std::string why = refusal(config_of(seats, "Qs Jh 2h"));
    CHECK(why == "");
  }
  const SolveConfig three = parse_config(config_of(3, "Qs Jh 2h"));
  CHECK(three.players.size() == 3);
  CHECK(three.players[2].stack == 400);  // each seat its own
  CHECK(refusal(config_of(kMaxPloSeats + 1, "Qs Jh 2h")).find("2 to 6 players") != std::string::npos);
  // A turn or a river is heads-up, and says so before the core is asked.
  json turn = config_of(3, "Qs Jh 2h 5c");
  turn.erase("algorithm");
  CHECK(refusal(turn).find("flop solve") != std::string::npos);
  json river = config_of(3, "Qs Jh 2h 5c 9d");
  river.erase("algorithm");
  CHECK(refusal(river).find("flop solve") != std::string::npos);
  // And a three-seat flop is the sampled core's, as a heads-up one is.
  json exact = config_of(3, "Qs Jh 2h");
  exact.erase("algorithm");
  CHECK(refusal(exact).find("sampled core") != std::string::npos);
  // Heads-up keeps its rule.
  json uneven = config_of(2, "Qs Jh 2h");
  CHECK(refusal(uneven).find("equal stacks") != std::string::npos);
}
