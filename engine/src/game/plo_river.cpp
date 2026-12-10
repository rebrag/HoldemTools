#include "game/plo_river.hpp"

#include <algorithm>
#include <array>
#include <cmath>
#include <functional>
#include <limits>
#include <bit>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

#include "cards/plo_hands.hpp"
#include "eval/plo_strength.hpp"
#include "eval/terminal.hpp"
#include "solver/deal.hpp"
#include "game/betting_tree.hpp"
#include "ranges/plo_range.hpp"
#include "util/parallel.hpp"

namespace engine {

PloPostflopGame::PloPostflopGame(const SolveConfig& config) {
  if (config.players.size() < 2 || config.players.size() > static_cast<std::size_t>(kMaxPloSeats)) {
    throw std::runtime_error("PLO solves take 2 to " + std::to_string(kMaxPloSeats) +
                             " players; got " + std::to_string(config.players.size()));
  }
  num_seats_ = static_cast<int>(config.players.size());
  const std::size_t seats = config.players.size();
  const bool multiway = num_seats_ > 2;
  board_ = parse_cards(config.board);
  if (board_.size() < 3 || board_.size() > 5) {
    throw std::runtime_error("PLO solves start on the flop, the turn or the river (a three-, "
                             "four- or five-card board); got " +
                             std::to_string(board_.size()) + " board cards");
  }
  board_mask_ = cards_mask(board_);
  if (static_cast<std::size_t>(std::popcount(board_mask_)) != board_.size()) {
    throw std::runtime_error("the board repeats a card");
  }
  if (multiway && (board_.size() != 3 || !config.sampled.enabled)) {
    // Everything past two seats is the deal path: one dealt hand a seat and
    // a layered showdown over them. The exact tables are heads-up.
    throw std::runtime_error("PLO past two players is a flop on the sampled core; a turn or "
                             "a river, and the vectorized core, are heads-up in this build");
  }
  if (!multiway && config.players[0].stack != config.players[1].stack) {
    // Unequal stacks make the short seat's call a side pot, and the heads-up
    // showdown below pays the whole pot to one hand. (Heads-up the shorter
    // stack is the effective one, so nothing is lost by asking for it.)
    throw std::runtime_error("PLO solves need equal stacks in this build");
  }
  const bool deals = board_.size() <= 4;

  // Parse both ranges over the canonical 270,725 order, mask them against the
  // board, and only then derive the universe - so a hand that survives is one
  // some seat can actually hold here.
  std::vector<std::vector<float>> canonical(seats);
  for (std::size_t s = 0; s < seats; ++s) {
    canonical[s] = parse_plo_range(config.players[s].range);
    mask_plo_range_vs_board(canonical[s], board_mask_);
    bool any = false;
    for (float w : canonical[s]) {
      if (w > 0.0f) {
        any = true;
        break;
      }
    }
    if (!any) {
      throw std::runtime_error("player " + config.players[s].seat +
                               " has an empty range after board card removal");
    }
  }
  universe_ = PloUniverse::from_ranges(canonical);
  ranges_.resize(seats);
  for (std::size_t s = 0; s < seats; ++s) ranges_[s] = universe_.compact(canonical[s]);

  PostflopTreeParams params;
  params.pot = config.pot;
  params.num_seats = num_seats_;
  params.effective_stack = config.players[0].stack;
  for (std::size_t s = 0; s < seats; ++s) params.stack[s] = config.players[s].stack;
  params.board_mask = board_mask_;
  params.start_street = board_.size() == 3   ? Street::Flop
                        : board_.size() == 4 ? Street::Turn
                                             : Street::River;
  params.preflop_aggressor = config.preflop_aggressor;
  params.pot_limit = true;
  params.flop = config.flop_sizing;
  params.turn = config.turn_sizing;
  params.river = config.river_sizing;
  tree_ = build_postflop_tree(params);
  root_pot_ = tree_[tree_.root()].pot;

  // A flop's 1,176 showdown tables wait for a best response to ask
  // (prepare_exact_terminals); a turn's 48 and a river's one are the solve.
  if (!flop_root()) build_evaluators(config.threads);
  else collect_river_boards();

  if (deals) {
    root_compat_ = std::make_unique<PloCompat>(board_mask_, universe_.hands);
    const std::uint32_t hands = static_cast<std::uint32_t>(universe_.size());
    for (std::uint32_t h = 0; h < hands; ++h) {
      for (Card c : universe_.hands[h].c) blocking_[static_cast<std::size_t>(c)].push_back(h);
    }
    if (!multiway) {
      profile_weight_ =
          root_compat_->total_profile_weight_2p(ranges_[0].data(), ranges_[1].data());
    }
  } else {
    if (evaluators_.size() != 1) {
      throw std::logic_error("a PLO river tree must reach exactly one board");
    }
    profile_weight_ = evaluators_[0]->total_profile_weight_2p(ranges_[0].data(), ranges_[1].data());
  }
  if (!multiway && profile_weight_ <= 0.0) {
    throw std::runtime_error("the ranges have no card-disjoint combination across both seats");
  }
  if (flop_root()) {
    build_deal_tables(config.threads);
    if (multiway) {
      // The same refusal past two seats, asked of the dealer itself: ranges
      // that never fit together would otherwise solve on no deals at all.
      bool any = false;
      Deal probe;
      double w = 0.0;
      for (std::uint64_t t = 0; t < 64 && !any; ++t) {
        sample_ev_deal_multiway(0x9E3779B97F4A7C15ULL, t, probe, w);
        any = w > 0.0;
      }
      if (!any) {
        throw std::runtime_error("the ranges leave no deal in which no two seats share a "
                                 "card (none found in four million draws)");
      }
    }
    // Features are what buckets are cut from; a street of classes or of
    // per-hand rows reads none, and they are most of the setup time.
    const AbstractionConfig& ab = config.sampled.abstraction;
    const bool buckets = ab.flop > 0 || ab.turn > 0 || ab.river > 0;
    if (config.sampled.enabled && ab.enabled && buckets) build_features(config.threads);
  }
}

void PloPostflopGame::collect_river_boards() {
  // Serially, so the list is fixed before any thread fills a slot of it.
  for (const Node& n : tree_.nodes) {
    if (n.kind != NodeKind::Terminal || std::popcount(n.board_mask) != 5) continue;
    evaluator_boards_.push_back(n.board_mask);
  }
  std::sort(evaluator_boards_.begin(), evaluator_boards_.end());
  evaluator_boards_.erase(std::unique(evaluator_boards_.begin(), evaluator_boards_.end()),
                          evaluator_boards_.end());
  evaluators_.resize(evaluator_boards_.size());
}

void PloPostflopGame::build_evaluators(int threads) {
  if (evaluator_boards_.empty()) collect_river_boards();

  ThreadPool pool(resolve_thread_count(threads));
  pool.parallel_for(static_cast<int>(evaluators_.size()), [&](int i) {
    const std::size_t at = static_cast<std::size_t>(i);
    // The root board in the order it was given, then whatever was dealt: the
    // table depends on the set of cards alone.
    std::vector<Card> cards = board_;
    for (int c = 0; c < kNumCards; ++c) {
      const std::uint64_t bit = 1ULL << c;
      if ((evaluator_boards_[at] & bit) && !(board_mask_ & bit)) cards.push_back(static_cast<Card>(c));
    }
    evaluators_[at] = std::make_unique<PloRiverEvaluator>(cards, universe_.hands);
  });

  terminal_eval_.assign(tree_.num_terminal_nodes, nullptr);
  for (const Node& n : tree_.nodes) {
    if (n.kind != NodeKind::Terminal) continue;
    terminal_eval_[n.terminal_index] = evaluator(n.board_mask);
  }
}

const PloRiverEvaluator* PloPostflopGame::evaluator(std::uint64_t board_mask) const {
  const auto it = std::lower_bound(evaluator_boards_.begin(), evaluator_boards_.end(), board_mask);
  if (it == evaluator_boards_.end() || *it != board_mask) return nullptr;
  return evaluators_[static_cast<std::size_t>(it - evaluator_boards_.begin())].get();
}

std::size_t PloPostflopGame::auxiliary_bytes() const {
  std::size_t bytes = deal_and_feature_bytes() + universe_.ids.capacity() * sizeof(std::uint32_t) +
                      universe_.hands.capacity() * sizeof(PloHand) +
                      universe_.masks.capacity() * sizeof(std::uint64_t) +
                      universe_.compact_of_canonical.capacity() * sizeof(std::int32_t) +
                      (ranges_[0].capacity() + ranges_[1].capacity()) * sizeof(float) +
                      evaluator_boards_.capacity() * sizeof(std::uint64_t) +
                      terminal_eval_.capacity() * sizeof(const PloRiverEvaluator*);
  for (const auto& e : evaluators_) {
    if (e) bytes += e->bytes();
  }
  if (root_compat_) bytes += root_compat_->bytes();
  for (const auto& c : turn_compat_) {
    if (c) bytes += c->bytes();
  }
  for (const auto& list : blocking_) bytes += list.capacity() * sizeof(std::uint32_t);
  return bytes;
}

void PloPostflopGame::compat_weights(int seat, const std::vector<std::vector<float>>& reach,
                                     std::vector<float>& out) const {
  out.resize(static_cast<std::size_t>(universe_.size()));
  const float* opp = reach[static_cast<std::size_t>(1 - seat)].data();
  if (root_compat_) root_compat_->compat_reach(opp, out.data());
  else evaluators_[0]->compat_reach(opp, out.data());
}

double PloPostflopGame::total_profile_weight() const {
  if (num_seats_ != 2) {
    throw std::logic_error("total_profile_weight is defined for a heads-up PLO game only: "
                           "past two seats nothing vectorized runs");
  }
  return profile_weight_;
}

void PloPostflopGame::terminal_values(NodeId id, int seat,
                                      const std::vector<std::vector<float>>& reach,
                                      std::vector<float>& out) const {
  const Node& node = tree_[id];
  const double my_delta = static_cast<double>(node.commit[static_cast<std::size_t>(seat)]);
  const double pot = static_cast<double>(node.pot);
  const float* opp = reach[static_cast<std::size_t>(1 - seat)].data();
  if (flop_root() && !exact_ready_) {
    throw std::logic_error("a PLO flop's terminal values need prepare_exact_terminals first");
  }
  const PloRiverEvaluator* eval = terminal_eval_[node.terminal_index];
  out.resize(static_cast<std::size_t>(universe_.size()));
  if (node.terminal_kind == TerminalKind::Fold) {
    // Fold utility depends only on compatibility: on the river, against that
    // river's board (which also zeroes the hands holding the river card); on
    // the turn, against the four-card board; on the flop's own street,
    // against the flop.
    const double u = node.fold_winner == seat ? pot - my_delta : -my_delta;
    if (eval != nullptr) {
      eval->fold_2p(opp, u, out.data());
      return;
    }
    if (flop_root() && std::popcount(node.board_mask) == 4) {
      const int turn = std::countr_zero(node.board_mask & ~board_mask_);
      turn_compat_[static_cast<std::size_t>(turn)]->compat_reach(opp, out.data());
    } else {
      root_compat_->compat_reach(opp, out.data());
    }
    for (float& v : out) v = static_cast<float>(static_cast<double>(v) * u);
    return;
  }
  if (node.terminal_kind != TerminalKind::Showdown || eval == nullptr) {
    throw std::runtime_error("PLO tree holds a terminal that is neither a fold nor a showdown "
                             "on a five-card board");
  }
  eval->showdown_2p(opp, pot, my_delta, out.data());
}

bool PloPostflopGame::fold_and_showdown_values(NodeId fold, NodeId showdown, int seat,
                                               const float* opp, float* fold_out,
                                               float* showdown_out) const {
  const Node& f = tree_[fold];
  const Node& s = tree_[showdown];
  if (f.kind != NodeKind::Terminal || s.kind != NodeKind::Terminal ||
      f.terminal_kind != TerminalKind::Fold || s.terminal_kind != TerminalKind::Showdown) {
    return false;
  }
  if (flop_root() && !exact_ready_) return false;  // terminal_values says why
  const PloRiverEvaluator* eval = terminal_eval_[f.terminal_index];
  if (eval == nullptr || eval != terminal_eval_[s.terminal_index]) return false;
  const std::size_t who = static_cast<std::size_t>(seat);
  const double fold_delta = static_cast<double>(f.commit[who]);
  const double u = f.fold_winner == seat ? static_cast<double>(f.pot) - fold_delta : -fold_delta;
  eval->fold_and_showdown_2p(opp, u, fold_out, static_cast<double>(s.pot),
                             static_cast<double>(s.commit[who]), showdown_out);
  return true;
}


// ---- The exact machinery a flop defers ----

void PloPostflopGame::prepare_exact_terminals(int threads) const {
  if (!flop_root()) return;
  std::call_once(exact_once_, [&] {
    ThreadPool pool(resolve_thread_count(threads));
    pool.parallel_for(static_cast<int>(evaluators_.size()), [&](int i) {
      const std::size_t at = static_cast<std::size_t>(i);
      std::vector<Card> cards = board_;
      for (int c = 0; c < kNumCards; ++c) {
        const std::uint64_t bit = 1ULL << c;
        if ((evaluator_boards_[at] & bit) && !(board_mask_ & bit)) cards.push_back(static_cast<Card>(c));
      }
      evaluators_[at] = std::make_unique<PloRiverEvaluator>(cards, universe_.hands);
    });
    // Folds on the turn: card removal on the flop plus that turn card.
    std::vector<int> turns;
    for (int c = 0; c < kNumCards; ++c) {
      if (!(board_mask_ & (1ULL << c))) turns.push_back(c);
    }
    pool.parallel_for(static_cast<int>(turns.size()), [&](int i) {
      const int c = turns[static_cast<std::size_t>(i)];
      turn_compat_[static_cast<std::size_t>(c)] =
          std::make_unique<PloCompat>(board_mask_ | (1ULL << c), universe_.hands);
    });
    terminal_eval_.assign(tree_.num_terminal_nodes, nullptr);
    for (const Node& n : tree_.nodes) {
      if (n.kind != NodeKind::Terminal) continue;
      terminal_eval_[n.terminal_index] = evaluator(n.board_mask);
    }
    exact_ready_ = true;
  });
}

std::size_t PloPostflopGame::exact_terminal_bytes() const {
  if (!flop_root()) return 0;
  // Per river board: a mask, a strength and a validity byte per universe
  // hand, then per VALID hand its sweep position and fourteen 16-bit slots,
  // and at most 7,462 tie groups (the distinct five-card hand values). The
  // valid count is the universe minus the hands holding either runout card.
  const std::size_t H = static_cast<std::size_t>(universe_.size());
  std::array<std::size_t, kNumCards> holding{};
  for (int c = 0; c < kNumCards; ++c) holding[static_cast<std::size_t>(c)] = blocking_[static_cast<std::size_t>(c)].size();
  std::size_t bytes = 0;
  for (std::uint64_t mask : evaluator_boards_) {
    const std::uint64_t runout = mask & ~board_mask_;
    const int a = std::countr_zero(runout);
    const int b = 63 - std::countl_zero(runout);
    const std::size_t both = pair_holding_[static_cast<std::size_t>(combo_index(static_cast<Card>(b), static_cast<Card>(a)))];
    const std::size_t valid = H - holding[static_cast<std::size_t>(a)] - holding[static_cast<std::size_t>(b)] + both;
    bytes += H * (sizeof(std::uint64_t) + sizeof(std::uint32_t) + sizeof(std::uint8_t)) +
             valid * (sizeof(std::uint32_t) + 14 * sizeof(std::uint16_t)) +
             7462 * sizeof(std::pair<std::uint32_t, std::uint32_t>);
  }
  // Turn folds: one card-removal table per turn card.
  const std::size_t turns = static_cast<std::size_t>(52 - std::popcount(board_mask_));
  bytes += turns * H * (sizeof(std::uint8_t) + 14 * sizeof(std::uint16_t));
  return bytes;
}

std::size_t PloPostflopGame::deal_and_feature_bytes() const {
  std::size_t bytes = 0;
  for (const auto& cdf : range_cdf_) bytes += cdf.capacity() * sizeof(double);
  bytes += (mass1_card_.capacity() + mass1_pair_.capacity() + mass1_triple_.capacity()) * sizeof(double);
  bytes += river_pair_best_.capacity() * sizeof(std::uint32_t) +
           runout_slot_.capacity() * sizeof(std::int32_t) +
           pair_holding_.capacity() * sizeof(std::uint32_t);
  bytes += full_of_universe_.capacity() * sizeof(std::uint32_t) +
           river_hs_.capacity() * sizeof(std::uint16_t) +
           (turn_mean_.capacity() + turn_second_.capacity()) * sizeof(float) +
           (flop_mean_.capacity() + flop_second_.capacity()) * sizeof(double);
  return bytes;
}

// ---- DealGame ----

namespace {

// Index of a three-card set {a > b > c} in [0, C(52,3)).
inline std::size_t triple_index(Card a, Card b, Card c) {
  const auto& ch = plo_detail::kChoose;
  return static_cast<std::size_t>(ch[static_cast<std::size_t>(a)][3] + ch[static_cast<std::size_t>(b)][2] +
                                  ch[static_cast<std::size_t>(c)][1]);
}
constexpr std::size_t kNumTriples = 22100;

// combo_index as one read: the deal's showdown asks it six times a hand.
const std::array<std::uint16_t, kNumCards * kNumCards>& pair_index_table() {
  static const std::array<std::uint16_t, kNumCards * kNumCards> table = [] {
    std::array<std::uint16_t, kNumCards * kNumCards> t{};
    for (int a = 0; a < kNumCards; ++a) {
      for (int b = 0; b < kNumCards; ++b) {
        if (a != b) {
          t[static_cast<std::size_t>(a * kNumCards + b)] =
              static_cast<std::uint16_t>(combo_index(static_cast<Card>(a), static_cast<Card>(b)));
        }
      }
    }
    return t;
  }();
  return table;
}

}  // namespace

void PloPostflopGame::build_deal_tables(int threads) {
  for (int c = 0; c < kNumCards; ++c) {
    if (!(board_mask_ & (1ULL << c))) live_deck_.push_back(static_cast<Card>(c));
  }
  const std::size_t H = static_cast<std::size_t>(universe_.size());
  const std::size_t seats = static_cast<std::size_t>(num_seats_);
  range_cdf_.assign(seats, {});
  range_total_.assign(seats, 0.0);
  for (std::size_t s = 0; s < seats; ++s) {
    range_cdf_[s].resize(H);
    double acc = 0.0;
    for (std::size_t h = 0; h < H; ++h) {
      acc += static_cast<double>(ranges_[s][h]);
      range_cdf_[s][h] = acc;
    }
    range_total_[s] = acc;
  }
  // Seat 1's mass on the hands holding each card, pair and triple, for the
  // inclusion-exclusion that conditions its deal on seat 0's four cards; and
  // the universe's count of hands holding each pair, for the exact
  // estimator's sizing.
  mass1_card_.assign(kNumCards, 0.0);
  mass1_pair_.assign(kNumCombos, 0.0);
  mass1_triple_.assign(kNumTriples, 0.0);
  pair_holding_.assign(kNumCombos, 0);
  for (std::size_t h = 0; h < H; ++h) {
    const PloHand& hand = universe_.hands[h];  // descending
    const double w = static_cast<double>(ranges_[1][h]);
    for (int i = 0; i < 4; ++i) mass1_card_[static_cast<std::size_t>(hand.c[static_cast<std::size_t>(i)])] += w;
    for (int i = 0; i < 4; ++i) {
      for (int j = i + 1; j < 4; ++j) {
        const std::size_t p = static_cast<std::size_t>(
            combo_index(hand.c[static_cast<std::size_t>(i)], hand.c[static_cast<std::size_t>(j)]));
        mass1_pair_[p] += w;
        ++pair_holding_[p];
      }
    }
    for (int i = 0; i < 4; ++i) {
      for (int j = i + 1; j < 4; ++j) {
        for (int k = j + 1; k < 4; ++k) {
          mass1_triple_[triple_index(hand.c[static_cast<std::size_t>(i)], hand.c[static_cast<std::size_t>(j)],
                                     hand.c[static_cast<std::size_t>(k)])] += w;
        }
      }
    }
  }
  // One pair table per river board, by the unordered runout pair: what a
  // deal's showdown reads (six entries per hand).
  runout_slot_.assign(kNumCombos, -1);
  std::vector<std::pair<Card, Card>> runouts;
  for (std::size_t i = 0; i < live_deck_.size(); ++i) {
    for (std::size_t j = i + 1; j < live_deck_.size(); ++j) {
      runout_slot_[static_cast<std::size_t>(combo_index(live_deck_[i], live_deck_[j]))] =
          static_cast<std::int32_t>(runouts.size());
      runouts.emplace_back(live_deck_[i], live_deck_[j]);
    }
  }
  river_pair_best_.assign(runouts.size() * static_cast<std::size_t>(kNumCombos), 0);
  ThreadPool pool(resolve_thread_count(threads));
  pool.parallel_for(static_cast<int>(runouts.size()), [&](int r) {
    std::vector<Card> five = board_;
    five.push_back(runouts[static_cast<std::size_t>(r)].first);
    five.push_back(runouts[static_cast<std::size_t>(r)].second);
    const PloBoardStrength table(five);
    std::copy(table.pair_best.begin(), table.pair_best.end(),
              river_pair_best_.begin() + static_cast<std::ptrdiff_t>(static_cast<std::size_t>(r) * kNumCombos));
  });
}

void PloPostflopGame::sample_deal(std::uint64_t seed, std::uint64_t iter, Deal& out) const {
  // Seats' holes first, then the runout - the order is part of the deal's
  // definition (deal.hpp), and deal_cards is a pure function of (seed, iter).
  const int runout = 5 - static_cast<int>(board_.size());
  const int holes = 4 * num_seats_;
  std::uint8_t drawn[4 * kMaxPloSeats + 2];
  deal_cards(seed, iter, static_cast<int>(live_deck_.size()), holes + runout, drawn);
  out.hole_per_seat = 4;
  out.board_count = runout;
  for (int s = 0; s < num_seats_; ++s) {
    Card c[4];
    for (int k = 0; k < 4; ++k) {
      c[k] = live_deck_[drawn[4 * s + k]];
      out.hole[static_cast<std::size_t>(4 * s + k)] = c[k];
    }
    const int idx = universe_.compact_index(c[0], c[1], c[2], c[3]);
    out.hand[static_cast<std::size_t>(s)] = idx < 0 ? kNoDealHand : static_cast<std::uint32_t>(idx);
  }
  for (int b = 0; b < runout; ++b) {
    out.board[static_cast<std::size_t>(b)] = live_deck_[drawn[holes + b]];
  }
}

bool PloPostflopGame::sample_ev_deal_multiway(std::uint64_t seed, std::uint64_t iter, Deal& out,
                                              double& weight) const {
  const auto unit = [seed, iter](std::uint32_t k) {
    return static_cast<double>(deal_draw(seed, iter, k) >> 11) * 0x1.0p-53;
  };
  const auto pick = [](const std::vector<double>& cdf, double u) {
    const double target = u * cdf.back();
    const auto it = std::upper_bound(cdf.begin(), cdf.end(), target);
    return static_cast<std::uint32_t>(
        std::min<std::ptrdiff_t>(it - cdf.begin(), static_cast<std::ptrdiff_t>(cdf.size()) - 1));
  };
  const int runout = 5 - static_cast<int>(board_.size());
  out.hole_per_seat = 4;
  out.board_count = runout;
  weight = 0.0;
  for (int s = 0; s < num_seats_; ++s) {
    out.hand[static_cast<std::size_t>(s)] = kNoDealHand;
    if (range_total_[static_cast<std::size_t>(s)] <= 0.0) return true;
  }
  // Every seat from its own range, seat by seat, and the WHOLE deal thrown
  // back the moment two seats share a card. A try is then N independent
  // range draws accepted only when they are card-disjoint (stopping at the
  // first collision skips draws whose values no longer matter), so what is
  // kept is the product of the ranges restricted to disjoint profiles -
  // the game's own measure, with nothing for an importance weight to
  // correct. Keeping seat 0 and redrawing only the seat that collided would
  // be a different distribution, and its weight needs the range mass off
  // eight or more dead cards: 162 inclusion-exclusion terms at three seats.
  // Giving up after kMaxDraws loses the iteration and biases nothing, since
  // a try's fate does not depend on the tries before it.
  constexpr std::uint32_t kMaxDraws = 1u << 16;
  std::array<std::uint32_t, kMaxPloSeats> hand{};
  std::uint64_t used = 0;
  std::uint32_t k = 0;
  bool dealt = false;
  while (k + static_cast<std::uint32_t>(num_seats_) <= kMaxDraws) {
    used = 0;
    int s = 0;
    for (; s < num_seats_; ++s) {
      const std::uint32_t cand = pick(range_cdf_[static_cast<std::size_t>(s)], unit(k++));
      const std::uint64_t mask = universe_.masks[cand];
      if (mask & used) break;
      used |= mask;
      hand[static_cast<std::size_t>(s)] = cand;
    }
    if (s == num_seats_) {
      dealt = true;
      break;
    }
  }
  if (!dealt) return true;
  weight = 1.0;
  for (int s = 0; s < num_seats_; ++s) {
    const std::uint32_t h = hand[static_cast<std::size_t>(s)];
    out.hand[static_cast<std::size_t>(s)] = h;
    const PloHand& cards = universe_.hands[h];
    for (std::size_t i = 0; i < 4; ++i) out.hole[4 * static_cast<std::size_t>(s) + i] = cards.c[i];
  }
  // The runout, uniform over the cards left, from its own stream.
  std::uint8_t remaining[kNumCards];
  int n = 0;
  for (Card c : live_deck_) {
    if ((used & (1ULL << c)) == 0) remaining[n++] = static_cast<std::uint8_t>(c);
  }
  std::uint8_t drawn[2];
  deal_cards(seed ^ 0xC2B2AE3D27D4EB4FULL, iter, n, runout, drawn);
  for (int i = 0; i < runout; ++i) out.board[static_cast<std::size_t>(i)] = remaining[drawn[i]];
  return true;
}

bool PloPostflopGame::sample_ev_deal(std::uint64_t seed, std::uint64_t iter, Deal& out,
                                     double& weight) const {
  if (num_seats_ > 2) return sample_ev_deal_multiway(seed, iter, out, weight);
  const auto unit = [seed, iter](std::uint32_t k) {
    return static_cast<double>(deal_draw(seed, iter, k) >> 11) * 0x1.0p-53;
  };
  const auto pick = [](const std::vector<double>& cdf, double u) {
    const double target = u * cdf.back();
    const auto it = std::upper_bound(cdf.begin(), cdf.end(), target);
    return static_cast<std::uint32_t>(
        std::min<std::ptrdiff_t>(it - cdf.begin(), static_cast<std::ptrdiff_t>(cdf.size()) - 1));
  };
  const int runout = 5 - static_cast<int>(board_.size());
  out.hole_per_seat = 4;
  out.board_count = runout;
  out.hand[0] = kNoDealHand;
  out.hand[1] = kNoDealHand;
  weight = 0.0;
  if (range_total_[0] <= 0.0 || range_total_[1] <= 0.0) return true;

  // Seat 0 by its range: nothing is dealt yet and the universe is already
  // off the board, so its mass is its whole range.
  std::uint32_t k = 0;
  const std::uint32_t h0 = pick(range_cdf_[0], unit(k++));
  const PloHand& a = universe_.hands[h0];
  // Seat 1 by its range, conditioned on seat 0's four cards. The mass that
  // conditioning divides out, by inclusion-exclusion over those cards: the
  // whole range, minus the hands holding each card, plus those holding each
  // pair, minus each triple, plus the one holding all four (seat 0's hand).
  double mass = range_total_[1];
  for (int i = 0; i < 4; ++i) mass -= mass1_card_[static_cast<std::size_t>(a.c[static_cast<std::size_t>(i)])];
  for (int i = 0; i < 4; ++i) {
    for (int j = i + 1; j < 4; ++j) {
      mass += mass1_pair_[static_cast<std::size_t>(
          combo_index(a.c[static_cast<std::size_t>(i)], a.c[static_cast<std::size_t>(j)]))];
    }
  }
  for (int i = 0; i < 4; ++i) {
    for (int j = i + 1; j < 4; ++j) {
      for (int l = j + 1; l < 4; ++l) {
        mass -= mass1_triple_[triple_index(a.c[static_cast<std::size_t>(i)], a.c[static_cast<std::size_t>(j)],
                                           a.c[static_cast<std::size_t>(l)])];
      }
    }
  }
  mass += static_cast<double>(ranges_[1][h0]);
  const std::uint64_t used0 = universe_.masks[h0];
  std::uint32_t h1 = kNoDealHand;
  if (mass > 1e-12 * range_total_[1]) {
    for (std::uint32_t t = 0; t < 256; ++t) {
      const std::uint32_t cand = pick(range_cdf_[1], unit(k++));
      if ((universe_.masks[cand] & used0) == 0) {
        h1 = cand;
        break;
      }
    }
  }
  // Weight 0 rather than a fallback draw. It biases the estimate low by the
  // chance that 256 range draws all collide with seat 0, (1 - p)^256 for a
  // compatible share p: below 1e-6 once p passes 5%, and a 40% PLO range
  // keeps p near 70%.
  if (h1 == kNoDealHand) return true;
  weight = range_total_[0] * mass;
  out.hand[0] = h0;
  out.hand[1] = h1;
  const PloHand& b = universe_.hands[h1];
  for (std::size_t i = 0; i < 4; ++i) {
    out.hole[i] = a.c[i];
    out.hole[4 + i] = b.c[i];
  }
  // The runout, uniform over the cards left, from its own stream.
  const std::uint64_t used = used0 | universe_.masks[h1];
  std::uint8_t remaining[kNumCards];
  int n = 0;
  for (Card c : live_deck_) {
    if ((used & (1ULL << c)) == 0) remaining[n++] = static_cast<std::uint8_t>(c);
  }
  std::uint8_t drawn[2];
  deal_cards(seed ^ 0xC2B2AE3D27D4EB4FULL, iter, n, runout, drawn);
  for (int i = 0; i < runout; ++i) out.board[static_cast<std::size_t>(i)] = remaining[drawn[i]];
  return true;
}

std::uint32_t PloPostflopGame::deal_strength(const Deal& deal, int seat) const {
  const auto& index = pair_index_table();
  const std::uint32_t* pairs =
      river_pair_best_.data() +
      static_cast<std::size_t>(runout_slot_[index[static_cast<std::size_t>(deal.board[0]) * kNumCards +
                                                 deal.board[1]]]) *
          static_cast<std::size_t>(kNumCombos);
  const std::uint8_t* c = deal.hole.data() + 4 * seat;
  const std::size_t c0 = static_cast<std::size_t>(c[0]) * kNumCards;
  const std::size_t c1 = static_cast<std::size_t>(c[1]) * kNumCards;
  const std::size_t c2 = static_cast<std::size_t>(c[2]) * kNumCards;
  const std::uint32_t v01 = pairs[index[c0 + c[1]]];
  const std::uint32_t v02 = pairs[index[c0 + c[2]]];
  const std::uint32_t v03 = pairs[index[c0 + c[3]]];
  const std::uint32_t v12 = pairs[index[c1 + c[2]]];
  const std::uint32_t v13 = pairs[index[c1 + c[3]]];
  const std::uint32_t v23 = pairs[index[c2 + c[3]]];
  return std::max(std::max(std::max(v01, v02), std::max(v03, v12)), std::max(v13, v23));
}

void PloPostflopGame::deal_strengths(const Deal& deal, std::vector<std::uint32_t>& out) const {
  // One entry per SEAT (see the class comment): the dealt hands' values.
  out.resize(static_cast<std::size_t>(num_seats_));
  for (int s = 0; s < num_seats_; ++s) out[static_cast<std::size_t>(s)] = deal_strength(deal, s);
}

double PloPostflopGame::deal_showdown_seat(NodeId id, int seat, const Deal&,
                                           const std::vector<std::uint32_t>& strengths) const {
  const Node& node = tree_[id];
  if (num_seats_ > 2) {
    // The layered rule: folded seats' chips stay in, each layer goes to the
    // best hand among the seats that paid into it, ties split.
    std::array<std::uint32_t, kMaxSeats> str{};
    for (int s = 0; s < num_seats_; ++s) {
      str[static_cast<std::size_t>(s)] = strengths[static_cast<std::size_t>(s)];
    }
    return -static_cast<double>(node.commit[static_cast<std::size_t>(seat)]) +
           showdown_share(seat, num_seats_, node.commit, root_pot_, node.folded_mask, str.data());
  }
  const std::uint32_t me = strengths[static_cast<std::size_t>(seat)];
  const std::uint32_t opp = strengths[static_cast<std::size_t>(1 - seat)];
  const double pot = static_cast<double>(node.pot);
  const double share = me > opp ? pot : (me == opp ? pot * 0.5 : 0.0);
  return share - static_cast<double>(node.commit[static_cast<std::size_t>(seat)]);
}

void PloPostflopGame::deal_showdown_pinned(NodeId id, const Deal& deal,
                                           const std::vector<std::uint32_t>& strengths, int num_seats,
                                           std::vector<double>& out) const {
  out.assign(static_cast<std::size_t>(num_seats), 0.0);
  for (int s = 0; s < num_seats; ++s) {
    out[static_cast<std::size_t>(s)] = deal_showdown_seat(id, s, deal, strengths);
  }
}

void PloPostflopGame::deal_showdown_values(NodeId, int, const Deal&, const std::vector<std::uint32_t>&,
                                           std::vector<float>&) const {
  throw std::runtime_error("a PLO flop runs with the pinned hero: no per-hand showdown vector on a "
                           "deal (algorithm.sampled.hero \"pinned\")");
}

// ---- Hand abstraction features ----

void PloPostflopGame::prepare_abstraction_features(int threads) {
  if (!features_) build_features(threads);
}

std::size_t PloPostflopGame::river_slot(std::uint64_t runout) const {
  switch (std::popcount(runout)) {
    case 0:
      if (board_.size() == 5) return 0;
      break;
    case 1:
      if (board_.size() == 4) {
        const Card r = static_cast<Card>(std::countr_zero(runout));
        return static_cast<std::size_t>(std::lower_bound(live_deck_.begin(), live_deck_.end(), r) -
                                        live_deck_.begin());
      }
      break;
    case 2:
      if (flop_root()) {
        const Card a = static_cast<Card>(std::countr_zero(runout));
        const Card b = static_cast<Card>(63 - std::countl_zero(runout));
        return static_cast<std::size_t>(runout_slot_[static_cast<std::size_t>(combo_index(b, a))]);
      }
      break;
    default:
      break;
  }
  throw std::runtime_error("hand abstraction: a PLO river board this tree does not reach");
}

void PloPostflopGame::build_features(int threads) {
  if (live_deck_.empty()) {
    for (int c = 0; c < kNumCards; ++c) {
      if (!(board_mask_ & (1ULL << c))) live_deck_.push_back(static_cast<Card>(c));
    }
  }
  // The opponent HS is measured against: every four-card hand off the root
  // board.
  const std::vector<PloHand>& all = canonical_plo_hands();
  std::vector<PloHand> full;
  std::vector<std::int32_t> full_of_canonical(static_cast<std::size_t>(kNumPloHands), -1);
  for (std::size_t i = 0; i < all.size(); ++i) {
    if (plo_hand_mask(all[i]) & board_mask_) continue;
    full_of_canonical[i] = static_cast<std::int32_t>(full.size());
    full.push_back(all[i]);
  }
  const std::size_t H = static_cast<std::size_t>(universe_.size());
  full_of_universe_.resize(H);
  for (std::size_t h = 0; h < H; ++h) {
    full_of_universe_[h] = static_cast<std::uint32_t>(full_of_canonical[universe_.ids[h]]);
  }
  // The river boards in slot order, as the cards dealt past the root: the
  // runout pairs of a flop root (slot order is runout_slot_'s), each river
  // card of a turn root, and the root itself on a river.
  std::vector<std::uint64_t> runouts;
  if (flop_root()) {
    runouts.resize(river_pair_best_.size() / static_cast<std::size_t>(kNumCombos));
    for (std::size_t i = 0; i < live_deck_.size(); ++i) {
      for (std::size_t j = i + 1; j < live_deck_.size(); ++j) {
        const std::int32_t slot = runout_slot_[static_cast<std::size_t>(combo_index(live_deck_[i], live_deck_[j]))];
        runouts[static_cast<std::size_t>(slot)] = (1ULL << live_deck_[i]) | (1ULL << live_deck_[j]);
      }
    }
  } else if (board_.size() == 4) {
    for (Card r : live_deck_) runouts.push_back(1ULL << r);
  } else {
    runouts.push_back(0);
  }
  const std::size_t boards = runouts.size();
  river_hs_.assign(boards * H, 0);
  ThreadPool pool(resolve_thread_count(threads));
  pool.parallel_for(static_cast<int>(boards), [&](int r) {
    const std::size_t slot = static_cast<std::size_t>(r);
    // The table depends on the set of cards alone.
    std::vector<Card> five = board_;
    for (int c = 0; c < kNumCards; ++c) {
      if (runouts[slot] & (1ULL << c)) five.push_back(static_cast<Card>(c));
    }
    const PloRiverEvaluator eval(five, full);
    const std::vector<float> uniform(full.size(), 1.0f);
    std::vector<float> share(full.size());
    std::vector<float> compat(full.size());
    // Pot 1 and no commitment: wins plus half the ties, over the compatible
    // opponent hands, is the equity.
    eval.showdown_2p(uniform.data(), 1.0, 0.0, share.data());
    eval.compat_reach(uniform.data(), compat.data());
    std::uint16_t* row = river_hs_.data() + slot * H;
    for (std::size_t h = 0; h < H; ++h) {
      const std::size_t f = full_of_universe_[h];
      if (!eval.valid(static_cast<int>(f)) || compat[f] <= 0.0f) continue;
      double hs = static_cast<double>(share[f]) / static_cast<double>(compat[f]);
      hs = std::min(1.0, std::max(0.0, hs));
      row[h] = static_cast<std::uint16_t>(std::lround(hs * 65535.0));
    }
  });
  if (board_.size() == 5) {
    features_ = true;
    return;
  }
  // Turn moments: per turn board, the mean and second moment over the river
  // cards in ascending order. Every hand off the turn board sees 44 rivers.
  // A flop root has one turn board per live card; a turn root has its own.
  const std::size_t T = flop_root() ? live_deck_.size() : 1;
  turn_mean_.assign(T * H, 0.0f);
  turn_second_.assign(T * H, 0.0f);
  pool.parallel_for(static_cast<int>(T), [&](int ti) {
    const std::uint64_t turn_card =
        flop_root() ? (1ULL << live_deck_[static_cast<std::size_t>(ti)]) : 0;
    for (std::size_t h = 0; h < H; ++h) {
      const std::uint64_t hm = universe_.masks[h];
      if (hm & turn_card) continue;
      double sum = 0.0;
      double sum2 = 0.0;
      int n = 0;
      for (Card r : live_deck_) {
        const std::uint64_t rb = 1ULL << r;
        if ((rb & turn_card) || (hm & rb)) continue;
        const std::size_t slot = river_slot(turn_card | rb);
        const double hs = static_cast<double>(river_hs_[slot * H + h]) / 65535.0;
        sum += hs;
        sum2 += hs * hs;
        ++n;
      }
      turn_mean_[static_cast<std::size_t>(ti) * H + h] = static_cast<float>(sum / n);
      turn_second_[static_cast<std::size_t>(ti) * H + h] = static_cast<float>(sum2 / n);
    }
  });
  if (!flop_root()) {
    features_ = true;
    return;
  }
  // Flop moments over every (turn, river) the hand leaves, in double from
  // the river values themselves.
  flop_mean_.assign(H, 0.0);
  flop_second_.assign(H, 0.0);
  const int chunks = static_cast<int>((H + 4095) / 4096);
  pool.parallel_for(chunks, [&](int ci) {
    const std::size_t lo = static_cast<std::size_t>(ci) * 4096;
    const std::size_t hi = std::min(H, lo + 4096);
    for (std::size_t h = lo; h < hi; ++h) {
      const std::uint64_t hm = universe_.masks[h];
      double sum = 0.0;
      double sum2 = 0.0;
      std::size_t n = 0;
      for (std::size_t i = 0; i < live_deck_.size(); ++i) {
        if (hm & (1ULL << live_deck_[i])) continue;
        for (std::size_t j = i + 1; j < live_deck_.size(); ++j) {
          if (hm & (1ULL << live_deck_[j])) continue;
          const std::int32_t slot = runout_slot_[static_cast<std::size_t>(combo_index(live_deck_[i], live_deck_[j]))];
          const double hs = static_cast<double>(river_hs_[static_cast<std::size_t>(slot) * H + h]) / 65535.0;
          sum += hs;
          sum2 += hs * hs;
          ++n;
        }
      }
      flop_mean_[h] = sum / static_cast<double>(n);
      flop_second_[h] = sum2 / static_cast<double>(n);
    }
  });
  features_ = true;
}

void PloPostflopGame::abstraction_moments(std::uint64_t key, std::vector<double>& mean,
                                          std::vector<double>& second,
                                          std::vector<std::uint8_t>& valid) const {
  if (!features_) {
    throw std::logic_error("PLO abstraction features were not built (abstraction off?)");
  }
  const std::size_t H = static_cast<std::size_t>(universe_.size());
  const std::uint64_t board = key & ((std::uint64_t{1} << 52) - 1);
  mean.assign(H, 0.0);
  second.assign(H, 0.0);
  valid.assign(H, 0);
  for (std::size_t h = 0; h < H; ++h) valid[h] = (universe_.masks[h] & board) == 0 ? 1 : 0;
  const std::uint64_t runout = board & ~board_mask_;
  // By the board's own street, whatever the root: a flop's moments, a turn
  // board's (one per turn card of a flop root, the root's own on a turn
  // root), or a river board's HS.
  switch (std::popcount(board)) {
    case 3:
      for (std::size_t h = 0; h < H; ++h) {
        if (!valid[h]) continue;
        mean[h] = flop_mean_[h];
        second[h] = flop_second_[h];
      }
      break;
    case 4: {
      std::size_t ti = 0;
      if (flop_root()) {
        const Card t = static_cast<Card>(std::countr_zero(runout));
        ti = static_cast<std::size_t>(std::lower_bound(live_deck_.begin(), live_deck_.end(), t) -
                                      live_deck_.begin());
      }
      for (std::size_t h = 0; h < H; ++h) {
        if (!valid[h]) continue;
        mean[h] = static_cast<double>(turn_mean_[ti * H + h]);
        second[h] = static_cast<double>(turn_second_[ti * H + h]);
      }
      break;
    }
    case 5: {
      const std::size_t slot = river_slot(runout);
      for (std::size_t h = 0; h < H; ++h) {
        if (!valid[h]) continue;
        const double hs = static_cast<double>(river_hs_[slot * H + h]) / 65535.0;
        mean[h] = hs;
        second[h] = hs * hs;
      }
      break;
    }
    default:
      throw std::runtime_error("hand abstraction: a PLO key is a three-, four- or five-card board");
  }
}

void PloPostflopGame::abstraction_strengths(std::uint64_t key, std::vector<std::uint32_t>& out) const {
  const std::uint64_t board = key & ((std::uint64_t{1} << 52) - 1);
  const std::uint64_t runout = board & ~board_mask_;
  if (!flop_root()) {
    // A turn or river root holds every river board's showdown table, whose
    // strengths are 0 exactly where the board blocks a hand.
    const PloRiverEvaluator* table = std::popcount(board) == 5 ? evaluator(board) : nullptr;
    if (table == nullptr) {
      throw std::runtime_error("hand abstraction: PLO strengths are per river board of this tree");
    }
    out = table->strengths();
    return;
  }
  if (std::popcount(runout) != 2) {
    throw std::runtime_error("hand abstraction: PLO strengths are per river board of a flop tree");
  }
  const Card a = static_cast<Card>(std::countr_zero(runout));
  const Card b = static_cast<Card>(63 - std::countl_zero(runout));
  const std::uint32_t* pairs = river_pairs(b, a);
  const std::size_t H = static_cast<std::size_t>(universe_.size());
  out.assign(H, 0);
  for (std::size_t h = 0; h < H; ++h) {
    if (universe_.masks[h] & board) continue;
    const PloHand& hand = universe_.hands[h];
    std::uint32_t best = 0;
    for (std::size_t i = 0; i < 3; ++i) {
      for (std::size_t j = i + 1; j < 4; ++j) {
        best = std::max(best, pairs[static_cast<std::size_t>(combo_index(hand.c[i], hand.c[j]))]);
      }
    }
    out[h] = best;
  }
}

namespace {

// Monker's class key of one hand on a board (plo-bucketing.md 2.3 / 2.4).
// Flop: four (rank, n) pairs, n = flop cards of the card's suit, sorted
// descending, packed r1..r4 then n1..n4. Turn / river: four (rank, f)
// pairs, f = the card's suit has two (turn) or three (river) board cards,
// sorted descending with a flagged card first on equal ranks, packed as the
// rank nibbles plus the flag mask above them.
std::uint32_t plo_class_key(const PloHand& hand, const std::array<int, 4>& suit_count,
                            int board_cards) {
  std::array<std::uint32_t, 4> c{};
  for (std::size_t i = 0; i < 4; ++i) {
    const int rank = card_rank(hand.c[i]);
    const int sc = suit_count[static_cast<std::size_t>(card_suit(hand.c[i]))];
    const int extra = board_cards == 3 ? sc : (sc >= (board_cards == 4 ? 2 : 3) ? 1 : 0);
    c[i] = static_cast<std::uint32_t>(rank << 2 | extra);
  }
  std::sort(c.begin(), c.end(), std::greater<std::uint32_t>());
  std::uint32_t key = 0;
  if (board_cards == 3) {
    for (std::size_t i = 0; i < 4; ++i) key |= (c[i] >> 2) << (20 - 4 * i);
    for (std::size_t i = 0; i < 4; ++i) key |= (c[i] & 3u) << (6 - 2 * i);
  } else {
    for (std::size_t i = 0; i < 4; ++i) key |= (c[i] >> 2) << (12 - 4 * i);
    for (std::size_t i = 0; i < 4; ++i) key |= (c[i] & 1u) << (19 - i);
  }
  return key;
}

}  // namespace

void PloPostflopGame::abstraction_classes(std::uint64_t key, std::vector<std::uint16_t>& class_of,
                                          std::vector<std::uint8_t>& valid) const {
  const std::uint64_t board = key & ((std::uint64_t{1} << 52) - 1);
  const int board_cards = std::popcount(board);
  std::array<int, 4> suit_count{};
  for (int c = 0; c < kNumCards; ++c) {
    if (board & (1ULL << c)) ++suit_count[static_cast<std::size_t>(card_suit(static_cast<Card>(c)))];
  }
  const std::size_t H = static_cast<std::size_t>(universe_.size());
  std::vector<std::uint32_t> keys(H, 0);
  valid.assign(H, 0);
  std::vector<std::uint32_t> distinct;
  distinct.reserve(H);
  for (std::size_t h = 0; h < H; ++h) {
    if (universe_.masks[h] & board) continue;
    valid[h] = 1;
    keys[h] = plo_class_key(universe_.hands[h], suit_count, board_cards);
    distinct.push_back(keys[h]);
  }
  std::sort(distinct.begin(), distinct.end());
  distinct.erase(std::unique(distinct.begin(), distinct.end()), distinct.end());
  if (distinct.size() > 65536) {
    throw std::runtime_error("hand abstraction: more than 65,536 PLO classes on one board");
  }
  class_of.assign(H, 0);
  for (std::size_t h = 0; h < H; ++h) {
    if (!valid[h]) continue;
    class_of[h] = static_cast<std::uint16_t>(
        std::lower_bound(distinct.begin(), distinct.end(), keys[h]) - distinct.begin());
  }
}

std::size_t PloPostflopGame::abstraction_feature_bytes(Street) const {
  // Per hand of the universe, on any street: the moments are two doubles;
  // the classes a key and its sorted copy (u32 each) and the class id; the
  // strengths one u32 on a flop root (a turn or river root, which the
  // sampled core never solves, copies its showdown table's instead).
  const std::size_t per_hand =
      std::max({2 * sizeof(double), 2 * sizeof(std::uint32_t) + sizeof(std::uint16_t),
                sizeof(std::uint32_t)});
  return static_cast<std::size_t>(universe_.size()) * per_hand;
}

std::uint32_t PloPostflopGame::abstraction_class_count(std::uint64_t key) const {
  std::vector<std::uint16_t> class_of;
  std::vector<std::uint8_t> valid;
  abstraction_classes(key, class_of, valid);
  std::uint32_t count = 0;
  for (std::size_t h = 0; h < class_of.size(); ++h) {
    if (valid[h]) count = std::max<std::uint32_t>(count, class_of[h] + 1u);
  }
  // A board that blocks every hand still has a (never-read) row.
  return std::max<std::uint32_t>(count, 1u);
}

}  // namespace engine
