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

constexpr std::size_t kSlots = 14;

// The signed sum of a hand's fourteen running totals: minus the cards, plus
// the pairs, minus the triples. Written out in one fixed order - the solver's
// determinism contract is bitwise, and this is where every number in a PLO
// showdown comes from.
inline double gather(const double* acc, const std::uint16_t* slot) {
  const double cards = acc[slot[0]] + acc[slot[1]] + acc[slot[2]] + acc[slot[3]];
  const double pairs =
      acc[slot[4]] + acc[slot[5]] + acc[slot[6]] + acc[slot[7]] + acc[slot[8]] + acc[slot[9]];
  const double triples = acc[slot[10]] + acc[slot[11]] + acc[slot[12]] + acc[slot[13]];
  return pairs - cards - triples;
}

inline void scatter(double* acc, const std::uint16_t* slot, double r) {
  for (std::size_t k = 0; k < kSlots; ++k) acc[slot[k]] += r;
}

}  // namespace

PloRiverEvaluator::PloRiverEvaluator(const std::vector<Card>& board,
                                     const std::vector<PloHand>& universe) {
  if (board.size() != 5) throw std::runtime_error("PloRiverEvaluator needs a 5-card board");
  const std::uint64_t board_mask = cards_mask(board);
  const PloBoardStrength table(board);

  // Live cards are numbered 0..n-1 in ascending card order; the running
  // totals are laid out cards, then pairs, then triples of those numbers.
  std::array<std::uint32_t, kNumCards> live{};
  std::uint32_t n = 0;
  for (std::size_t c = 0; c < static_cast<std::size_t>(kNumCards); ++c) {
    if ((board_mask & (1ULL << c)) == 0) live[c] = n++;
  }
  const std::uint32_t pair_base = n;
  const std::uint32_t triple_base = pair_base + n * (n - 1) / 2;
  num_slots_ = static_cast<std::size_t>(triple_base) + static_cast<std::size_t>(n) * (n - 1) * (n - 2) / 6;
  if (num_slots_ > 65536) throw std::logic_error("PLO running totals overflow a 16-bit slot index");
  auto pair_slot = [pair_base](std::uint32_t i, std::uint32_t j) {  // i < j
    return static_cast<std::uint16_t>(pair_base + j * (j - 1) / 2 + i);
  };
  auto triple_slot = [triple_base](std::uint32_t i, std::uint32_t j, std::uint32_t k) {  // i < j < k
    return static_cast<std::uint16_t>(triple_base + k * (k - 1) * (k - 2) / 6 + j * (j - 1) / 2 + i);
  };

  const std::size_t hands = universe.size();
  masks_.resize(hands);
  strength_.assign(hands, 0);
  valid_.assign(hands, 0);
  for (std::size_t i = 0; i < hands; ++i) {
    masks_[i] = plo_hand_mask(universe[i]);
    if (masks_[i] & board_mask) continue;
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

  slots_.resize(sorted_.size() * kSlots);
  for (std::size_t s = 0; s < sorted_.size(); ++s) {
    const PloHand& h = universe[sorted_[s]];
    // The hand is in descending card order, so its live numbers ascend from
    // the last card to the first.
    const std::uint32_t a = live[static_cast<std::size_t>(h.c[3])];
    const std::uint32_t b = live[static_cast<std::size_t>(h.c[2])];
    const std::uint32_t c = live[static_cast<std::size_t>(h.c[1])];
    const std::uint32_t d = live[static_cast<std::size_t>(h.c[0])];
    std::uint16_t* slot = slots_.data() + s * kSlots;
    slot[0] = static_cast<std::uint16_t>(a);
    slot[1] = static_cast<std::uint16_t>(b);
    slot[2] = static_cast<std::uint16_t>(c);
    slot[3] = static_cast<std::uint16_t>(d);
    slot[4] = pair_slot(a, b);
    slot[5] = pair_slot(a, c);
    slot[6] = pair_slot(a, d);
    slot[7] = pair_slot(b, c);
    slot[8] = pair_slot(b, d);
    slot[9] = pair_slot(c, d);
    slot[10] = triple_slot(a, b, c);
    slot[11] = triple_slot(a, b, d);
    slot[12] = triple_slot(a, c, d);
    slot[13] = triple_slot(b, c, d);
  }
}

std::size_t PloRiverEvaluator::bytes() const {
  return masks_.capacity() * sizeof(std::uint64_t) + strength_.capacity() * sizeof(std::uint32_t) +
         valid_.capacity() * sizeof(std::uint8_t) + sorted_.capacity() * sizeof(std::uint32_t) +
         groups_.capacity() * sizeof(std::pair<std::uint32_t, std::uint32_t>) +
         slots_.capacity() * sizeof(std::uint16_t);
}

void PloRiverEvaluator::compat_reach(const float* opp_reach, float* out) const {
  std::vector<double> acc(num_slots_, 0.0);
  double total = 0.0;
  const std::size_t count = sorted_.size();
  for (std::size_t s = 0; s < count; ++s) {
    const double r = opp_reach[sorted_[s]];
    if (r == 0.0) continue;
    total += r;
    scatter(acc.data(), slots_.data() + s * kSlots, r);
  }
  const std::size_t hands = strength_.size();
  for (std::size_t i = 0; i < hands; ++i) out[i] = 0.0f;
  for (std::size_t s = 0; s < count; ++s) {
    const std::uint32_t i = sorted_[s];
    out[i] = static_cast<float>(total + gather(acc.data(), slots_.data() + s * kSlots) +
                                static_cast<double>(opp_reach[i]));
  }
}

void PloRiverEvaluator::showdown_2p(const float* opp_reach, double pot, double my_delta,
                                    float* out) const {
  const std::size_t count = sorted_.size();
  // One allocation: the running totals, then one partial per sorted hand.
  std::vector<double> work(num_slots_ + count, 0.0);
  double* acc = work.data();
  double* beaten = acc + num_slots_;  // strictly-worse mass + worse-or-tied mass
  const std::uint16_t* slots = slots_.data();

  // Ascending sweep. A hand's compatible opponent mass read BEFORE its tie
  // group joins the totals is what it beats outright; read AFTER, it is that
  // plus what it ties. Winning the first and splitting the difference is
  // pot/2 times their sum, so the group needs no totals of its own.
  double total = 0.0;
  for (const auto& [begin, end] : groups_) {
    for (std::uint32_t s = begin; s < end; ++s) {
      // The identical hand is not in the totals yet: no own-hand term.
      beaten[s] = total + gather(acc, slots + s * kSlots);
    }
    for (std::uint32_t s = begin; s < end; ++s) {
      const double r = opp_reach[sorted_[s]];
      if (r == 0.0) continue;
      total += r;
      scatter(acc, slots + s * kSlots, r);
    }
    for (std::uint32_t s = begin; s < end; ++s) {
      // Now it is, and inclusion-exclusion has counted it 1 - 4 + 6 - 4 = -1
      // times; adding its reach back nets it out, as a blocked hand should.
      beaten[s] += total + gather(acc, slots + s * kSlots) + static_cast<double>(opp_reach[sorted_[s]]);
    }
  }

  // The totals now hold the whole range, which is every hand's R(h).
  const std::size_t hands = strength_.size();
  for (std::size_t i = 0; i < hands; ++i) out[i] = 0.0f;
  const double half = pot * 0.5;
  for (std::size_t s = 0; s < count; ++s) {
    const std::uint32_t i = sorted_[s];
    const double compat = total + gather(acc, slots + s * kSlots) + static_cast<double>(opp_reach[i]);
    out[i] = static_cast<float>(half * beaten[s] - compat * my_delta);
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
  std::vector<double> acc(num_slots_, 0.0);
  double total = 0.0;
  const std::size_t count = sorted_.size();
  for (std::size_t s = 0; s < count; ++s) {
    const double r = r1[sorted_[s]];
    if (r == 0.0) continue;
    total += r;
    scatter(acc.data(), slots_.data() + s * kSlots, r);
  }
  double z = 0.0;
  for (std::size_t s = 0; s < count; ++s) {
    const std::uint32_t i = sorted_[s];
    const double w = r0[i];
    if (w == 0.0) continue;
    z += w * (total + gather(acc.data(), slots_.data() + s * kSlots) + static_cast<double>(r1[i]));
  }
  return z;
}

}  // namespace engine
