#include <doctest/doctest.h>

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <random>
#include <stdexcept>
#include <string>
#include <vector>

#include "cards/cards.hpp"
#include "cards/plo_hands.hpp"
#include "eval/hand_eval.hpp"
#include "eval/plo_strength.hpp"
#include "ranges/plo_range.hpp"
#include "ranges/plo_universe.hpp"

using namespace engine;

namespace {

PloHand hand_of(const char* text) {
  const std::vector<Card> cards = parse_cards(text);
  REQUIRE(cards.size() == 4);
  return make_plo_hand(cards[0], cards[1], cards[2], cards[3]);
}

// Omaha's rule spelled out the slow way: the best of all 6 x 10 = 60 hands
// made of exactly two hole cards and exactly three board cards.
std::uint32_t brute_strength(const PloHand& hand, const std::vector<Card>& board) {
  std::uint32_t best = 0;
  for (std::size_t a = 0; a < 4; ++a) {
    for (std::size_t b = a + 1; b < 4; ++b) {
      for (std::size_t i = 0; i < 5; ++i) {
        for (std::size_t j = i + 1; j < 5; ++j) {
          for (std::size_t k = j + 1; k < 5; ++k) {
            const Card five[5] = {hand.c[a], hand.c[b], board[i], board[j], board[k]};
            best = std::max(best, evaluate7(five, 5));
          }
        }
      }
    }
  }
  return best;
}

int count_live(const std::vector<float>& weights) {
  return static_cast<int>(std::count_if(weights.begin(), weights.end(), [](float w) { return w > 0.0f; }));
}

int count_range(const char* text) { return count_live(parse_plo_range(text)); }

int category(std::uint32_t strength) { return static_cast<int>(strength >> 20); }

}  // namespace

TEST_CASE("PLO hand index is a bijection onto the canonical order") {
  const std::vector<PloHand>& hands = canonical_plo_hands();
  REQUIRE(hands.size() == static_cast<std::size_t>(kNumPloHands));

  CHECK(plo_hand_to_string(0) == "AsAhAdAc");
  CHECK(plo_hand_to_string(1) == "AsAhAdKs");
  CHECK(plo_hand_to_string(kNumPloHands - 1) == "2s2h2d2c");

  bool round_trip = true;
  bool ordered = true;
  bool descending = true;
  for (std::size_t i = 0; i < hands.size(); ++i) {
    const PloHand& h = hands[i];
    if (plo_hand_index(h) != static_cast<int>(i)) round_trip = false;
    if (!(h.c[0] > h.c[1] && h.c[1] > h.c[2] && h.c[2] > h.c[3])) descending = false;
    // Canonical order is the descending card tuple, descending.
    if (i > 0 && !(hands[i - 1].c > h.c)) ordered = false;
  }
  CHECK(round_trip);
  CHECK(descending);
  CHECK(ordered);

  // Any card order names the same hand.
  CHECK(plo_hand_index(parse_cards("Tc")[0], parse_cards("Ad")[0], parse_cards("Td")[0],
                       parse_cards("Ac")[0]) == plo_hand_index(hand_of("AdAcTdTc")));
  CHECK(plo_hand_to_string(hand_of("Tc Ad Td Ac")) == "AdAcTdTc");
  CHECK(plo_hand_mask(hand_of("AsKsQsJs")) == cards_mask(parse_cards("AsKsQsJs")));
}

TEST_CASE("PLO strength is the best of two hole cards plus three board cards") {
  std::mt19937 rng(20261204);
  const char* boards[] = {
      "Qs Jh 2h 8d 6c",  // rainbow-ish, unpaired
      "Kh 9h 5h 3h 2c",  // four to a flush
      "As Ah Kd Kc 7s",  // two pair on board
      "9c 8d 7h 6s 5c",  // straight on board
      "Ts Td Tc 4h 4d",  // full house on board
      "Ah Kh Qh Jh Th",  // royal flush on board
  };
  for (const char* text : boards) {
    const std::vector<Card> board = parse_cards(text);
    const PloBoardStrength table(board);
    const std::uint64_t board_mask = cards_mask(board);
    const std::vector<PloHand>& hands = canonical_plo_hands();
    std::uniform_int_distribution<std::size_t> pick(0, hands.size() - 1);
    int checked = 0;
    bool agree = true;
    while (checked < 4000) {
      const PloHand& h = hands[pick(rng)];
      if (plo_hand_mask(h) & board_mask) continue;
      ++checked;
      if (table.strength(h) != brute_strength(h, board)) agree = false;
    }
    CHECK_MESSAGE(agree, "board " << text);
  }
}

