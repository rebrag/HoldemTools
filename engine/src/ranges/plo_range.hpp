#pragma once
#include <array>
#include <cstddef>
#include <cstdint>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

#include "cards/cards.hpp"
#include "cards/plo_hands.hpp"

namespace engine {

// PLO range strings -> per-hand weights over the canonical 270,725 order.
//
// The grammar is a strict SUBSET of the filter syntax GTO Wizard's PLO
// reports use (docs/reference/gtowizard-api/hand-categories.txt), so a range
// written for this parser means the same thing there and the parser can grow
// toward the rest without changing what an existing string selects.
//
//   range  := entry ("," entry)*           later entries override earlier ones
//   entry  := ["!"] term (( ":" | "!" ) term)* [":" weight]
//             ":" narrows (AND), "!" excludes (AND NOT), left to right
//   weight := a decimal in [0, 1] written with a point, or "0" or "1"
//             (so "99" is a pair of nines, never a weight)
//   term   := "*" | "random"               every hand
//           | card+                        one to four cards, see below
//
// A term is a list of up to four CARD PATTERNS and selects the hands that
// CONTAIN it: some assignment of the patterns to distinct hole cards fits.
// Each pattern is an optional rank followed by an optional suit:
//
//   rank   2-9 T J Q K A      that rank (upper case only)
//          R O N P            rank variables: distinct letters are distinct
//                             ranks, and differ from every rank the term names
//   suit   c d h s            that suit (lower case only)
//          w x y z            suit variables, same rule
//
// So `AA` is two aces (and anything), `AKQJ` one of each, `AhKhQdJd` exactly
// that hand, `RONP` four different ranks, `RR` a pair, `RROO` two pair,
// `xxyy` double-suited, `xx!xxyy` single-suited, `wxyz` rainbow, `Axx` an ace
// with another card of its suit, `Ayxx` an ace beside two cards of one other
// suit. Containment is the reading of their data that makes every category in
// that file come out right; the two cases it leaves open are settled here as
// the rule above gives them: trips and quads are `RR` but not `RROO`.
//
// Not supported yet, and refused rather than guessed at: rank ranges
// (`[KK-TT]`, `[TJQ+]`), OR-groups (`( , )`) and gap filters (`$0g`).

namespace plo_range_detail {

inline constexpr int kAny = -1;
inline constexpr int kVarBase = 16;  // variable k of a kind is kVarBase + k
inline constexpr char kRankVars[] = "RONP";
inline constexpr char kSuitVars[] = "wxyz";

struct CardPattern {
  int rank = kAny;  // 0..12 literal, kVarBase.. variable, kAny
  int suit = kAny;  // 0..3 literal, kVarBase.. variable, kAny
};

struct Term {
  bool all = false;
  std::vector<CardPattern> cards;   // at most four
  std::uint32_t literal_ranks = 0;  // bit per rank the term names
  std::uint32_t literal_suits = 0;  // bit per suit the term names
};

struct Binding {
  std::array<int, 4> rank{{kAny, kAny, kAny, kAny}};
  std::array<int, 4> suit{{kAny, kAny, kAny, kAny}};
};

inline int index_in(const char* set, char ch) {
  for (int i = 0; set[i] != '\0'; ++i) {
    if (set[i] == ch) return i;
  }
  return -1;
}

// Fit `value` to one field of a pattern, binding a variable if it is free.
// `literals` is the bitmask of values the term names outright.
inline bool fit(int want, int value, std::uint32_t literals, std::array<int, 4>& bound) {
  if (want == kAny) return true;
  if (want < kVarBase) return want == value;
  const std::size_t var = static_cast<std::size_t>(want - kVarBase);
  if (bound[var] != kAny) return bound[var] == value;
  if (literals & (1u << value)) return false;
  for (int other : bound) {
    if (other == value) return false;
  }
  bound[var] = value;
  return true;
}

inline bool match_from(const Term& term, const PloHand& hand, std::size_t next, unsigned used, Binding binding) {
  if (next == term.cards.size()) return true;
  const CardPattern& want = term.cards[next];
  for (std::size_t i = 0; i < hand.c.size(); ++i) {
    if (used & (1u << i)) continue;
    Binding trial = binding;
    if (!fit(want.rank, card_rank(hand.c[i]), term.literal_ranks, trial.rank)) continue;
    if (!fit(want.suit, card_suit(hand.c[i]), term.literal_suits, trial.suit)) continue;
    if (match_from(term, hand, next + 1, used | (1u << i), trial)) return true;
  }
  return false;
}

inline bool matches(const Term& term, const PloHand& hand) {
  return term.all || match_from(term, hand, 0, 0u, Binding{});
}

inline std::string trimmed(const std::string& text) {
  std::size_t begin = 0;
  std::size_t end = text.size();
  auto blank = [](char ch) { return ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n'; };
  while (begin < end && blank(text[begin])) ++begin;
  while (end > begin && blank(text[end - 1])) --end;
  return text.substr(begin, end - begin);
}

inline Term parse_term(const std::string& raw, const std::string& entry) {
  const std::string text = trimmed(raw);
  Term term;
  if (text == "*" || text == "random") {
    term.all = true;
    return term;
  }
  if (text.empty()) throw std::runtime_error("empty term in PLO range entry '" + entry + "'");
  std::size_t i = 0;
  while (i < text.size()) {
    CardPattern card;
    const char ch = text[i];
    const int rank = index_in(kRankChars, ch);
    const int rank_var = index_in(kRankVars, ch);
    if (rank >= 0 || rank_var >= 0) {
      card.rank = rank >= 0 ? rank : kVarBase + rank_var;
      ++i;
    }
    if (i < text.size()) {
      const int suit = index_in(kSuitChars, text[i]);
      const int suit_var = index_in(kSuitVars, text[i]);
      if (suit >= 0 || suit_var >= 0) {
        card.suit = suit >= 0 ? suit : kVarBase + suit_var;
        ++i;
      }
    }
    if (card.rank == kAny && card.suit == kAny) {
      throw std::runtime_error(std::string("bad character '") + ch + "' in PLO range term '" + text +
                               "' (ranks are 2-9 T J Q K A or the variables R O N P, upper case; suits are "
                               "c d h s or the variables w x y z, lower case)");
    }
    if (card.rank >= 0 && card.rank < kVarBase) term.literal_ranks |= 1u << card.rank;
    if (card.suit >= 0 && card.suit < kVarBase) term.literal_suits |= 1u << card.suit;
    term.cards.push_back(card);
  }
  if (term.cards.size() > static_cast<std::size_t>(kPloHoleCards)) {
    throw std::runtime_error("PLO range term '" + text + "' names more than four cards");
  }
  for (std::size_t a = 0; a < term.cards.size(); ++a) {
    for (std::size_t b = a + 1; b < term.cards.size(); ++b) {
      const CardPattern& x = term.cards[a];
      const CardPattern& y = term.cards[b];
      const bool exact = x.rank >= 0 && x.rank < kVarBase && x.suit >= 0 && x.suit < kVarBase;
      if (exact && x.rank == y.rank && x.suit == y.suit) {
        throw std::runtime_error("PLO range term '" + text + "' names the same card twice");
      }
    }
  }
  return term;
}

// A term that names four exact cards: the index of that hand, else -1.
inline int exact_hand_index(const Term& term) {
  if (term.all || term.cards.size() != static_cast<std::size_t>(kPloHoleCards)) return -1;
  std::array<Card, 4> cards{};
  for (std::size_t i = 0; i < cards.size(); ++i) {
    const CardPattern& c = term.cards[i];
    if (c.rank < 0 || c.rank >= kVarBase || c.suit < 0 || c.suit >= kVarBase) return -1;
    cards[i] = static_cast<Card>(c.rank * 4 + c.suit);
  }
  return plo_hand_index(cards[0], cards[1], cards[2], cards[3]);
}

inline bool is_weight(const std::string& text) {
  if (text.empty()) return false;
  int points = 0;
  int digits = 0;
  for (char ch : text) {
    if (ch == '.') ++points;
    else if (ch >= '0' && ch <= '9') ++digits;
    else return false;
  }
  if (points > 1 || digits == 0) return false;
  return points == 1 || text == "0" || text == "1";
}

}  // namespace plo_range_detail

inline std::vector<float> parse_plo_range(const std::string& text) {
  namespace d = plo_range_detail;
  std::vector<float> weights(static_cast<std::size_t>(kNumPloHands), 0.0f);
  const std::vector<PloHand>& hands = canonical_plo_hands();

  std::size_t pos = 0;
  while (pos <= text.size()) {
    std::size_t comma = text.find(',', pos);
    if (comma == std::string::npos) comma = text.size();
    const std::string entry = d::trimmed(text.substr(pos, comma - pos));
    pos = comma + 1;
    if (entry.empty()) continue;

    for (char ch : entry) {
      if (ch == '(' || ch == ')' || ch == '[' || ch == ']' || ch == '$') {
        throw std::runtime_error(std::string("PLO range syntax '") + ch +
                                 "' is not supported yet (rank ranges, OR-groups and gap filters): '" + entry +
                                 "'");
      }
    }

    // Split on the two operators. The first term is an AND unless the entry
    // opens with '!'.
    std::vector<std::pair<bool, std::string>> pieces;  // (negated, text)
    {
      bool negated = false;
      std::size_t start = 0;
      if (entry[0] == '!') {
        negated = true;
        start = 1;
      }
      for (std::size_t i = start; i <= entry.size(); ++i) {
        if (i == entry.size() || entry[i] == ':' || entry[i] == '!') {
          pieces.emplace_back(negated, entry.substr(start, i - start));
          if (i < entry.size()) negated = entry[i] == '!';
          start = i + 1;
        }
      }
    }

    float weight = 1.0f;
    if (pieces.size() > 1 && !pieces.back().first && d::is_weight(d::trimmed(pieces.back().second))) {
      weight = std::stof(d::trimmed(pieces.back().second));
      if (weight < 0.0f || weight > 1.0f) {
        throw std::runtime_error("PLO range weight out of [0,1]: '" + entry + "'");
      }
      pieces.pop_back();
    }

    std::vector<std::pair<bool, d::Term>> terms;
    terms.reserve(pieces.size());
    for (const auto& piece : pieces) terms.emplace_back(piece.first, d::parse_term(piece.second, entry));

    // One exact hand is an index, not a scan: a range file listing tens of
    // thousands of hands would otherwise cost a pass over all 270,725 each.
    if (terms.size() == 1 && !terms[0].first) {
      const int exact = d::exact_hand_index(terms[0].second);
      if (exact >= 0) {
        weights[static_cast<std::size_t>(exact)] = weight;
        continue;
      }
    }

    for (std::size_t h = 0; h < hands.size(); ++h) {
      bool keep = true;
      for (const auto& term : terms) {
        if (d::matches(term.second, hands[h]) == term.first) {
          keep = false;
          break;
        }
      }
      if (keep) weights[h] = weight;
    }
  }
  return weights;
}

// Zero out hands that share a card with the board.
inline void mask_plo_range_vs_board(std::vector<float>& weights, std::uint64_t board_mask) {
  const std::vector<PloHand>& hands = canonical_plo_hands();
  for (std::size_t h = 0; h < hands.size(); ++h) {
    if (plo_hand_mask(hands[h]) & board_mask) weights[h] = 0.0f;
  }
}

}  // namespace engine
