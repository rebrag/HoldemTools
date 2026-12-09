#include <doctest/doctest.h>

#include <string>

#include "cards/cards.hpp"
#include "eval/plo_categories.hpp"

// What a four-card hand is called on a board (eval/plo_categories.hpp). Each
// case is a hand a player would name without thinking, so a wrong name here
// is a wrong row in the range report.

using namespace engine;

namespace {

PloHandClass classify(const char* board, const char* hand) {
  const PloBoardClassifier classifier(parse_cards(board));
  return classifier.classify(cards_mask(parse_cards(hand)));
}

struct Made {
  PloMade made;
  PloMadeKind kind;
};

Made made(const char* board, const char* hand) {
  const PloHandClass c = classify(board, hand);
  return {c.made, c.kind};
}

bool operator==(const Made& a, const Made& b) { return a.made == b.made && a.kind == b.kind; }

}  // namespace

TEST_CASE("plo categories: made hands on an unpaired board") {
  const char* board = "Kh 9d 4c";
  CHECK(made(board, "Ks Kd 7h 2s") == Made{PloMade::Set, PloMadeKind::TopSet});
  CHECK(made(board, "9s 9h 7h 2s") == Made{PloMade::Set, PloMadeKind::MiddleSet});
  CHECK(made(board, "4s 4h 7h 2s") == Made{PloMade::Set, PloMadeKind::BottomSet});
  CHECK(made(board, "Ks 9h 7h 2s") == Made{PloMade::TwoPair, PloMadeKind::TopTwoPair});
  CHECK(made(board, "Ks 4h 7h 2s") == Made{PloMade::TwoPair, PloMadeKind::TwoPairWithTopPair});
  CHECK(made(board, "9s 4h 7h 2s") == Made{PloMade::TwoPair, PloMadeKind::OtherTwoPair});
  CHECK(made(board, "As Ad 7h 2s") == Made{PloMade::Pair, PloMadeKind::OverPair});
  CHECK(made(board, "Ks Qd 7h 2s") == Made{PloMade::Pair, PloMadeKind::TopPair});
  CHECK(made(board, "9s Qd 7h 2s") == Made{PloMade::Pair, PloMadeKind::MiddlePair});
  CHECK(made(board, "Qs Qd 7h 2s") == Made{PloMade::Pair, PloMadeKind::MiddlePair});
  CHECK(made(board, "4s Qd 7h 2s") == Made{PloMade::Pair, PloMadeKind::BottomPair});
  CHECK(made(board, "3s 3d 7h 2s") == Made{PloMade::Pair, PloMadeKind::UnderPair});
  CHECK(made(board, "As Qd 7h 2s") == Made{PloMade::HighCard, PloMadeKind::None});
  // Two pocket pairs play one of them: only two cards of the hand count.
  CHECK(made(board, "As Ad Qh Qs") == Made{PloMade::Pair, PloMadeKind::OverPair});
  // A pocket pair and a card pairing the board cannot both play either.
  CHECK(made(board, "As Ad Kd 2s") == Made{PloMade::Pair, PloMadeKind::OverPair});
  CHECK(made(board, "3s 3d Kd 2s") == Made{PloMade::Pair, PloMadeKind::TopPair});
}

TEST_CASE("plo categories: straights and flushes take exactly two cards of the hand") {
  // One card of the hand to four of the board is not a straight in Omaha.
  CHECK(made("9h 8d 7c 6s 2d", "Ts Ad Kh Kc") == Made{PloMade::Pair, PloMadeKind::OverPair});
  CHECK(made("9h 8d 7c 6s 2d", "Ts Jd Kh Kc") == Made{PloMade::Straight, PloMadeKind::NutStraight});
  // The ten-high straight is the second best there is (jack-ten is the
  // nuts), and the eight-high one is neither.
  CHECK(made("9h 8d 7c 6s 2d", "Ts 6d Kh Kc") == Made{PloMade::Straight, PloMadeKind::SecondNutStraight});
  CHECK(made("9h 8d 7c 6s 2d", "5s 4d Kh Kc") == Made{PloMade::Straight, PloMadeKind::OtherStraight});
  CHECK(made("9h 8d 7c 6s 2d", "Ts 5d Kh Kc") == Made{PloMade::Pair, PloMadeKind::OverPair});
  CHECK(made("9h 8d 7c 2s 2d", "6s 5d Kh Kc") == Made{PloMade::Straight, PloMadeKind::OtherStraight});
  // The wheel, and the nut straight being the only straight there is.
  CHECK(made("Ah Kd 7c 4s 2d", "5s 5d 3h 3c") == Made{PloMade::Straight, PloMadeKind::NutStraight});
  // Four of a suit in the hand is still two cards of it.
  CHECK(made("Kh 9h 4h", "Ah 2h 7s 6d") == Made{PloMade::Flush, PloMadeKind::NutFlush});
  // With the king on the board the queen is the second best heart to hold.
  CHECK(made("Kh 9h 4h", "Qh 2h 7s 6d") == Made{PloMade::Flush, PloMadeKind::SecondNutFlush});
  CHECK(made("Kh 9h 4h", "Jh 2h 7s 6d") == Made{PloMade::Flush, PloMadeKind::OtherFlush});
  CHECK(made("Ah 9h 4h", "Kh 2h 7s 6d") == Made{PloMade::Flush, PloMadeKind::NutFlush});
  // One heart in the hand is no flush, whatever the board holds.
  CHECK(made("Kh 9h 4h 3h 2c", "Ah As 7s 6d") == Made{PloMade::Pair, PloMadeKind::OverPair});
  CHECK(made("9h 8h 7h 2c 2d", "Th Jh As Ad").made == PloMade::StraightFlush);
}