TEST_CASE("PLO strength obeys the two-and-three rule where hold'em would not") {
  {
    // Four hearts on the board. One heart in the hand is no flush in Omaha
    // (it would be the nut flush in hold'em); two hearts are.
    const std::vector<Card> board = parse_cards("Kh 9h 5h 3h 2c");
    const PloBoardStrength table(board);
    CHECK(category(table.strength(hand_of("Ah Ks Qd Jc"))) == 1);  // a pair of kings
    CHECK(category(table.strength(hand_of("Ah 4h Qd Jc"))) == 5);  // the flush
    // In hold'em terms the one-heart hand would outrank it.
    const std::vector<Card> seven = parse_cards("Ah Ks Kh 9h 5h 3h 2c");
    CHECK(category(evaluate7(seven.data(), 7)) == 5);
  }
  {
    // A straight on the board does not play: a hand needs two of its own
    // cards in it.
    const std::vector<Card> board = parse_cards("9c 8d 7h 6s 5c");
    const PloBoardStrength table(board);
    CHECK(category(table.strength(hand_of("As Ah Kd Kc"))) == 1);  // just aces
    CHECK(category(table.strength(hand_of("Td 4s 2h 2d"))) == 1);  // one card to either end: twos
    CHECK(category(table.strength(hand_of("Td Js 2h 2d"))) == 4);  // J-T + 9-8-7
    CHECK(category(table.strength(hand_of("Td 6d 2h 2s"))) == 4);  // T-6 + 9-8-7
    CHECK(table.strength(hand_of("Td Js 2h 2d")) > table.strength(hand_of("Td 6d 2h 2s")));
  }
  {
    // A full house on the board is nobody's either: two unpaired hole cards
    // can take only three of its cards, which leaves trips.
    const std::vector<Card> board = parse_cards("Ts Td Tc 4h 4d");
    const PloBoardStrength table(board);
    CHECK(category(table.strength(hand_of("As Kh Qd Jc"))) == 3);  // A-K + T-T-T
    CHECK(category(table.strength(hand_of("As Ah Kd Qc"))) == 6);  // A-A + T-T-T
    CHECK(category(table.strength(hand_of("Th As Kd Qc"))) == 7);  // Th-A + T-T-T
    CHECK(category(table.strength(hand_of("4s 4c Kd Qc"))) == 7);  // 4-4 + 4-4-T
  }
  {
    // A royal flush on the board is nobody's: two hole cards must play.
    const std::vector<Card> board = parse_cards("Ah Kh Qh Jh Th");
    const PloBoardStrength table(board);
    CHECK(category(table.strength(hand_of("2s 2d 3c 3d"))) < 8);
    CHECK(category(table.strength(hand_of("9h 8h 3c 3d"))) == 8);  // 9h8h + QhJhTh
  }
}

TEST_CASE("PLO range grammar selects by containment") {
  CHECK(count_range("*") == 270725);
  CHECK(count_range("random") == 270725);
  CHECK(count_range("") == 0);

  // Rank patterns.
  CHECK(count_range("AA") == 6961);       // 6*C(48,2) + 4*48 + 1
  CHECK(count_range("RONP") == 183040);   // C(13,4) * 4^4
  CHECK(count_range("RROO") == 2808);     // C(13,2) * 6 * 6
  CHECK(count_range("RR!RROO") == 84877); // one pair 82,368 + trips 2,496 + quads 13
  CHECK(count_range("AKQJ") == 256);

  // Suit shapes.
  CHECK(count_range("wxyz") == 28561);     // 13^4
  CHECK(count_range("xxyy") == 36504);     // C(4,2) * C(13,2)^2
  CHECK(count_range("xx!xxyy") == 205660); // the rest
  CHECK(count_range("RONP:xxyy") == 25740);
  CHECK(count_range("RONP:xxyy") + count_range("RONP:xx!xxyy") + count_range("RONP:wxyz") == 183040);

  // Rank and suit together, against a predicate written the long way.
  {
    const std::vector<float> suited_ace = parse_plo_range("Axx");
    const std::vector<float> offsuit_ace = parse_plo_range("Ayxx");
    const std::vector<PloHand>& hands = canonical_plo_hands();
    bool suited_ok = true;
    bool offsuit_ok = true;
    for (std::size_t i = 0; i < hands.size(); ++i) {
      int suit_count[4] = {0, 0, 0, 0};
      for (Card c : hands[i].c) ++suit_count[card_suit(c)];
      bool has_suited_ace = false;
      bool has_offsuit_ace = false;
      for (Card c : hands[i].c) {
        if (card_rank(c) != 12) continue;
        if (suit_count[card_suit(c)] >= 2) has_suited_ace = true;
        for (int s = 0; s < 4; ++s) {
          if (s == card_suit(c)) continue;
          if (suit_count[s] >= 2) has_offsuit_ace = true;
        }
      }
      if ((suited_ace[i] > 0.0f) != has_suited_ace) suited_ok = false;
      if ((offsuit_ace[i] > 0.0f) != has_offsuit_ace) offsuit_ok = false;
    }
    CHECK(suited_ok);
    CHECK(offsuit_ok);
  }

  // Exact hands, weights, overrides.
  {
    const std::vector<float> one = parse_plo_range("AhKhQdJd");
    CHECK(count_live(one) == 1);
    CHECK(one[static_cast<std::size_t>(plo_hand_index(hand_of("Jd Qd Kh Ah")))] == 1.0f);
    CHECK(count_range("AhKhQdJd, AsKsQsJs:0.5, 2s2h2d2c") == 3);
  }
  {
    const std::vector<float> w = parse_plo_range("AA:0.5, AAKK:0.25, AsAhAdAc:1");
    CHECK(w[static_cast<std::size_t>(plo_hand_index(hand_of("As Ah 7d 2c")))] == 0.5f);
    CHECK(w[static_cast<std::size_t>(plo_hand_index(hand_of("As Ah Kd Kc")))] == 0.25f);
    CHECK(w[0] == 1.0f);
    CHECK(count_live(w) == 6961);
    // "99" is a pair of nines, never a weight.
    CHECK(count_range("AA:99") == 36);
    CHECK(count_range("AA:0") == 0);
    CHECK(count_range("!AA") == 270725 - 6961);
    CHECK(count_range("*!AA!KK") == 270725 - 2 * 6961 + 36);
  }

  // What the parser does not read yet it refuses, rather than selecting
  // something else.
  CHECK_THROWS_AS(parse_plo_range("[KK-TT]"), std::runtime_error);
  CHECK_THROWS_AS(parse_plo_range("RONP:xxyy:A:([TJQ+],TJA)"), std::runtime_error);
  CHECK_THROWS_AS(parse_plo_range("RONP:($0g,$1g)"), std::runtime_error);
  CHECK_THROWS_AS(parse_plo_range("AKQJT"), std::runtime_error);
  CHECK_THROWS_AS(parse_plo_range("AhAh"), std::runtime_error);
  CHECK_THROWS_AS(parse_plo_range("akqj"), std::runtime_error);
  CHECK_THROWS_AS(parse_plo_range("AA:1.5"), std::runtime_error);
  CHECK_THROWS_AS(parse_plo_range("AA:"), std::runtime_error);
}

