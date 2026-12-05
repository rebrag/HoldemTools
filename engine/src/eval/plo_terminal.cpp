#include "eval/plo_terminal.hpp"

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <stdexcept>
#include <utility>
#include <vector>

#include "eval/plo_strength.hpp"

namespace engine {

namespace {

// The signed sum of a hand's fourteen running totals: minus the cards, plus
// the pairs, minus the triples. Written out in one fixed order - the solver's
// determinism contract is bitwise, and this is where every number in a PLO
// showdown comes from. The positions are PloSlotMath's: cards a < b < c < d,
// then pairs (a,b) (a,c) (a,d) (b,c) (b,d) (c,d), then triples (a,b,c)
// (a,b,d) (a,c,d) (b,c,d), each sum taken in that order.
inline double gather(const double* acc, const PloSlotMath& m, std::uint32_t q) {
  const std::uint32_t a = q & 0xFFu, b = (q >> 8) & 0xFFu, c = (q >> 16) & 0xFFu, d = q >> 24;
  const double cards = acc[a] + acc[b] + acc[c] + acc[d];
  const std::uint32_t pb = m.pair[b], pc = m.pair[c], pd = m.pair[d];
  const double pairs =
      acc[pb + a] + acc[pc + a] + acc[pd + a] + acc[pc + b] + acc[pd + b] + acc[pd + c];
  const std::uint32_t tc = m.triple[c], td = m.triple[d], jb = m.tri[b], jc = m.tri[c];
  const double triples = acc[tc + jb + a] + acc[td + jb + a] + acc[td + jc + a] + acc[td + jc + b];
  return pairs - cards - triples;
}

// Every total a hand belongs to gains its reach. The fourteen are distinct,
// so the order they are added in changes nothing.
inline void scatter(double* acc, const PloSlotMath& m, std::uint32_t q, double r) {
  const std::uint32_t a = q & 0xFFu, b = (q >> 8) & 0xFFu, c = (q >> 16) & 0xFFu, d = q >> 24;
  acc[a] += r;
  acc[b] += r;
  acc[c] += r;
  acc[d] += r;
  const std::uint32_t pb = m.pair[b], pc = m.pair[c], pd = m.pair[d];
  acc[pb + a] += r;
  acc[pc + a] += r;
  acc[pd + a] += r;
  acc[pc + b] += r;
  acc[pd + b] += r;
  acc[pd + c] += r;
  const std::uint32_t tc = m.triple[c], td = m.triple[d], jb = m.tri[b], jc = m.tri[c];
  acc[tc + jb + a] += r;
  acc[td + jb + a] += r;
  acc[td + jc + a] += r;
  acc[td + jc + b] += r;
}

// The running totals, and for a showdown one partial per hand behind them:
// one buffer per thread, kept between calls, with the totals zeroed and the
// rest left as it was (every caller writes a partial before reading it).
//
// It used to be a vector built per call. That is a heap block of a hundred
// kilobytes to a megabyte and a half taken, zero-filled and returned at every
// terminal visit, and on a turn tree - thousands of terminals, visited from
// every thread at once - the solve spent its time in the allocator and in
// first-touch page faults: sixteen threads were no faster than one.
double* zeroed_totals(std::size_t num_slots, std::size_t extra) {
  static thread_local std::vector<double> buffer;
  if (buffer.size() < num_slots + extra) buffer.resize(num_slots + extra);
  std::fill(buffer.begin(), buffer.begin() + static_cast<std::ptrdiff_t>(num_slots), 0.0);
  return buffer.data();
}

}  // namespace

PloSlotMath::PloSlotMath(std::uint64_t board_mask) {
  std::uint32_t n = 0;
  for (std::size_t c = 0; c < static_cast<std::size_t>(kNumCards); ++c) {
    if ((board_mask & (1ULL << c)) == 0) live[c] = n++;
  }
  const std::uint32_t pair_base = n;
  const std::uint32_t triple_base = pair_base + n * (n - 1) / 2;
  num_slots = static_cast<std::size_t>(triple_base) + static_cast<std::size_t>(n) * (n - 1) * (n - 2) / 6;
  for (std::uint32_t j = 0; j < n; ++j) {
    tri[j] = j * (j - 1) / 2;
    pair[j] = pair_base + tri[j];
    triple[j] = triple_base + (j < 2 ? 0 : j * (j - 1) * (j - 2) / 6);
  }
}

std::uint32_t PloSlotMath::pack(const PloHand& h) const {
  // The hand is in descending card order, so its live numbers ascend from the
  // last card to the first.
  return live[static_cast<std::size_t>(h.c[3])] | live[static_cast<std::size_t>(h.c[2])] << 8 |
         live[static_cast<std::size_t>(h.c[1])] << 16 | live[static_cast<std::size_t>(h.c[0])] << 24;
}

PloCompat::PloCompat(std::uint64_t board_mask, const std::vector<PloHand>& universe)
    : math_(board_mask) {
  const std::size_t hands = universe.size();
  valid_.assign(hands, 0);
  quads_.assign(hands, 0);
  for (std::size_t i = 0; i < hands; ++i) {
    if (plo_hand_mask(universe[i]) & board_mask) continue;
    valid_[i] = 1;
    quads_[i] = math_.pack(universe[i]);
  }
}

std::size_t PloCompat::bytes() const {
  return valid_.capacity() * sizeof(std::uint8_t) + quads_.capacity() * sizeof(std::uint32_t);
}

void PloCompat::compat_reach(const float* opp_reach, float* out) const {
  double* acc = zeroed_totals(math_.num_slots, 0);
  double total = 0.0;
  const std::size_t hands = valid_.size();
  for (std::size_t i = 0; i < hands; ++i) {
    if (!valid_[i]) continue;
    const double r = opp_reach[i];
    if (r == 0.0) continue;
    total += r;
    scatter(acc, math_, quads_[i], r);
  }
  for (std::size_t i = 0; i < hands; ++i) {
    // The identical hand was counted 1 - 4 + 6 - 4 = -1 times by the
    // inclusion-exclusion; adding its reach back nets it out.
    out[i] = valid_[i] ? static_cast<float>(total + gather(acc, math_, quads_[i]) +
                                            static_cast<double>(opp_reach[i]))
                       : 0.0f;
  }
}

double PloCompat::total_profile_weight_2p(const float* r0, const float* r1) const {
  double* acc = zeroed_totals(math_.num_slots, 0);
  double total = 0.0;
  const std::size_t hands = valid_.size();
  for (std::size_t i = 0; i < hands; ++i) {
    if (!valid_[i]) continue;
    const double r = r1[i];
    if (r == 0.0) continue;
    total += r;
    scatter(acc, math_, quads_[i], r);
  }
  double z = 0.0;
  for (std::size_t i = 0; i < hands; ++i) {
    if (!valid_[i]) continue;
    const double w = r0[i];
    if (w == 0.0) continue;
    z += w * (total + gather(acc, math_, quads_[i]) + static_cast<double>(r1[i]));
  }
  return z;
}

PloRiverEvaluator::PloRiverEvaluator(const std::vector<Card>& board,
                                     const std::vector<PloHand>& universe)
    : math_(cards_mask(board)) {
  if (board.size() != 5) throw std::runtime_error("PloRiverEvaluator needs a 5-card board");
  const std::uint64_t board_mask = cards_mask(board);
  const PloBoardStrength table(board);

  const std::size_t hands = universe.size();
  masks_.resize(hands);
  strength_.assign(hands, 0);
  valid_.assign(hands, 0);
  for (std::size_t i = 0; i < hands; ++i) {
    masks_[i] = plo_hand_mask(universe[i]);
    if (masks_[i] & board_mask) {
      blocked_.push_back(static_cast<std::uint32_t>(i));
      continue;
    }
    valid_[i] = 1;
    strength_[i] = table.strength(universe[i]);
    sorted_.push_back(static_cast<std::uint32_t>(i));
  }
  std::sort(sorted_.begin(), sorted_.end(), [this](std::uint32_t a, std::uint32_t b) {
    return strength_[a] != strength_[b] ? strength_[a] < strength_[b] : a < b;
  });
  for (std::size_t begin = 0; begin < sorted_.size();) {
    std::size_t end = begin + 1;
    while (end < sorted_.size() && strength_[sorted_[end]] == strength_[sorted_[begin]]) ++end;
    groups_.emplace_back(static_cast<std::uint32_t>(begin), static_cast<std::uint32_t>(end));
    begin = end;
  }

  quads_.resize(sorted_.size());
  for (std::size_t s = 0; s < sorted_.size(); ++s) quads_[s] = math_.pack(universe[sorted_[s]]);
}

std::size_t PloRiverEvaluator::bytes() const {
  return masks_.capacity() * sizeof(std::uint64_t) + strength_.capacity() * sizeof(std::uint32_t) +
         valid_.capacity() * sizeof(std::uint8_t) + sorted_.capacity() * sizeof(std::uint32_t) +
         groups_.capacity() * sizeof(std::pair<std::uint32_t, std::uint32_t>) +
         quads_.capacity() * sizeof(std::uint32_t) + blocked_.capacity() * sizeof(std::uint32_t);
}

void PloRiverEvaluator::compat_reach(const float* opp_reach, float* out) const {
  double* acc = zeroed_totals(math_.num_slots, 0);
  double total = 0.0;
  const std::size_t count = sorted_.size();
  for (std::size_t s = 0; s < count; ++s) {
    const double r = opp_reach[sorted_[s]];
    if (r == 0.0) continue;
    total += r;
    scatter(acc, math_, quads_[s], r);
  }
  for (const std::uint32_t i : blocked_) out[i] = 0.0f;
  for (std::size_t s = 0; s < count; ++s) {
    const std::uint32_t i = sorted_[s];
    out[i] = static_cast<float>(total + gather(acc, math_, quads_[s]) +
                                static_cast<double>(opp_reach[i]));
  }
}

void PloRiverEvaluator::fold_2p(const float* opp_reach, double utility, float* out) const {
  double* acc = zeroed_totals(math_.num_slots, 0);
  double total = 0.0;
  const std::size_t count = sorted_.size();
  for (std::size_t s = 0; s < count; ++s) {
    const double r = opp_reach[sorted_[s]];
    if (r == 0.0) continue;
    total += r;
    scatter(acc, math_, quads_[s], r);
  }
  // compat_reach's float, then scaled: the two roundings a separate pass
  // over compat_reach's output made, and a blocked hand's zero times the
  // utility (a negative one makes it -0.0f, as that pass did).
  const float blocked = static_cast<float>(static_cast<double>(0.0f) * utility);
  for (const std::uint32_t i : blocked_) out[i] = blocked;
  for (std::size_t s = 0; s < count; ++s) {
    const std::uint32_t i = sorted_[s];
    const float compat = static_cast<float>(total + gather(acc, math_, quads_[s]) +
                                            static_cast<double>(opp_reach[i]));
    out[i] = static_cast<float>(static_cast<double>(compat) * utility);
  }
}

void PloRiverEvaluator::showdown_2p(const float* opp_reach, double pot, double my_delta,
                                    float* out) const {
  showdown_sweep(opp_reach, pot, my_delta, out, 0.0, nullptr);
}

void PloRiverEvaluator::fold_and_showdown_2p(const float* opp_reach, double fold_utility,
                                             float* fold_out, double pot, double my_delta,
                                             float* out) const {
  showdown_sweep(opp_reach, pot, my_delta, out, fold_utility, fold_out);
}

// The showdown, and with it, when `fold_out` is set, a fold against the same
// reach: the sweep's last pass reads every hand's R(h), which is all a fold
// is, so the fold costs a multiply.
void PloRiverEvaluator::showdown_sweep(const float* opp_reach, double pot, double my_delta,
                                       float* out, double fold_utility, float* fold_out) const {
  const std::size_t count = sorted_.size();
  // One buffer: the running totals, then one partial per sorted hand.
  double* acc = zeroed_totals(math_.num_slots, count);
  double* beaten = acc + math_.num_slots;  // strictly-worse mass + worse-or-tied mass
  const std::uint32_t* quads = quads_.data();

  // Ascending sweep. A hand's compatible opponent mass read BEFORE its tie
  // group joins the totals is what it beats outright; read AFTER, it is that
  // plus what it ties. Winning the first and splitting the difference is
  // pot/2 times their sum, so the group needs no totals of its own.
  double total = 0.0;
  for (const auto& [begin, end] : groups_) {
    for (std::uint32_t s = begin; s < end; ++s) {
      // The identical hand is not in the totals yet: no own-hand term.
      beaten[s] = total + gather(acc, math_, quads[s]);
    }
    for (std::uint32_t s = begin; s < end; ++s) {
      const double r = opp_reach[sorted_[s]];
      if (r == 0.0) continue;
      total += r;
      scatter(acc, math_, quads[s], r);
    }
    for (std::uint32_t s = begin; s < end; ++s) {
      // Now it is, and inclusion-exclusion has counted it 1 - 4 + 6 - 4 = -1
      // times; adding its reach back nets it out, as a blocked hand should.
      beaten[s] += total + gather(acc, math_, quads[s]) + static_cast<double>(opp_reach[sorted_[s]]);
    }
  }

  // The totals now hold the whole range, which is every hand's R(h).
  for (const std::uint32_t i : blocked_) out[i] = 0.0f;
  const double half = pot * 0.5;
  if (fold_out == nullptr) {
    for (std::size_t s = 0; s < count; ++s) {
      const std::uint32_t i = sorted_[s];
      const double compat = total + gather(acc, math_, quads[s]) + static_cast<double>(opp_reach[i]);
      out[i] = static_cast<float>(half * beaten[s] - compat * my_delta);
    }
    return;
  }
  // The fold writes what fold_2p writes: compat_reach's float, then scaled.
  const float blocked_fold = static_cast<float>(static_cast<double>(0.0f) * fold_utility);
  for (const std::uint32_t i : blocked_) fold_out[i] = blocked_fold;
  for (std::size_t s = 0; s < count; ++s) {
    const std::uint32_t i = sorted_[s];
    const double compat = total + gather(acc, math_, quads[s]) + static_cast<double>(opp_reach[i]);
    out[i] = static_cast<float>(half * beaten[s] - compat * my_delta);
    const float folded = static_cast<float>(compat);
    fold_out[i] = static_cast<float>(static_cast<double>(folded) * fold_utility);
  }
}

void PloRiverEvaluator::showdown_2p_slow(const float* opp_reach, double pot, double my_delta,
                                         float* out) const {
  const std::size_t hands = strength_.size();
  for (std::size_t i = 0; i < hands; ++i) {
    out[i] = 0.0f;
    if (!valid_[i]) continue;
    const std::uint64_t mask = masks_[i];
    double v = 0.0;
    for (std::size_t o = 0; o < hands; ++o) {
      if (!valid_[o] || (masks_[o] & mask)) continue;
      const double r = opp_reach[o];
      if (r == 0.0) continue;
      double share = 0.0;
      if (strength_[i] > strength_[o]) share = pot;
      else if (strength_[i] == strength_[o]) share = pot * 0.5;
      v += r * (share - my_delta);
    }
    out[i] = static_cast<float>(v);
  }
}

double PloRiverEvaluator::total_profile_weight_2p(const float* r0, const float* r1) const {
  double* acc = zeroed_totals(math_.num_slots, 0);
  double total = 0.0;
  const std::size_t count = sorted_.size();
  for (std::size_t s = 0; s < count; ++s) {
    const double r = r1[sorted_[s]];
    if (r == 0.0) continue;
    total += r;
    scatter(acc, math_, quads_[s], r);
  }
  double z = 0.0;
  for (std::size_t s = 0; s < count; ++s) {
    const std::uint32_t i = sorted_[s];
    const double w = r0[i];
    if (w == 0.0) continue;
    z += w * (total + gather(acc, math_, quads_[s]) + static_cast<double>(r1[i]));
  }
  return z;
}

}  // namespace engine