TEST_CASE("plo categories: a pair the board holds is nobody's") {
  const char* board = "Qh 7d 7c";
  CHECK(made(board, "Ks Kd 4h 2s") == Made{PloMade::Pair, PloMadeKind::OverPair});
  CHECK(made(board, "As Qd 4h 2s") == Made{PloMade::Pair, PloMadeKind::TopPair});
  CHECK(made(board, "9s 9d 4h 2s") == Made{PloMade::Pair, PloMadeKind::MiddlePair});
  CHECK(made(board, "As Kd 4h 2s") == Made{PloMade::HighCard, PloMadeKind::None});
  CHECK(made(board, "7s Kd 4h 2s") == Made{PloMade::Trips, PloMadeKind::None});
  CHECK(made(board, "7s 7h 4h 2s").made == PloMade::Quads);
  CHECK(made(board, "Qs Qd 4h 2s").made == PloMade::FullHouse);
  CHECK(made(board, "Qs 7s 4h 2s").made == PloMade::FullHouse);
  // A second pair below the board's is counterfeited: Q-2 on Q-7-7-2 plays
  // queens and sevens, the same hand A-Q plays.
  CHECK(made("Qh 7d 7c 2s", "Qs 2d 9h 8s") == Made{PloMade::Pair, PloMadeKind::TopPair});
  // ... and above it, both pairs are the hand's.
  CHECK(made("Kh Qd 7c 7s", "Ks Qs 9h 8s") == Made{PloMade::TwoPair, PloMadeKind::TopTwoPair});
  // Three on the board with nothing added is high card; a pocket pair fills.
  CHECK(made("7h 7d 7c Ks 2d", "As Qd 9h 8s") == Made{PloMade::HighCard, PloMadeKind::None});
  CHECK(made("7h 7d 7c Ks 2d", "As Ad 9h 8s").made == PloMade::FullHouse);
  CHECK(made("7h 7d 7c Ks 2d", "7s Ad 9h 8s").made == PloMade::Quads);
}