TEST_CASE("PLO universe compacts ranges in canonical order") {
  const std::vector<Card> board = parse_cards("Qs Jh 2h 8d 6c");
  const std::uint64_t board_mask = cards_mask(board);

  std::vector<float> full = parse_plo_range("*");
  mask_plo_range_vs_board(full, board_mask);
  CHECK(count_live(full) == 178365);  // C(47,4)

  std::vector<float> oop = parse_plo_range("AA, KK:0.5");
  std::vector<float> ip = parse_plo_range("RROO");
  mask_plo_range_vs_board(oop, board_mask);
  mask_plo_range_vs_board(ip, board_mask);
  const PloUniverse universe = PloUniverse::from_ranges({oop, ip});

  REQUIRE(universe.size() > 0);
  REQUIRE(universe.ids.size() == universe.hands.size());
  REQUIRE(universe.ids.size() == universe.masks.size());
  bool ascending = true;
  bool consistent = true;
  for (std::size_t h = 0; h < universe.ids.size(); ++h) {
    if (h > 0 && universe.ids[h - 1] >= universe.ids[h]) ascending = false;
    if (plo_hand_index(universe.hands[h]) != static_cast<int>(universe.ids[h])) consistent = false;
    if (universe.masks[h] != plo_hand_mask(universe.hands[h])) consistent = false;
    if (universe.masks[h] & board_mask) consistent = false;
    if (universe.compact_of_canonical[universe.ids[h]] != static_cast<std::int32_t>(h)) consistent = false;
    if (!(oop[universe.ids[h]] > 0.0f || ip[universe.ids[h]] > 0.0f)) consistent = false;
  }
  CHECK(ascending);
  CHECK(consistent);

  // Every live hand is in, and the compact vectors carry the weights.
  int live = 0;
  for (std::size_t i = 0; i < oop.size(); ++i) {
    if (oop[i] > 0.0f || ip[i] > 0.0f) ++live;
  }
  CHECK(universe.size() == live);
  const std::vector<float> oop_compact = universe.compact(oop);
  const int kings = universe.compact_index(parse_cards("Ks")[0], parse_cards("Kd")[0], parse_cards("7c")[0],
                                           parse_cards("3c")[0]);
  REQUIRE(kings >= 0);
  CHECK(oop_compact[static_cast<std::size_t>(kings)] == 0.5f);
  // A hand neither range holds, and one the board blocks.
  CHECK(universe.compact_index(parse_cards("9s")[0], parse_cards("7d")[0], parse_cards("5c")[0],
                               parse_cards("3c")[0]) == -1);
  CHECK(universe.compact_index(parse_cards("As")[0], parse_cards("Ad")[0], parse_cards("Qs")[0],
                               parse_cards("3c")[0]) == -1);
}