TEST_CASE("plo categories: draws are counted in the cards that complete them") {
  // J-T-9 around 8-7: the six, nine, ten and jack all make a straight.
  PloHandClass c = classify("8h 7d 2c", "Js Td 9h 3s");
  CHECK(c.straight_draw == PloStraightDraw::Wrap);
  CHECK(c.straight_outs == 13);
  c = classify("8h 7d 2c", "Ts 9d Ah Ks");
  CHECK(c.straight_draw == PloStraightDraw::OpenEnded);
  CHECK(c.straight_outs == 8);
  c = classify("8h 7d 2c", "Js Td Ah Ks");
  CHECK(c.straight_draw == PloStraightDraw::Gutshot);
  CHECK(c.straight_outs == 4);
  c = classify("8h 7d 2c", "As Kd Qh 3s");
  CHECK(c.straight_draw == PloStraightDraw::None);
  // A made straight is not drawing to one.
  c = classify("8h 7d 6c", "Ts 9d Ah Ks");
  CHECK(c.made == PloMade::Straight);
  CHECK(c.straight_draw == PloStraightDraw::None);

  CHECK(classify("Kh 9h 4c", "Ah 2h 7s 6d").flush_draw == PloFlushDraw::NutFlushDraw);
  CHECK(classify("Kh 9h 4c", "Qh 2h 7s 6d").flush_draw == PloFlushDraw::SecondNutFlushDraw);
  CHECK(classify("Kh 9h 4c", "Jh 2h 7s 6d").flush_draw == PloFlushDraw::FlushDraw);
  CHECK(classify("Ah 9h 4c", "Kh 2h 7s 6d").flush_draw == PloFlushDraw::NutFlushDraw);
  // One heart is no draw; three on the board is a flush or nothing.
  CHECK(classify("Kh 9h 4c", "Ah 2s 7s 6d").flush_draw == PloFlushDraw::None);
  CHECK(classify("Kh 9h 4h", "Ah 2s 7s 6d").flush_draw == PloFlushDraw::None);
  // A set keeps its draws; the river has none.
  c = classify("Kh 9h 4c", "Ks Kd Ah 2h");
  CHECK(c.made == PloMade::Set);
  CHECK(c.flush_draw == PloFlushDraw::NutFlushDraw);
  c = classify("Kh 9h 4c 3s 2d", "Ks Kd Ah 2h");
  CHECK(c.flush_draw == PloFlushDraw::None);
  CHECK(c.straight_draw == PloStraightDraw::None);
}

TEST_CASE("plo categories: the finer words of the hand search") {
  // A royal flush is the straight flush to the ace.
  CHECK(classify("Kh Qh Jh 4c 2d", "Ah Th 7s 6d").made == PloMade::StraightFlush);
  CHECK(classify("Kh Qh Jh 4c 2d", "Ah Th 7s 6d").royal);
  CHECK(classify("Kh Qh Jh 4c 2d", "Th 9h 7s 6d").made == PloMade::StraightFlush);
  CHECK_FALSE(classify("Kh Qh Jh 4c 2d", "Th 9h 7s 6d").royal);

  // A straight draw is to the nuts when every card that completes it makes
  // the best straight there is on the board it lands on. Ten-nine on 8-7-2:
  // a jack and a six both do. Seven-six on 9-8-2: the five does, the ten
  // leaves queen-jack ahead.
  PloHandClass c = classify("8h 7d 2c", "Ts 9d Ah Ks");
  CHECK(c.straight_draw == PloStraightDraw::OpenEnded);
  CHECK(c.nut_straight_draw);
  c = classify("9h 8d 2c", "7s 6d Ah Ks");
  CHECK(c.straight_draw == PloStraightDraw::OpenEnded);
  CHECK_FALSE(c.nut_straight_draw);
  CHECK_FALSE(classify("8h 7d 2c", "As Kd Qh 3s").nut_straight_draw);

  // Two flush draws at once, which only a turn can hold.
  c = classify("Kh 9h 4c 2c", "Ah 3h Ac 5c");
  CHECK(c.flush_draw == PloFlushDraw::NutFlushDraw);
  CHECK(c.double_flush_draw);
  CHECK_FALSE(classify("Kh 9h 4c 2c", "Ah 3h As 5c").double_flush_draw);

  // A flush draw one card of which would make a straight flush.
  CHECK(classify("9h 8h 2c", "7h 6h As Kd").straight_flush_draw);
  CHECK_FALSE(classify("9h 8h 2c", "Ah 3h As Kd").straight_flush_draw);

  // A backdoor flush draw: two of a suit the flop has one of. Two of a suit
  // the flop has none of needs three more cards and is nothing.
  c = classify("Kh 9d 4c", "Ah 2h 7s 6s");
  CHECK(c.backdoor_flush_draws == 1);
  CHECK(c.backdoor_nut_flush_draw);
  c = classify("Kh 9s 4c", "Qh 2h 7s 6s");
  CHECK(c.backdoor_flush_draws == 2);
  CHECK_FALSE(c.backdoor_nut_flush_draw);
  CHECK(classify("Kh 9d 4c 2s", "Ah 2h 7s 6s").backdoor_flush_draws == 0);

  // One card of the flush draw's suit blocks it without holding it.
  c = classify("Kh 9h 4c", "Ah 7s 6d 2c");
  CHECK(c.flush_draw == PloFlushDraw::None);
  CHECK(c.flush_draw_blocker);
  CHECK_FALSE(classify("Kh 9h 4c", "Ah 7h 6d 2c").flush_draw_blocker);
  CHECK_FALSE(classify("Kh 9h 4c 3s 2d", "Ah 7s 6d Qc").flush_draw_blocker);
}
