#include "io/spot.hpp"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cmath>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <limits>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

#include "cards/cards.hpp"
#include "eval/plo_categories.hpp"
#include "io/artifact_reader.hpp"
#include "io/hand_labels.hpp"
#include "util/parallel.hpp"

namespace engine {

namespace {

using nlohmann::json;

constexpr std::uint32_t kNone = 0xFFFFFFFFu;
constexpr std::uint8_t kDecision = 0, kChance = 1, kTerminal = 2;
constexpr std::uint8_t kFold = 1, kCheckCall = 2, kBet = 3;
constexpr std::uint8_t kShowdown = 2;
// A node record carries nine seats' commitments, which is the engine's own
// ceiling (kMaxSeats).
constexpr std::size_t kMaxSpotSeats = 9;

// Every set of one to four cards, numbered densely: each size has its own
// block, and inside it a set's place is the combinatorial number system's
// (sum of C(card_j, j + 1) over its cards in ascending order). What a range
// report keys the opponent mass by, a hash map before - which at 178,365 PLO
// hands a side, fifteen subsets each, was most of the report's second.
class CardSubsets {
 public:
  static constexpr std::size_t kSlots = 52 + 1326 + 22100 + 270725;

  CardSubsets() {
    for (int n = 0; n < kNumCards; ++n) {
      std::size_t c = 1;
      for (int r = 1; r <= 4; ++r) {
        c = r > n ? 0 : c * static_cast<std::size_t>(n - r + 1) / static_cast<std::size_t>(r);
        choose_[static_cast<std::size_t>(n)][static_cast<std::size_t>(r)] = c;
      }
    }
  }

  // `cards` ascending, `bits` choosing which of them are in the set.
  std::size_t index(const int* cards, int n, int bits, int& size) const {
    static constexpr std::size_t kBase[5] = {0, 0, 52, 52 + 1326, 52 + 1326 + 22100};
    std::size_t at = 0;
    size = 0;
    for (int b = 0; b < n; ++b) {
      if (bits & (1 << b)) {
        ++size;
        at += choose_[static_cast<std::size_t>(cards[b])][static_cast<std::size_t>(size)];
      }
    }
    return kBase[size] + at;
  }

 private:
  std::size_t choose_[kNumCards][5] = {};
};

const char* street_flag(std::uint8_t street) {
  switch (street) {
    case 1: return "--flop-actions";
    case 2: return "--turn-actions";
    case 3: return "--river-actions";
    default: return "--preflop-actions";
  }
}

const char* street_type(std::uint8_t street) {
  switch (street) {
    case 1: return "FLOP";
    case 2: return "TURN";
    case 3: return "RIVER";
    default: return "PREFLOP";
  }
}

// ---- conventions, one function each -----------------------------------
// Everything below this block is arithmetic on the artifact. These five are
// the choices about how a number is WRITTEN, kept apart so that learning one
// of them wrong is a one-function change.

// A chip amount inside `game`: a decimal string with three places ("4.000").
std::string money_fixed(double units) {
  char buf[64];
  std::snprintf(buf, sizeof buf, "%.3f", units);
  return buf;
}

// A size inside an action (its code and its `betsize`): the shortest decimal
// ("3", "0.5", "1.125"). Six places is finer than any chip at any chip scale
// a config can describe usefully, so two sizes never share a code.
std::string money_short(double units) {
  char buf[64];
  std::snprintf(buf, sizeof buf, "%.6f", units);
  std::string text = buf;
  while (text.back() == '0') text.pop_back();
  if (text.back() == '.') text.pop_back();
  return text;
}

// The code of a bet or raise: `R` and the street total it raises TO.
std::string raise_code(double street_total_units) { return "R" + money_short(street_total_units); }

// A row EV (a sampled flop's, engine/README.md) is shown only where at least
// this many sampled deals are behind it: fewer, and the mean of a handful of
// all-in pots would be printed to two decimals as if it were known.
constexpr double kMinRowEvDeals = 100.0;
// A SEAT's EV there is a mean over every row a deal reached, shown or not:
// rows too thin to print one by one still average to the node's value, and
// leaving them out would average the well-visited hands alone, which are not
// the range (measured: a river bet's caller at 0.83bb where the node is worth
// several). It needs this many deals at the node as a whole.
constexpr double kMinSeatEvDeals = 1000.0;

// The all-in size's other name, accepted on input only.
constexpr const char* kAllInCode = "RAI";

// A hand category's own listing (`hands_by_action`, OURS): this many hands an
// action, among the hands of at least this weight - the floor the page asks
// the strategy response for, so a category's list is that list narrowed.
constexpr std::size_t kCategoryHands = 50;
constexpr double kCategoryWeightFrom = 0.01;

// The hand categories of a range report, as a tree: `name` is the path they
// write (`set/top_set`), `syntax` the row's `filter_syntax`, `parent` an
// index into the same table. The made hands partition the range; the draws
// (OURS, `draw_categories`) overlap, a hand with both draws being in three.
// Codes marked * are in their captures; the rest follow their pattern.
struct CategoryDef {
  const char* name;
  const char* syntax;
  int parent;
};

//
// A row's `syntax` is an expression of the hand search (their Operators &
// Macros), and it selects exactly the row's hands when the page evaluates it
// over the range document below - which is what makes a row a filter.
constexpr CategoryDef kMadeCategories[] = {
    {"straight_flush", "SF", -1},
    {"quads", "QS", -1},
    {"full_house", "FH", -1},
    {"flush", "FL", -1},
    {"flush/nut_flush", "FLN", 3},
    {"flush/second_nut_flush", "FLN2", 3},
    {"flush/other_flush", "=FL", 3},
    {"straight", "STR", -1},                        // *
    {"straight/nut_straight", "STRN", 7},           // *
    {"straight/second_nut_straight", "STR2", 7},    // *
    {"straight/other_straight", "=STR", 7},         // *
    {"set", "SET", -1},                             // *
    {"set/top_set", "SETT", 11},                    // *
    {"set/middle_set", "SETM", 11},                 // *
    {"set/bottom_set", "SETB", 11},                 // *
    {"trips", "TRIPS", -1},
    {"two_pair", "2P", -1},                         // *
    {"two_pair/top_two_pair", "2PTT", 16},          // *
    {"two_pair/two_pair_with_top_pair", "2PTB", 16},  // *
    {"two_pair/other_two_pair", "=2P", 16},         // *
    {"pair", "PAIR", -1},                           // *
    {"pair/over_pair", "OP", 20},                   // *
    {"pair/top_pair", "TP", 20},                    // *
    {"pair/middle_pair", "MP", 20},                 // *
    {"pair/bottom_pair", "BP", 20},                 // *
    {"pair/under_pair", "UP", 20},                  // *
    {"high_card", "AIR", -1},                       // *
};

// These rows overlap, so each is written as what a hand HOLDS (the bare
// macro), not as its best draw (`=`), which would leave a flush draw out of
// the straight draws it also is.
constexpr CategoryDef kDrawCategories[] = {
    {"flush_draw", "FD", -1},
    {"flush_draw/nut_flush_draw", "NFD1", 0},
    {"flush_draw/other_flush_draw", "FD!NFD1", 0},
    {"straight_draw", "SD", -1},
    {"straight_draw/wrap", "WRAP", 3},
    {"straight_draw/open_ended_straight_draw", "OESD", 3},
    {"straight_draw/gutshot_straight_draw", "GS", 3},
    {"combo_draw", "FD:SD", -1},
    {"no_draw", "!(FD,SD)", -1},
};

// A hand's place in kMadeCategories: the deepest row it belongs to.
int made_category(const PloHandClass& c) {
  switch (c.made) {
    case PloMade::StraightFlush: return 0;
    case PloMade::Quads: return 1;
    case PloMade::FullHouse: return 2;
    case PloMade::Flush:
      return c.kind == PloMadeKind::NutFlush ? 4 : c.kind == PloMadeKind::SecondNutFlush ? 5 : 6;
    case PloMade::Straight:
      return c.kind == PloMadeKind::NutStraight ? 8
             : c.kind == PloMadeKind::SecondNutStraight ? 9 : 10;
    case PloMade::Set:
      return c.kind == PloMadeKind::TopSet ? 12 : c.kind == PloMadeKind::MiddleSet ? 13 : 14;
    case PloMade::Trips: return 15;
    case PloMade::TwoPair:
      return c.kind == PloMadeKind::TopTwoPair ? 17
             : c.kind == PloMadeKind::TwoPairWithTopPair ? 18 : 19;
    case PloMade::Pair:
      switch (c.kind) {
        case PloMadeKind::OverPair: return 21;
        case PloMadeKind::TopPair: return 22;
        case PloMadeKind::MiddlePair: return 23;
        case PloMadeKind::BottomPair: return 24;
        default: return 25;
      }
    case PloMade::HighCard: break;
  }
  return 26;
}

// ---- the hand search's words (OURS: the range document) -----------------
//
// The page searches a range the way their Search box does (`AKT`, `AA:$ds`,
// `>SET`, `SETT:=NOESD`): an expression over a hand's cards and over what the
// hand is on the board. The cards the page reads itself; what a hand IS has
// one definition, the classifier, so the range document carries it per hand
// as one packed number and names every word that reads it:
//
//   class = made | draw << 5 | flags << 9
//
// `made` is the hand's made-hand leaf, best first (kMadeLeaves). `draw` is
// its BEST draw (kDrawLeaves, best first; kNoDraw for none), which is what
// `=`, `>` and `<` compare. `flags` has a bit per draw word for what the
// hand HOLDS, whatever else it holds, which is what the bare word asks: a
// nut flush draw with a gutshot is `FD`, `NFD1`, `SD` and `GS`, and its best
// draw is `NFD1`.
enum MadeLeaf : int {
  kRoyalFlush, kStraightFlush, kQuads, kFullHouse, kNutFlush, kSecondNutFlush, kOtherFlush,
  kNutStraight, kSecondNutStraight, kOtherStraight, kTopSet, kMiddleSet, kBottomSet, kTrips,
  kTopTwoPair, kTwoPairWithTop, kOtherTwoPair, kOverPair, kTopPair, kMiddlePair, kBottomPair,
  kUnderPair, kAir, kMadeLeaves
};
enum DrawLeaf : int {
  kDrawSfd, kDrawNfd1, kDrawNfd2, kDrawFdnn, kDrawNwrap, kDrawWrap, kDrawNoesd, kDrawOesd,
  kDrawNgs, kDrawGs, kDrawBdnfd, kDrawBdfd2, kDrawBdfd1, kDrawFdb, kDrawLeaves, kNoDraw = 15
};
enum DrawFlag : int {
  kFlagSfd, kFlagFd, kFlagNfd1, kFlagNfd2, kFlagFdnn, kFlagDfd, kFlagSd, kFlagWrap, kFlagNwrap,
  kFlagOesd, kFlagNoesd, kFlagGs, kFlagNgs, kFlagBdfd, kFlagBdnfd, kFlagBdfd2, kFlagBdfd1, kFlagFdb
};
constexpr int kDrawShift = 5;
constexpr int kFlagShift = 9;

// One word: the leaves it covers (`first`..`last`, a run of the order), and
// of those the ones `=` means - their `=STR` is the straights that are
// neither of the named kinds, and `=SET` is nothing, every set being top,
// middle or bottom. A draw word also has its flag; one with no leaves (DFD)
// can only be asked bare.
struct MacroDef {
  const char* name;
  bool draw;
  int first, last;        // leaves covered, inclusive; -1 for none
  int own_first, own_last;  // the leaves `=` selects; -1 for none
  int flag;               // draw words: the bit of `flags`
};

constexpr MacroDef kMacros[] = {
    {"RF", false, kRoyalFlush, kRoyalFlush, kRoyalFlush, kRoyalFlush, -1},
    {"SF", false, kRoyalFlush, kStraightFlush, kStraightFlush, kStraightFlush, -1},
    {"QS", false, kQuads, kQuads, kQuads, kQuads, -1},
    {"FH", false, kFullHouse, kFullHouse, kFullHouse, kFullHouse, -1},
    {"FL", false, kNutFlush, kOtherFlush, kOtherFlush, kOtherFlush, -1},
    {"FLN", false, kNutFlush, kNutFlush, kNutFlush, kNutFlush, -1},
    {"FLN2", false, kSecondNutFlush, kSecondNutFlush, kSecondNutFlush, kSecondNutFlush, -1},
    {"FLNN", false, kOtherFlush, kOtherFlush, kOtherFlush, kOtherFlush, -1},
    {"STR", false, kNutStraight, kOtherStraight, kOtherStraight, kOtherStraight, -1},
    {"STRN", false, kNutStraight, kNutStraight, kNutStraight, kNutStraight, -1},
    {"STR2", false, kSecondNutStraight, kSecondNutStraight, kSecondNutStraight, kSecondNutStraight, -1},
    {"STRNN", false, kOtherStraight, kOtherStraight, kOtherStraight, kOtherStraight, -1},
    {"SET", false, kTopSet, kBottomSet, -1, -1, -1},
    {"SETT", false, kTopSet, kTopSet, kTopSet, kTopSet, -1},
    {"SETM", false, kMiddleSet, kMiddleSet, kMiddleSet, kMiddleSet, -1},
    {"SETB", false, kBottomSet, kBottomSet, kBottomSet, kBottomSet, -1},
    {"TRIPS", false, kTrips, kTrips, kTrips, kTrips, -1},
    {"2P", false, kTopTwoPair, kOtherTwoPair, kOtherTwoPair, kOtherTwoPair, -1},
    {"2PTT", false, kTopTwoPair, kTopTwoPair, kTopTwoPair, kTopTwoPair, -1},
    {"2PTB", false, kTwoPairWithTop, kTwoPairWithTop, kTwoPairWithTop, kTwoPairWithTop, -1},
    {"2PB", false, kOtherTwoPair, kOtherTwoPair, kOtherTwoPair, kOtherTwoPair, -1},
    {"PAIR", false, kOverPair, kUnderPair, -1, -1, -1},
    {"OP", false, kOverPair, kOverPair, kOverPair, kOverPair, -1},
    {"TP", false, kTopPair, kTopPair, kTopPair, kTopPair, -1},
    {"MP", false, kMiddlePair, kMiddlePair, kMiddlePair, kMiddlePair, -1},
    {"BP", false, kBottomPair, kBottomPair, kBottomPair, kBottomPair, -1},
    {"UP", false, kUnderPair, kUnderPair, kUnderPair, kUnderPair, -1},
    {"AIR", false, kAir, kAir, kAir, kAir, -1},
    {"SFD", true, kDrawSfd, kDrawSfd, kDrawSfd, kDrawSfd, kFlagSfd},
    {"FD", true, kDrawNfd1, kDrawFdnn, -1, -1, kFlagFd},
    {"NFD1", true, kDrawNfd1, kDrawNfd1, kDrawNfd1, kDrawNfd1, kFlagNfd1},
    {"NFD2", true, kDrawNfd2, kDrawNfd2, kDrawNfd2, kDrawNfd2, kFlagNfd2},
    {"FDNN", true, kDrawFdnn, kDrawFdnn, kDrawFdnn, kDrawFdnn, kFlagFdnn},
    {"DFD", true, -1, -1, -1, -1, kFlagDfd},
    {"SD", true, kDrawNwrap, kDrawGs, -1, -1, kFlagSd},
    {"WRAP", true, kDrawNwrap, kDrawWrap, kDrawWrap, kDrawWrap, kFlagWrap},
    {"NWRAP", true, kDrawNwrap, kDrawNwrap, kDrawNwrap, kDrawNwrap, kFlagNwrap},
    {"OESD", true, kDrawNoesd, kDrawOesd, kDrawOesd, kDrawOesd, kFlagOesd},
    {"NOESD", true, kDrawNoesd, kDrawNoesd, kDrawNoesd, kDrawNoesd, kFlagNoesd},
    {"GS", true, kDrawNgs, kDrawGs, kDrawGs, kDrawGs, kFlagGs},
    {"NGS", true, kDrawNgs, kDrawNgs, kDrawNgs, kDrawNgs, kFlagNgs},
    {"BDFD", true, kDrawBdnfd, kDrawBdfd1, -1, -1, kFlagBdfd},
    {"BDNFD", true, kDrawBdnfd, kDrawBdnfd, kDrawBdnfd, kDrawBdnfd, kFlagBdnfd},
    {"BDFD2", true, kDrawBdfd2, kDrawBdfd2, kDrawBdfd2, kDrawBdfd2, kFlagBdfd2},
    {"BDFD1", true, kDrawBdfd1, kDrawBdfd1, kDrawBdfd1, kDrawBdfd1, kFlagBdfd1},
    {"FDB", true, kDrawFdb, kDrawFdb, kDrawFdb, kDrawFdb, kFlagFdb},
};

int made_leaf(const PloHandClass& c) {
  switch (c.made) {
    case PloMade::StraightFlush: return c.royal ? kRoyalFlush : kStraightFlush;
    case PloMade::Quads: return kQuads;
    case PloMade::FullHouse: return kFullHouse;
    case PloMade::Flush:
      return c.kind == PloMadeKind::NutFlush ? kNutFlush
             : c.kind == PloMadeKind::SecondNutFlush ? kSecondNutFlush : kOtherFlush;
    case PloMade::Straight:
      return c.kind == PloMadeKind::NutStraight ? kNutStraight
             : c.kind == PloMadeKind::SecondNutStraight ? kSecondNutStraight : kOtherStraight;
    case PloMade::Set:
      return c.kind == PloMadeKind::TopSet ? kTopSet
             : c.kind == PloMadeKind::MiddleSet ? kMiddleSet : kBottomSet;
    case PloMade::Trips: return kTrips;
    case PloMade::TwoPair:
      return c.kind == PloMadeKind::TopTwoPair ? kTopTwoPair
             : c.kind == PloMadeKind::TwoPairWithTopPair ? kTwoPairWithTop : kOtherTwoPair;
    case PloMade::Pair:
      switch (c.kind) {
        case PloMadeKind::OverPair: return kOverPair;
        case PloMadeKind::TopPair: return kTopPair;
        case PloMadeKind::MiddlePair: return kMiddlePair;
        case PloMadeKind::BottomPair: return kBottomPair;
        default: return kUnderPair;
      }
    case PloMade::HighCard: break;
  }
  return kAir;
}

// A hand's packed class (the layout above).
std::uint32_t packed_class(const PloHandClass& c) {
  std::uint32_t flags = 0;
  int best = kNoDraw;
  const auto hold = [&](int flag, int leaf) {
    flags |= 1u << flag;
    if (leaf >= 0 && leaf < best) best = leaf;
  };
  if (c.straight_flush_draw) hold(kFlagSfd, kDrawSfd);
  if (c.flush_draw != PloFlushDraw::None) {
    flags |= 1u << kFlagFd;
    if (c.flush_draw == PloFlushDraw::NutFlushDraw) hold(kFlagNfd1, kDrawNfd1);
    else if (c.flush_draw == PloFlushDraw::SecondNutFlushDraw) hold(kFlagNfd2, kDrawNfd2);
    else hold(kFlagFdnn, kDrawFdnn);
  }
  if (c.double_flush_draw) flags |= 1u << kFlagDfd;
  if (c.straight_draw != PloStraightDraw::None) {
    flags |= 1u << kFlagSd;
    const bool nut = c.nut_straight_draw;
    if (c.straight_draw == PloStraightDraw::Wrap) {
      hold(kFlagWrap, nut ? kDrawNwrap : kDrawWrap);
      if (nut) flags |= 1u << kFlagNwrap;
    } else if (c.straight_draw == PloStraightDraw::OpenEnded) {
      hold(kFlagOesd, nut ? kDrawNoesd : kDrawOesd);
      if (nut) flags |= 1u << kFlagNoesd;
    } else {
      hold(kFlagGs, nut ? kDrawNgs : kDrawGs);
      if (nut) flags |= 1u << kFlagNgs;
    }
  }
  if (c.backdoor_flush_draws > 0) {
    flags |= 1u << kFlagBdfd;
    if (c.backdoor_nut_flush_draw) hold(kFlagBdnfd, kDrawBdnfd);
    hold(c.backdoor_flush_draws >= 2 ? kFlagBdfd2 : kFlagBdfd1,
         c.backdoor_flush_draws >= 2 ? kDrawBdfd2 : kDrawBdfd1);
  }
  if (c.flush_draw_blocker) hold(kFlagFdb, kDrawFdb);
  return static_cast<std::uint32_t>(made_leaf(c)) | static_cast<std::uint32_t>(best) << kDrawShift |
         flags << kFlagShift;
}

// An EV as it is shown: the artifact's conditional EV counts every chip the
// seat has put in since the root as lost (Pio's calc_ev convention, which
// the format keeps for the viewer's sake), so a fold there reads minus the
// commitment. Adding the commitment back treats chips already in as sunk,
// which is the convention in which a fold is worth exactly 0.
double shown_ev(double conditional_ev_chips, std::int64_t committed_chips, double scale) {
  return (conditional_ev_chips + static_cast<double>(committed_chips)) / scale;
}

// An EV to sort by: one that is not known (NaN) goes below every real one.
float known(float ev) { return std::isnan(ev) ? -std::numeric_limits<float>::infinity() : ev; }

// -----------------------------------------------------------------------

std::vector<std::string> split_line(const std::string& line) {
  std::vector<std::string> codes;
  if (line.empty()) return codes;
  std::size_t start = 0;
  for (std::size_t at; (at = line.find('-', start)) != std::string::npos; start = at + 1) {
    codes.push_back(line.substr(start, at - start));
  }
  codes.push_back(line.substr(start));
  return codes;
}

// One edge of the tree, described from the two node records it joins.
struct ActionInfo {
  std::uint32_t child = kNone;
  std::string code;
  const char* type = "";
  const char* display_name = "";
  std::int64_t street_total = 0;  // the actor's commitment on this street after the action
  std::optional<double> by_pot;   // bets and raises only
  bool allin = false;
  bool hand_end = false;
  bool showdown = false;
  bool next_street = false;
  std::optional<int> next_seat;
};

// A decision's per-hand data as the documents read it: the reader's node, with
// the row EVs too few deals stand behind blanked and all of them kept aside.
struct LoadedNode {
  ArtifactNodeData data;
  std::vector<float> row_ev_all;  // the actor's EVs before the thin rows are blanked
};

// One decision's data, read once for every document of it that a street's
// tasks write, whichever thread asks first; dropped when the last has.
struct SharedNode {
  std::once_flag once;
  LoadedNode loaded;
  std::atomic<int> left{0};
};

// A decision of a street, as `walk_street` finds it: its node and the
// street's own line that leads to it ("" for the street's first decision).
struct StreetDecision {
  std::uint32_t node = 0;
  std::string line;
};

class SpotView {
 public:
  SpotView(ArtifactStore& store, const std::string& path, const SpotOptions& options)
      : reader_(std::make_shared<ArtifactReader>(store, path)), options_(options) {
    validate();
    const json& meta = reader_->metadata();
    universe_ = hand_universe_kind(meta);
    scale_ = meta.value("chip_scale", 1.0);
    if (!(scale_ > 0.0)) scale_ = 1.0;
    num_seats_ = static_cast<int>(meta.at("seats").size());
    for (int s = 0; s < num_seats_; ++s) {
      const std::size_t at = static_cast<std::size_t>(s);
      seats_.push_back(meta.at("seats")[at].get<std::string>());
      stacks_.push_back(meta.at("stacks")[at].get<std::int64_t>());
    }
    root_board_ = parse_cards(meta.value("board", ""));
    board_ = root_board_;
    // EVs to show: a per-hand export's own, or a bucketed export's row EVs -
    // the actor's alone, one value per storage row, and none for a row too
    // few deals visited (node_data() blanks those).
    row_ev_ = reader_->row_ev();
    has_ev_ = (meta.value("per_hand_ev", true) && !reader_->bucketed()) || row_ev_;
    if (row_ev_) row_ev_deals_ = meta.at("row_ev").value("deals", 0.0);
    node_ = resolve();
  }

  // Another spot of the same file: the reader, its metadata and node table
  // are kept, and only the line is resolved again - from the artifact's own
  // board, so nothing a previous request dealt carries over.
  json answer(const SpotOptions& options) {
    options_ = options;
    board_ = root_board_;
    node_ = resolve();
    return run();
  }

  // The same answer for one decision of a street: `shared` is that decision's
  // data, read by whichever of its documents asks first. The view is a copy
  // made for the one request (a copy shares the reader and nothing else).
  json answer(const SpotOptions& options, SharedNode* shared) {
    shared_ = shared;
    return answer(options);
  }

  std::uint32_t node_id() const { return node_; }
  std::uint8_t street() const { return rec(node_).street; }
  // What every per-hand document of a bucketed artifact needs first, read
  // across the pool rather than by whichever task gets there first.
  void prepare(ThreadPool& pool) const { reader_->prepare(pool); }
  std::string board_text() const {
    std::string board;
    for (Card c : board_) board += card_to_string(c);
    return board;
  }

  // Every decision of the street this view's decision is on, from that
  // decision down, breadth first: a level's decisions in the order of their
  // parents, each parent's in the order of its actions. An action that ends
  // the hand or deals a card is not followed. It reads the node table alone.
  // Throws once the street holds more than `max_decisions` (0 = any number).
  std::vector<StreetDecision> walk_street(std::size_t max_decisions) const {
    std::vector<StreetDecision> found{{node_, ""}};
    for (std::size_t at = 0; at < found.size(); ++at) {
      const std::uint32_t id = found[at].node;
      const std::string line = found[at].line;
      for (const ActionInfo& a : actions_at(id)) {
        if (a.hand_end || a.next_street) continue;
        found.push_back({a.child, line.empty() ? a.code : line + "-" + a.code});
        if (max_decisions > 0 && found.size() > max_decisions) {
          throw std::runtime_error("the " + lower(street_type(street())) + " has more than " +
                                   std::to_string(max_decisions) +
                                   " decisions, which is more than --max-decisions allows");
        }
      }
    }
    return found;
  }

  json run() const {
    switch (options_.response) {
      case SpotResponse::Solution: return solution();
      case SpotResponse::Players: return players();
      case SpotResponse::Range: return range();
      case SpotResponse::NextActions: break;
    }
    return next_actions();
  }

 private:
  static std::string lower(std::string text) {
    for (char& c : text) c = static_cast<char>(c >= 'A' && c <= 'Z' ? c - 'A' + 'a' : c);
    return text;
  }

  void validate() const {
    const json& meta = reader_->metadata();
    const auto refuse = [](const std::string& why) {
      throw std::runtime_error("spot needs an artifact of two to nine seats with real cards: " + why);
    };
    const std::size_t seats = reader_->hand_dicts().size();
    if (seats < 2 || seats > kMaxSpotSeats) refuse(std::to_string(seats) + " seats");
    if (!has_cards(hand_universe_kind(meta))) {
      refuse("hand universe is '" + meta.value("hand_universe", "") + "'");
    }
    // A bucketed export (a sampled flop) is read per hand through its maps;
    // it has no per-hand EVs, and every EV field below is then null rather
    // than a zero that reads as a number.
    if (!meta.contains("seats") || meta.at("seats").size() != seats) refuse("no seat labels");
    if (!meta.contains("stacks") || meta.at("stacks").size() != seats) refuse("no per-seat stacks");
    if (reader_->node_count() == 0 || rec(0).kind != kDecision) refuse("no root decision");
  }

  // One record of the node table, read by the page that holds it: a line and
  // a street touch a few pages of a table that is 80 bytes a node.
  const ArtifactNodeRecord& rec(std::uint32_t id) const { return reader_->node(id); }

  double units(std::int64_t chips) const { return static_cast<double>(chips) / scale_; }

  // The node a street's betting starts at: the nearest ancestor reached by a
  // deal, or the root. Its commitments are what was already in when the
  // street began, which is what "this street" is measured from.
  std::uint32_t street_start(std::uint32_t id) const {
    std::uint32_t at = id;
    while (at != 0 && rec(at).street == rec(rec(at).parent_id).street) at = rec(at).parent_id;
    return at;
  }

  // What a seat has to have in to stay in the hand: the most any seat has
  // committed. (A folded seat's commitment never exceeds it.)
  std::int64_t level(const ArtifactNodeRecord& n) const {
    std::int64_t most = n.commit[0];
    for (int s = 1; s < num_seats_; ++s) most = std::max<std::int64_t>(most, n.commit[s]);
    return most;
  }

  ActionInfo describe(std::uint32_t parent, std::uint32_t child) const {
    const ArtifactNodeRecord& p = rec(parent);
    const ArtifactNodeRecord& c = rec(child);
    const std::size_t a = p.actor;
    const ArtifactNodeRecord& start = rec(street_start(parent));
    const std::int64_t to_call = level(p) - p.commit[a];
    const bool street_has_bet = level(p) > level(start);

    ActionInfo info;
    info.child = child;
    switch (c.action_kind) {
      case kFold:
        info.code = "F";
        info.type = info.display_name = "FOLD";
        break;
      case kCheckCall:
        if (to_call > 0) {
          info.code = "C";
          info.type = info.display_name = "CALL";
          info.street_total = c.commit[a] - start.commit[a];
          info.allin = c.commit[a] >= stacks_[a];
        } else {
          info.code = "X";
          info.type = info.display_name = "CHECK";
        }
        break;
      case kBet: {
        info.street_total = c.commit[a] - start.commit[a];
        info.code = raise_code(units(info.street_total));
        info.type = "RAISE";
        info.display_name = street_has_bet ? "RAISE" : "BET";
        // The raise on top of the call, over the pot once the call is in:
        // the fraction a "pot-sized" bet or raise is 1 of.
        info.by_pot = static_cast<double>(c.commit[a] - level(p)) /
                      static_cast<double>(p.pot + to_call);
        info.allin = c.commit[a] >= stacks_[a];
        break;
      }
      default:
        throw std::runtime_error("node " + std::to_string(child) + " is not reached by an action");
    }

    // What follows: skip any deal (every card leads to the same seat).
    std::uint32_t after = child;
    while (rec(after).kind == kChance && rec(after).num_children > 0) after = rec(after).first_child;
    const ArtifactNodeRecord& f = rec(after);
    if (f.kind == kTerminal) {
      info.hand_end = true;
      info.showdown = f.terminal_kind == kShowdown;
    } else {
      info.next_street = c.kind == kChance;
      info.next_seat = static_cast<int>(f.actor);
    }
    return info;
  }

  std::vector<ActionInfo> actions_at(std::uint32_t id) const {
    std::vector<ActionInfo> actions;
    const ArtifactNodeRecord& n = rec(id);
    if (n.kind != kDecision || n.first_child == kNone) return actions;
    for (std::uint16_t c = 0; c < n.num_children; ++c) {
      actions.push_back(describe(id, n.first_child + c));
    }
    return actions;
  }

  // The line so far, as it would be typed, for error messages.
  std::string where(std::uint32_t id) const {
    std::vector<std::string> codes;
    for (std::uint32_t at = id; at != 0; at = rec(at).parent_id) {
      const ArtifactNodeRecord& n = rec(at);
      if (n.action_kind == kFold || n.action_kind == kCheckCall || n.action_kind == kBet) {
        codes.push_back(describe(n.parent_id, at).code);
      } else {
        codes.push_back(card_to_string(static_cast<Card>(n.dealt_card)));
      }
    }
    if (codes.empty()) return "the root";
    std::string out;
    for (auto it = codes.rbegin(); it != codes.rend(); ++it) out += (out.empty() ? "" : "-") + *it;
    return "'" + out + "'";
  }

  std::uint32_t resolve() {
    const std::uint8_t root_street = rec(0).street;
    const std::string* lines[4] = {nullptr, &options_.flop_actions, &options_.turn_actions,
                                   &options_.river_actions};
    for (std::uint8_t street = 1; street < root_street && street <= 3; ++street) {
      if (!lines[street]->empty()) {
        throw std::runtime_error(std::string(street_flag(street)) + " addresses nothing: this "
                                 "artifact's tree starts on the " + street_type(root_street));
      }
    }

    // The cards --board adds to the artifact's own board, in deal order.
    const std::vector<Card> wanted = parse_cards(options_.board);
    if (!wanted.empty()) {
      if (wanted.size() < board_.size() ||
          cards_mask(std::vector<Card>(wanted.begin(),
                                       wanted.begin() + static_cast<std::ptrdiff_t>(board_.size()))) !=
              cards_mask(board_)) {
        throw std::runtime_error("--board must begin with the artifact's own board (" +
                                 reader_->metadata().value("board", "") + ")");
      }
    }
    std::size_t next_card = board_.size();

    std::uint32_t node = 0;
    for (std::uint8_t street = std::max<std::uint8_t>(root_street, 1); street <= 3; ++street) {
      for (const std::string& code : split_line(*lines[street])) {
        const ArtifactNodeRecord& n = rec(node);
        if (n.kind != kDecision || n.street != street) {
          throw std::runtime_error(std::string(street_flag(street)) + ": no action '" + code +
                                   "' after " + where(node) + ", the " + street_type(street) +
                                   " betting is not open there");
        }
        std::uint32_t next = kNone;
        std::string offered;
        for (const ActionInfo& action : actions_at(node)) {
          if (action.code == code || (code == kAllInCode && action.allin && action.by_pot)) {
            next = action.child;
          }
          offered += (offered.empty() ? "" : ", ") + action.code;
        }
        if (next == kNone) {
          throw std::runtime_error(std::string(street_flag(street)) + ": no action '" + code +
                                   "' after " + where(node) + " (available: " + offered + ")");
        }
        node = next;
      }
      bool more = next_card < wanted.size();
      for (std::uint8_t later = static_cast<std::uint8_t>(street + 1); later <= 3; ++later) {
        more = more || !lines[later]->empty();
      }
      if (!more) break;
      if (rec(node).kind != kChance) {
        throw std::runtime_error("the line goes on past the " + std::string(street_type(street)) +
                                 ", but its betting is not closed after " + where(node));
      }
      if (next_card >= wanted.size()) {
        throw std::runtime_error("the line crosses a deal after " + where(node) +
                                 ": --board must name the card");
      }
      const ArtifactNodeRecord& n = rec(node);
      std::uint32_t next = kNone;
      for (std::uint16_t c = 0; c < n.num_children && n.first_child != kNone; ++c) {
        if (rec(n.first_child + c).dealt_card == wanted[next_card]) next = n.first_child + c;
      }
      if (next == kNone) {
        throw std::runtime_error("the artifact has no " + card_to_string(wanted[next_card]) +
                                 " dealt after " + where(node));
      }
      board_.push_back(wanted[next_card]);
      ++next_card;
      node = next;
    }
    if (rec(node).kind != kDecision) {
      throw std::runtime_error(std::string("there is no decision after ") + where(node) +
                               (rec(node).kind == kTerminal ? ": the hand is over"
                                                            : ": a card is dealt next, name it "
                                                              "with --board"));
    }
    return node;
  }

  // ---- the shared objects ----------------------------------------------

  json action_json(const ActionInfo& a) const {
    json out;
    out["code"] = a.code;
    out["position"] = seats_[rec(node_).actor];
    out["type"] = a.type;
    out["betsize"] = money_short(units(a.street_total));
    out["betsize_by_pot"] = a.by_pot ? json(money_short(*a.by_pot)) : json(nullptr);
    out["allin"] = a.allin;
    out["is_hand_end"] = a.hand_end;
    out["is_showdown"] = a.showdown;
    out["next_street"] = a.next_street;
    out["display_name"] = a.display_name;
    out["next_position"] =
        a.next_seat ? json(seats_[static_cast<std::size_t>(*a.next_seat)]) : json(nullptr);
    return out;
  }

  bool folded(int seat) const {
    for (std::uint32_t at = node_; at != 0; at = rec(at).parent_id) {
      if (rec(at).action_kind == kFold && rec(rec(at).parent_id).actor == seat) return true;
    }
    return false;
  }

  json player_json(int seat) const {
    const std::size_t s = static_cast<std::size_t>(seat);
    const ArtifactNodeRecord& n = rec(node_);
    const ArtifactNodeRecord& start = rec(street_start(node_));
    json out;
    out["position"] = seats_[s];
    // OURS past two seats: first to act, last to act, and everybody between.
    out["relative_postflop_position"] = seat == 0 ? "OOP" : seat == num_seats_ - 1 ? "IP" : "MP";
    out["is_folded"] = folded(seat);
    out["is_active"] = n.actor == seat;
    // `stack` is the stack at the root of this tree, which for a postflop
    // tree is what the seat had behind when the solve begins.
    out["stack"] = money_fixed(units(stacks_[s]));
    out["current_stack"] = money_fixed(units(stacks_[s] - n.commit[s]));
    out["chips_on_table"] = money_fixed(units(n.commit[s] - start.commit[s]));
    return out;
  }

  json game_json() const {
    const ArtifactNodeRecord& n = rec(node_);
    const ArtifactNodeRecord& start = rec(street_start(node_));
    const std::size_t a = n.actor;
    // What the seat pays to stay in: the bet it faces, or all it has left
    // when that is less (a short stack calls all-in for less).
    const std::int64_t to_call =
        std::min<std::int64_t>(level(n) - n.commit[a], stacks_[a] - n.commit[a]);
    json out;
    json players = json::array();
    for (int s = 0; s < num_seats_; ++s) players.push_back(player_json(s));
    out["players"] = std::move(players);
    out["current_street"] = {{"type", street_type(n.street)},
                             {"start_pot", money_fixed(units(start.pot))},
                             {"end_pot", money_fixed(units(n.pot))}};
    out["pot"] = money_fixed(units(n.pot));
    out["pot_odds"] = money_fixed(static_cast<double>(to_call) / static_cast<double>(n.pot + to_call));
    out["active_position"] = seats_[a];
    std::string board;
    for (Card c : board_) board += card_to_string(c);
    out["board"] = board;
    out["bet_display_name"] = level(n) > level(start) ? "RAISE" : "BET";
    return out;
  }

  // The node's per-hand data, read once for as many documents as ask for it
  // in a row. A batch asks one decision for its strategy twice and its range
  // report once, and decoding a full-range PLO node is a large part of each.
  // Keyed by node id, which names one node of the one file this view reads.
  const ArtifactNodeData& node_data() const { return loaded().data; }

  const LoadedNode& loaded() const {
    if (shared_ != nullptr) {
      std::call_once(shared_->once, [this] { load(shared_->loaded); });
      return shared_->loaded;
    }
    if (!cached_ || cached_node_ != node_) {
      cached_.reset();
      cached_.emplace();
      load(*cached_);
      cached_node_ = node_;
    }
    return *cached_;
  }

  void load(LoadedNode& out) const {
    out.data = reader_->read_node(node_);
    out.row_ev_all.clear();
    if (out.data.row_ev) {
      // Row EVs behind too few deals are not shown (kMinRowEvDeals); the
      // seat's EV still averages them (kMinSeatEvDeals), so they are kept
      // aside first.
      ArtifactNodeData& data = out.data;
      const float nan = std::numeric_limits<float>::quiet_NaN();
      ArtifactSeatData& actor = data.seats[data.actor];
      out.row_ev_all = actor.ev;
      for (std::size_t i = 0; i < actor.idx.size(); ++i) {
        if (static_cast<double>(data.ev_weight[i]) * row_ev_deals_ >= kMinRowEvDeals) continue;
        actor.ev[i] = nan;
        std::fill(data.action_ev.begin() + static_cast<std::ptrdiff_t>(i * data.num_actions),
                  data.action_ev.begin() + static_cast<std::ptrdiff_t>((i + 1) * data.num_actions),
                  nan);
      }
    }
  }

  // ---- next-actions ------------------------------------------------------

  json next_actions() const {
    json available = json::array();
    for (const ActionInfo& a : actions_at(node_)) {
      json entry;
      entry["action"] = action_json(a);
      entry["frequency"] = nullptr;  // this response carries no strategy, as theirs does not
      entry["is_solution_end"] = a.hand_end;
      entry["next_position"] =
          a.next_seat ? json(seats_[static_cast<std::size_t>(*a.next_seat)]) : json(nullptr);
      available.push_back(std::move(entry));
    }
    json out;
    out["next_actions"] = {{"game", game_json()}, {"available_actions", std::move(available)}};
    return out;
  }

  // ---- solutions ---------------------------------------------------------

  json hand_name(int seat, std::uint32_t position) const {
    return hand_label(universe_, reader_->hand_dicts()[static_cast<std::size_t>(seat)][position]);
  }

  // Whether row `x` is listed before row `y` under action `k`.
  bool listed_before(const ArtifactNodeData& data, std::size_t k, std::size_t x, std::size_t y) const {
    const ArtifactSeatData& seat = data.seats[static_cast<std::size_t>(data.actor)];
    const std::size_t num_actions = data.num_actions;
    if (!has_ev_) {
      const float fx = data.strategy[x * num_actions + k];
      const float fy = data.strategy[y * num_actions + k];
      if (fx != fy) return fx > fy;
      if (seat.reach[x] != seat.reach[y]) return seat.reach[x] > seat.reach[y];
      return seat.idx[x] < seat.idx[y];
    }
    // A hand with no EV (a row EV too few deals stand behind) sorts last.
    const float ex = known(data.action_ev[x * num_actions + k]);
    const float ey = known(data.action_ev[y * num_actions + k]);
    return ex != ey ? ex > ey : seat.idx[x] < seat.idx[y];
  }

  // One hand of the seat to act under action `k`, as a strategy row.
  json hand_row(const ArtifactNodeData& data, std::size_t i, std::size_t k) const {
    const int actor = data.actor;
    const ArtifactSeatData& seat = data.seats[static_cast<std::size_t>(actor)];
    const std::size_t num_actions = data.num_actions;
    const std::int64_t committed = rec(node_).commit[actor];
    const double ev = data.action_ev[i * num_actions + k];
    json row;
    row["hand"] = hand_name(actor, seat.idx[i]);
    row["weight"] = seat.reach[i];
    row["frequency"] = data.strategy[i * num_actions + k];
    const bool ev_known = has_ev_ && !std::isnan(ev);
    row["ev"] = ev_known ? json(shown_ev(ev, committed, scale_)) : json(nullptr);
    // OURS: this action's EV minus the best OTHER action's, so the best
    // action is positive by its margin and every other one negative.
    if (num_actions > 1 && ev_known) {
      double best_other = 0.0;
      bool any = false;
      for (std::size_t j = 0; j < num_actions; ++j) {
        if (j == k) continue;
        const double other = data.action_ev[i * num_actions + j];
        if (!any || other > best_other) best_other = other;
        any = true;
      }
      row["ev_diff"] = (ev - best_other) / scale_;
    } else {
      row["ev_diff"] = nullptr;
    }
    return row;
  }

  json solution() const {
    const ArtifactNodeData& data = node_data();
    const std::vector<ActionInfo> actions = actions_at(node_);
    const std::size_t num_actions = data.num_actions;
    if (actions.size() != num_actions) {
      throw std::runtime_error("node " + std::to_string(node_) + ": the blob and the node table "
                               "disagree on the number of actions");
    }
    const int actor = data.actor;
    const ArtifactSeatData& seat = data.seats[static_cast<std::size_t>(actor)];
    const std::size_t hands = seat.idx.size();

    double total = 0.0, filtered = 0.0;
    std::vector<double> total_by(num_actions, 0.0), filtered_by(num_actions, 0.0);
    for (std::size_t i = 0; i < hands; ++i) {
      const double w = seat.reach[i];
      const bool kept = w >= options_.weight_from;
      total += w;
      if (kept) filtered += w;
      for (std::size_t k = 0; k < num_actions; ++k) {
        const double mass = w * static_cast<double>(data.strategy[i * num_actions + k]);
        total_by[k] += mass;
        if (kept) filtered_by[k] += mass;
      }
    }

    json solutions = json::array();
    std::vector<std::size_t> rows;
    for (std::size_t k = 0; k < num_actions; ++k) {
      rows.clear();
      for (std::size_t i = 0; i < hands; ++i) {
        if (static_cast<double>(seat.reach[i]) < options_.weight_from) continue;
        if (!options_.show_zero_action_combos && !(data.strategy[i * num_actions + k] > 0.0f)) continue;
        rows.push_back(i);
      }
      // Best hands for the action first; equal EVs in canonical hand order,
      // so the listing does not depend on the sort. Without EVs (a bucketed
      // export), the hands that take the action most often, then the most
      // weight, first.
      std::sort(rows.begin(), rows.end(),
                [&](std::size_t x, std::size_t y) { return listed_before(data, k, x, y); });
      json listed = json::array();
      const std::size_t limit =
          std::min(rows.size(), static_cast<std::size_t>(std::max(options_.limit, 0)));
      for (std::size_t r = 0; r < limit; ++r) listed.push_back(hand_row(data, rows[r], k));
      json entry;
      entry["action"] = action_json(actions[k]);
      entry["overall_frequency"] = total > 0.0 ? total_by[k] / total : 0.0;
      entry["filtered_frequency"] = filtered > 0.0 ? filtered_by[k] / filtered : 0.0;
      entry["total_combos"] = total_by[k];
      entry["filtered_combos"] = filtered_by[k];
      entry["hands"] = std::move(listed);
      entry["total_hands_rows_count"] = rows.size();
      solutions.push_back(std::move(entry));
    }

    json out;
    out["action_solutions"] = std::move(solutions);
    out["combo_stats"] = {{"total_combos", total},
                          {"filtered_combos", filtered},
                          {"filtered_combos_ratio", total > 0.0 ? filtered / total : 0.0}};
    out["game"] = game_json();
    return out;
  }

  // ---- players -----------------------------------------------------------

  // For each of `seat`'s hands at the node, the weight of the opponent's
  // range it can be up against: the opponent's reach over the hands sharing
  // no card with it. Exact, by inclusion-exclusion over the hand's own cards
  // (opponent mass holding every card of a subset, signed by the subset's
  // size), so it is one pass over each range whatever the hand size - no
  // hand-against-hand loop, which at 178,365 PLO hands a side would not end.
  //
  // Past two seats it is the PRODUCT of that weight over every other seat
  // (folded ones too: they still hold cards). That leaves out the other
  // seats' cards colliding with each other, so it is exact heads-up and an
  // approximation of the weight beyond - and only a weight: the EVs it
  // averages are each row's own.
  std::vector<double> matchups(const ArtifactNodeData& data, int seat) const {
    const ArtifactSeatData& mine = data.seats[static_cast<std::size_t>(seat)];
    std::vector<double> out(mine.idx.size(), 1.0);
    for (int other = 0; other < num_seats_; ++other) {
      if (other == seat) continue;
      const std::vector<double> facing = matchups(data, seat, other);
      // Heads-up this is `1.0 * facing`, which is `facing` to the bit.
      for (std::size_t i = 0; i < out.size(); ++i) out[i] *= facing[i];
    }
    return out;
  }

  std::vector<double> matchups(const ArtifactNodeData& data, int seat, int against) const {
    const auto cards_of = [&](int s, std::uint32_t position, int out[4]) {
      const std::uint64_t mask =
          hand_mask(universe_, reader_->hand_dicts()[static_cast<std::size_t>(s)][position]);
      int n = 0;
      for (int c = 0; c < kNumCards && n < 4; ++c) {
        if (mask & (1ULL << c)) out[n++] = c;
      }
      return n;
    };
    const ArtifactSeatData& other = data.seats[static_cast<std::size_t>(against)];
    static const CardSubsets subsets;
    double total = 0.0;
    // Card subset -> opponent mass holding all of it, and whether any
    // opponent hand holds it at all: a subset nobody holds adds nothing, not
    // even a zero, which is what the map this replaced did. The sums run in
    // the same order as the map's, so every number is the same bits.
    std::vector<double> holding(CardSubsets::kSlots, 0.0);
    std::vector<std::uint8_t> held(CardSubsets::kSlots, 0);
    int cards[4] = {0, 0, 0, 0};
    int size = 0;
    for (std::size_t i = 0; i < other.idx.size(); ++i) {
      const double w = other.reach[i];
      total += w;
      const int n = cards_of(against, other.idx[i], cards);
      for (int subset = 1; subset < (1 << n); ++subset) {
        const std::size_t at = subsets.index(cards, n, subset, size);
        holding[at] += w;
        held[at] = 1;
      }
    }
    const ArtifactSeatData& mine = data.seats[static_cast<std::size_t>(seat)];
    std::vector<double> out(mine.idx.size(), 0.0);
    for (std::size_t i = 0; i < mine.idx.size(); ++i) {
      const int n = cards_of(seat, mine.idx[i], cards);
      double mass = total;
      for (int subset = 1; subset < (1 << n); ++subset) {
        const std::size_t at = subsets.index(cards, n, subset, size);
        if (held[at]) mass += (size % 2 == 1 ? -1.0 : 1.0) * holding[at];
      }
      out[i] = std::max(mass, 0.0);
    }
    return out;
  }

  // One row of a category tree and the rows under it, or null for a category
  // no hand of the range is in: theirs, too, lists only what is present.
  json category_json(const CategoryDef* defs, std::size_t count, std::size_t at,
                     const std::vector<std::vector<std::uint32_t>>& members,
                     const ArtifactNodeData& data, const std::vector<ActionInfo>& actions,
                     double combos) const {
    const ArtifactSeatData& seat = data.seats[static_cast<std::size_t>(data.actor)];
    const std::size_t num_actions = data.num_actions;
    const std::vector<std::uint32_t>& rows = members[at];
    double mass = 0.0;
    std::vector<double> by(num_actions, 0.0);
    for (std::uint32_t i : rows) {
      mass += seat.reach[i];
      for (std::size_t k = 0; k < num_actions; ++k) {
        by[k] += static_cast<double>(seat.reach[i]) *
                 static_cast<double>(data.strategy[i * num_actions + k]);
      }
    }
    if (!(mass > 0.0)) return nullptr;

    json frequencies = json::array();
    // OURS: the category's own top hands under each action, in the order and
    // with the rows of the strategy response. It is what makes a category a
    // filter: the page shows this list where the whole range's was.
    json listings = json::array();
    std::vector<std::uint32_t> listed;
    for (std::size_t k = 0; k < num_actions; ++k) {
      frequencies.push_back({{"action", actions[k].code}, {"frequency", by[k] / mass}});
      listed.clear();
      for (std::uint32_t i : rows) {
        if (static_cast<double>(seat.reach[i]) < kCategoryWeightFrom) continue;
        if (!(data.strategy[i * num_actions + k] > 0.0f)) continue;
        listed.push_back(i);
      }
      const std::size_t shown = std::min(listed.size(), kCategoryHands);
      std::partial_sort(listed.begin(), listed.begin() + static_cast<std::ptrdiff_t>(shown),
                        listed.end(), [&](std::uint32_t x, std::uint32_t y) {
                          return listed_before(data, k, x, y);
                        });
      json hands = json::array();
      for (std::size_t r = 0; r < shown; ++r) hands.push_back(hand_row(data, listed[r], k));
      listings.push_back({{"action", actions[k].code},
                          {"hands", std::move(hands)},
                          {"total_hands_rows_count", listed.size()}});
    }

    json under = json::array();
    for (std::size_t c = 0; c < count; ++c) {
      if (defs[c].parent != static_cast<int>(at)) continue;
      json child = category_json(defs, count, c, members, data, actions, combos);
      if (!child.is_null()) under.push_back(std::move(child));
    }
    json row;
    row["name"] = defs[at].name;
    row["filter_syntax"] = defs[at].syntax;
    row["range_ratio"] = combos > 0.0 ? mass / combos : 0.0;
    row["num_combos"] = mass;
    row["actions_frequencies"] = std::move(frequencies);
    row["has_subcategories"] = !under.empty();
    row["subcategories"] = std::move(under);
    row["hands_by_action"] = std::move(listings);
    return row;
  }

  // `hand_categories` and, before the river, `draw_categories` of the seat
  // to act: its range grouped by what each hand is on this board
  // (eval/plo_categories.hpp has the definitions).
  void add_categories(json& entry, const ArtifactNodeData& data,
                      const std::vector<ActionInfo>& actions, double combos) const {
    const int actor = data.actor;
    const ArtifactSeatData& seat = data.seats[static_cast<std::size_t>(actor)];
    const std::vector<std::uint32_t>& dict = reader_->hand_dicts()[static_cast<std::size_t>(actor)];
    constexpr std::size_t kMade = std::size(kMadeCategories);
    constexpr std::size_t kDraws = std::size(kDrawCategories);
    std::vector<std::vector<std::uint32_t>> made(kMade), draws(kDraws);
    const bool drawing = board_.size() < 5;
    const PloBoardClassifier classifier(board_);
    for (std::size_t i = 0; i < seat.idx.size(); ++i) {
      const std::uint32_t row = static_cast<std::uint32_t>(i);
      const PloHandClass c = classifier.classify(hand_mask(universe_, dict[seat.idx[i]]));
      for (int at = made_category(c); at >= 0; at = kMadeCategories[at].parent) {
        made[static_cast<std::size_t>(at)].push_back(row);
      }
      if (!drawing) continue;
      const bool flush = c.flush_draw != PloFlushDraw::None;
      const bool straight = c.straight_draw != PloStraightDraw::None;
      if (flush) {
        draws[0].push_back(row);
        draws[c.flush_draw == PloFlushDraw::NutFlushDraw ? 1 : 2].push_back(row);
      }
      if (straight) {
        draws[3].push_back(row);
        draws[c.straight_draw == PloStraightDraw::Wrap ? 4
              : c.straight_draw == PloStraightDraw::OpenEnded ? 5 : 6].push_back(row);
      }
      if (flush && straight) draws[7].push_back(row);
      if (!flush && !straight) draws[8].push_back(row);
    }
    const auto tree = [&](const CategoryDef* defs, std::size_t count,
                          const std::vector<std::vector<std::uint32_t>>& members) {
      json rows = json::array();
      for (std::size_t at = 0; at < count; ++at) {
        if (defs[at].parent >= 0) continue;
        json row = category_json(defs, count, at, members, data, actions, combos);
        if (!row.is_null()) rows.push_back(std::move(row));
      }
      return rows;
    };
    entry["hand_categories"] = tree(kMadeCategories, kMade, made);
    if (drawing) entry["draw_categories"] = tree(kDrawCategories, kDraws, draws);
  }

  json players() const {
    const LoadedNode& read = loaded();
    const ArtifactNodeData& data = read.data;
    const std::vector<float>& row_ev_all = read.row_ev_all;
    const std::vector<ActionInfo> actions = actions_at(node_);
    const std::size_t num_actions = data.num_actions;
    const int actor = data.actor;

    // OURS: each seat's EV at this node. Each hand counts by how often the
    // seat holds it AND how much of the opponent's range it can face, which
    // is the weighting under which the two seats' EVs add up to the pot.
    // Over the hands that have an EV: on a per-hand export all of them.
    std::vector<std::optional<double>> seat_ev(static_cast<std::size_t>(num_seats_));
    std::vector<double> seat_combos(static_cast<std::size_t>(num_seats_), 0.0);
    for (int s = 0; s < num_seats_; ++s) {
      const ArtifactSeatData& seat = data.seats[static_cast<std::size_t>(s)];
      const std::int64_t committed = rec(node_).commit[s];
      const std::vector<double> facing = matchups(data, s);
      // Row EVs: every row a deal reached counts toward the seat's EV, the
      // ones too thin to list included (kMinSeatEvDeals).
      const bool all_rows = row_ev_ && s == actor && row_ev_all.size() == seat.idx.size();
      const std::vector<float>& evs = all_rows ? row_ev_all : seat.ev;
      double deals = 0.0, ev_mass = 0.0;
      for (std::size_t i = 0; i < seat.idx.size(); ++i) {
        seat_combos[s] += seat.reach[i];
        if (std::isnan(evs[i])) continue;
        const double w = static_cast<double>(seat.reach[i]) * facing[i];
        deals += w;
        ev_mass += w * shown_ev(evs[i], committed, scale_);
      }
      if (deals > 0.0 && has_ev_) seat_ev[s] = ev_mass / deals;
    }
    if (row_ev_) {
      // Row EVs are the actor's alone. Heads-up the other seat's is what the
      // pot leaves: every deal's payoffs sum to the pot, so the two seats' EVs
      // do. Past two seats the pot's remainder is shared among the others in a
      // proportion nothing here knows, so theirs stay null. None is shown
      // where too few deals reached the node for a mean.
      const std::size_t a = static_cast<std::size_t>(actor);
      for (std::size_t s = 0; s < seat_ev.size(); ++s) {
        if (s != a) seat_ev[s].reset();
      }
      if (data.ev_node_weight * row_ev_deals_ < kMinSeatEvDeals) seat_ev[a].reset();
      if (num_seats_ == 2 && seat_ev[a]) seat_ev[1 - a] = units(rec(node_).pot) - *seat_ev[a];
    }

    json report = json::array();
    for (int s = 0; s < num_seats_; ++s) {
      const ArtifactSeatData& seat = data.seats[static_cast<std::size_t>(s)];
      const std::int64_t committed = rec(node_).commit[s];
      const std::size_t hands = seat.idx.size();
      const double combos = seat_combos[static_cast<std::size_t>(s)];
      json entry;
      entry["player"] = player_json(s);
      entry["num_combos"] = combos;
      entry["ev"] = seat_ev[static_cast<std::size_t>(s)] ? json(*seat_ev[static_cast<std::size_t>(s)])
                                                          : json(nullptr);
      entry["single_cards"] = json::array();
      entry["ev_data"] = json::array();
      entry["ev_diff_stats"] = nullptr;
      if (s != actor || hands == 0) {
        report.push_back(std::move(entry));
        continue;
      }

      // One row per rank: the part of the range holding at least one card of
      // it, and how that part plays.
      const std::vector<std::uint32_t>& dict = reader_->hand_dicts()[static_cast<std::size_t>(s)];
      for (int rank = 0; rank < 13; ++rank) {
        double mass = 0.0;
        std::vector<double> by(num_actions, 0.0);
        for (std::size_t i = 0; i < hands; ++i) {
          const std::uint64_t cards = hand_mask(universe_, dict[seat.idx[i]]);
          if (((cards >> (rank * 4)) & 0xFULL) == 0) continue;
          mass += seat.reach[i];
          for (std::size_t k = 0; k < num_actions; ++k) {
            by[k] += static_cast<double>(seat.reach[i]) *
                     static_cast<double>(data.strategy[i * num_actions + k]);
          }
        }
        json frequencies = json::array();
        for (std::size_t k = 0; k < num_actions; ++k) {
          frequencies.push_back(
              {{"action", actions[k].code}, {"frequency", mass > 0.0 ? by[k] / mass : 0.0}});
        }
        const std::string name(1, kRankChars[rank]);
        entry["single_cards"].push_back({{"name", name},
                                         {"filter_syntax", name},
                                         {"range_ratio", combos > 0.0 ? mass / combos : 0.0},
                                         {"num_combos", mass},
                                         {"actions_frequencies", std::move(frequencies)}});
      }

      // What the hands ARE on this board, and how each kind plays.
      if (universe_ == HandUniverseKind::Plo && board_.size() >= 3) {
        add_categories(entry, data, actions, combos);
      }

      if (!has_ev_) {
        // No per-hand EVs: no distribution and no EV gaps to draw.
        report.push_back(std::move(entry));
        continue;
      }
      // The EV distribution: the hand at each percentile of the range's
      // weight, worst first - over the hands that have an EV, which on a
      // per-hand export is all of them.
      std::vector<std::size_t> order;
      order.reserve(hands);
      for (std::size_t i = 0; i < hands; ++i) {
        if (!std::isnan(seat.ev[i])) order.push_back(i);
      }
      if (order.empty()) {
        report.push_back(std::move(entry));
        continue;
      }
      std::sort(order.begin(), order.end(), [&](std::size_t x, std::size_t y) {
        return seat.ev[x] != seat.ev[y] ? seat.ev[x] < seat.ev[y] : seat.idx[x] > seat.idx[y];
      });
      const std::size_t with_ev = order.size();
      std::vector<double> running(with_ev);
      double sum = 0.0;
      for (std::size_t r = 0; r < with_ev; ++r) {
        sum += seat.reach[order[r]];
        running[r] = sum;
      }
      for (int pct = 0; pct <= 100; ++pct) {
        std::size_t r = with_ev - 1;
        if (pct < 100) {
          const double target = sum * static_cast<double>(pct) / 100.0;
          r = static_cast<std::size_t>(std::lower_bound(running.begin(), running.end(), target) -
                                       running.begin());
          r = std::min(r, with_ev - 1);
        }
        const std::size_t i = order[r];
        entry["ev_data"].push_back({{"hand", hand_name(s, seat.idx[i])},
                                    {"ev", shown_ev(seat.ev[i], committed, scale_)},
                                    {"percentile", pct}});
      }

      // How much the choice matters: per hand, the best action's EV over the
      // second best's, as a ten-bin histogram of the range's weight.
      if (num_actions > 1) {
        std::vector<double> gap(with_ev);
        double lo = 0.0, hi = 0.0, gap_mass = 0.0;
        for (std::size_t g = 0; g < with_ev; ++g) {
          const std::size_t i = order[g];
          gap_mass += seat.reach[i];
          float best = data.action_ev[i * num_actions];
          float second = data.action_ev[i * num_actions + 1];
          if (second > best) std::swap(best, second);
          for (std::size_t k = 2; k < num_actions; ++k) {
            const float v = data.action_ev[i * num_actions + k];
            if (v > best) {
              second = best;
              best = v;
            } else if (v > second) {
              second = v;
            }
          }
          gap[g] = (static_cast<double>(best) - static_cast<double>(second)) / scale_;
          lo = g == 0 ? gap[g] : std::min(lo, gap[g]);
          hi = g == 0 ? gap[g] : std::max(hi, gap[g]);
        }
        constexpr int kBins = 10;
        std::vector<double> height(kBins, 0.0);
        const double width = (hi - lo) / kBins;
        for (std::size_t g = 0; g < with_ev; ++g) {
          int bin = width > 0.0 ? static_cast<int>((gap[g] - lo) / width) : 0;
          bin = std::min(std::max(bin, 0), kBins - 1);
          height[static_cast<std::size_t>(bin)] += seat.reach[order[g]];
        }
        // On a per-hand export every hand has an EV and this is `combos`.
        const double shown_mass = row_ev_ ? gap_mass : combos;
        json points = json::array();
        for (int b = 0; b < kBins; ++b) {
          points.push_back({{"height_ratio", height[static_cast<std::size_t>(b)] / shown_mass},
                            {"min_value", lo + width * b},
                            {"max_value", b == kBins - 1 ? hi : lo + width * (b + 1)}});
        }
        entry["ev_diff_stats"] = {{"total_min", lo}, {"total_max", hi}, {"data_points", std::move(points)}};
      }
      report.push_back(std::move(entry));
    }

    json out;
    out["players_report"] = std::move(report);
    out["game"] = game_json();
    return out;
  }

  // ---- range (OURS) -------------------------------------------------------

  // The whole range of the seat to act, column by column: every hand with
  // any weight, its weight, how often it takes each action, each action's
  // EV, and what the hand is on this board (packed_class). It is what lets a
  // page answer ANY hand search exactly and at once - the strategy response
  // lists an action's best few hundred hands, which no filter can be counted
  // from - where their server evaluates the search on each request.
  //
  // Columns, not rows, and whole numbers: a full-range river is 178,365
  // hands, and this is megabytes less than a row object a hand. `weight` is
  // in millionths and `frequency` in ten-thousandths (`*_unit` say so); an EV
  // is in display units to three places, null where the strategy response's
  // is.
  json range() const {
    const ArtifactNodeData& data = node_data();
    const std::vector<ActionInfo> actions = actions_at(node_);
    const std::size_t num_actions = data.num_actions;
    if (actions.size() != num_actions) {
      throw std::runtime_error("node " + std::to_string(node_) + ": the blob and the node table "
                               "disagree on the number of actions");
    }
    const int actor = data.actor;
    const ArtifactSeatData& seat = data.seats[static_cast<std::size_t>(actor)];
    const std::vector<std::uint32_t>& dict = reader_->hand_dicts()[static_cast<std::size_t>(actor)];
    const std::int64_t committed = rec(node_).commit[actor];
    const bool classed = universe_ == HandUniverseKind::Plo && board_.size() >= 3;
    const PloBoardClassifier classifier(classed ? board_ : std::vector<Card>{});

    constexpr double kWeightUnit = 1e-6;
    constexpr double kFrequencyUnit = 1e-4;
    std::string hands;
    json weight = json::array();
    json classes = json::array();
    std::vector<json> frequency(num_actions, json::array());
    std::vector<json> ev(num_actions, json::array());
    std::size_t listed = 0, hand_chars = 0;
    for (std::size_t i = 0; i < seat.idx.size(); ++i) {
      const std::int64_t w = std::llround(static_cast<double>(seat.reach[i]) / kWeightUnit);
      if (w <= 0) continue;
      const std::string name = hand_name(actor, seat.idx[i]).get<std::string>();
      if (listed == 0) hand_chars = name.size();
      if (name.size() != hand_chars) {
        throw std::runtime_error("range needs hands of one length, got '" + name + "'");
      }
      hands += name;
      weight.push_back(w);
      for (std::size_t k = 0; k < num_actions; ++k) {
        frequency[k].push_back(std::llround(
            static_cast<double>(data.strategy[i * num_actions + k]) / kFrequencyUnit));
        const double value = data.action_ev[i * num_actions + k];
        if (has_ev_ && !std::isnan(value)) {
          ev[k].push_back(std::round(shown_ev(value, committed, scale_) * 1000.0) / 1000.0);
        } else {
          ev[k].push_back(nullptr);
        }
      }
      if (classed) {
        classes.push_back(packed_class(classifier.classify(hand_mask(universe_, dict[seat.idx[i]]))));
      }
      ++listed;
    }

    json codes = json::array();
    for (const ActionInfo& a : actions) codes.push_back(a.code);
    json out_range;
    out_range["player"] = player_json(actor);
    out_range["actions"] = std::move(codes);
    out_range["num_hands"] = listed;
    out_range["hand_chars"] = hand_chars;
    out_range["hands"] = std::move(hands);
    out_range["weight_unit"] = kWeightUnit;
    out_range["weight"] = std::move(weight);
    out_range["frequency_unit"] = kFrequencyUnit;
    out_range["frequency"] = std::move(frequency);
    out_range["ev"] = has_ev_ ? json(std::move(ev)) : json(nullptr);
    if (classed) {
      json macros = json::object();
      // Every word on every street: on the river no hand holds a draw, so a
      // draw word matches nothing there, and a search typed on the turn still
      // reads once the river is dealt.
      for (const MacroDef& m : kMacros) {
        const auto leaves = [](int first, int last) {
          json list = json::array();
          for (int leaf = first; first >= 0 && leaf <= last; ++leaf) list.push_back(leaf);
          return list;
        };
        json word;
        word["on"] = m.draw ? "draw" : "made";
        word["leaves"] = leaves(m.first, m.last);
        word["own"] = leaves(m.own_first, m.own_last);
        if (m.draw) word["flag"] = m.flag;
        macros[m.name] = std::move(word);
      }
      out_range["classes"] = {{"made_bits", kDrawShift},
                              {"draw_shift", kDrawShift},
                              {"draw_bits", kFlagShift - kDrawShift},
                              {"flag_shift", kFlagShift},
                              {"no_draw", static_cast<int>(kNoDraw)},
                              {"values", std::move(classes)},
                              {"macros", std::move(macros)}};
    } else {
      out_range["classes"] = nullptr;
    }

    json out;
    out["range"] = std::move(out_range);
    out["game"] = game_json();
    return out;
  }

  std::shared_ptr<ArtifactReader> reader_;  // shared by every copy of the view
  SpotOptions options_;
  HandUniverseKind universe_ = HandUniverseKind::Toy;
  double scale_ = 1.0;
  int num_seats_ = 2;
  std::vector<std::string> seats_;
  std::vector<std::int64_t> stacks_;
  std::vector<Card> root_board_;  // the artifact's own board
  std::vector<Card> board_;       // the artifact's board plus every card the line dealt
  std::uint32_t node_ = 0;
  bool has_ev_ = true;  // EVs to show: a per-hand export's, or a bucketed one's row EVs
  bool row_ev_ = false;  // ... the second kind: the actor's alone, per storage row
  double row_ev_deals_ = 0.0;  // the sampled deals the row weights are shares of
  mutable std::optional<LoadedNode> cached_;  // loaded()'s last read
  mutable std::uint32_t cached_node_ = 0;
  SharedNode* shared_ = nullptr;  // a street's task: this decision's data, shared
};

}  // namespace

nlohmann::json spot_json(ArtifactStore& store, const std::string& path, const SpotOptions& options) {
  return SpotView(store, path, options).run();
}

struct SpotSession::Impl {
  Impl(ArtifactStore& store, const std::string& path) : view(store, path, SpotOptions{}) {}
  SpotView view;
};

SpotSession::SpotSession(ArtifactStore& store, const std::string& path)
    : impl_(std::make_unique<Impl>(store, path)) {}

SpotSession::~SpotSession() = default;

nlohmann::json SpotSession::answer(const SpotOptions& options) { return impl_->view.answer(options); }

void write_spot_document(const std::string& path, const std::string& text) {
  // TEXT mode, deliberately: the single form's bytes are what stdout makes of
  // `text` and a newline, and on Windows stdout writes that newline as CRLF.
  // A binary file would end in a bare LF and every document published from a
  // batch or a street would differ from one published a process at a time.
  std::ofstream out(path);
  if (!out) throw std::runtime_error("cannot open " + path);
  out << text << "\n";
  out.close();
  if (!out) throw std::runtime_error("failed writing " + path);
}

SpotWriteStats write_spot_batch(ArtifactStore& store, const std::string& artifact,
                                const std::vector<SpotBatchRequest>& requests,
                                const std::string& out_dir, bool compact) {
  std::filesystem::create_directories(out_dir);
  SpotSession session(store, artifact);
  SpotWriteStats stats;
  for (std::size_t i = 0; i < requests.size(); ++i) {
    nlohmann::json spot;
    try {
      spot = session.answer(requests[i].options);
    } catch (const std::runtime_error& e) {
      throw std::runtime_error("spot batch request " + std::to_string(i) + " (" + requests[i].out +
                               "): " + e.what());
    }
    const std::string text = compact ? spot.dump() : spot.dump(2);
    write_spot_document((std::filesystem::path(out_dir) / requests[i].out).string(), text);
    stats.bytes += text.size() + 1;
    ++stats.documents;
  }
  return stats;
}

namespace {

// A document's name is part of a file name, so it is held to what cannot
// leave the output directory.
bool plain_name(const std::string& name, std::size_t longest, bool dots) {
  bool plain = !name.empty() && name.size() <= longest && name.front() != '.';
  for (char c : name) {
    plain = plain && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
                      (dots && c == '.') || c == '_' || c == '-');
  }
  return plain;
}

bool response_of(const std::string& text, SpotResponse& out) {
  if (text == "next-actions") out = SpotResponse::NextActions;
  else if (text == "plo") out = SpotResponse::Solution;
  else if (text == "players") out = SpotResponse::Players;
  else if (text == "range") out = SpotResponse::Range;
  else return false;
  return true;
}

double seconds_since(std::chrono::steady_clock::time_point start) {
  return std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
}

}  // namespace

std::vector<SpotStreetDocument> parse_spot_street_documents(const nlohmann::json& doc) {
  if (!doc.is_object() || !doc.contains("documents") || !doc.at("documents").is_array() ||
      doc.at("documents").empty()) {
    throw std::runtime_error("a spot street file is {\"documents\": [...]}, with at least one");
  }
  std::vector<SpotStreetDocument> out;
  std::set<std::string> names;
  const json& documents = doc.at("documents");
  for (std::size_t i = 0; i < documents.size(); ++i) {
    const json& d = documents[i];
    const auto fail = [i](const std::string& why) {
      throw std::runtime_error("spot street document " + std::to_string(i) + ": " + why);
    };
    if (!d.is_object()) fail("not an object");
    static const char* kKeys[] = {"name", "response", "limit", "weight_from",
                                  "show_zero_action_combos", "first"};
    for (const auto& item : d.items()) {
      bool known = false;
      for (const char* k : kKeys) known = known || item.key() == k;
      if (!known) fail("unknown key '" + item.key() + "'");
    }
    const auto text = [&](const char* key) -> std::string {
      if (!d.contains(key)) return "";
      if (!d.at(key).is_string()) fail(std::string(key) + " must be a string");
      return d.at(key).get<std::string>();
    };
    SpotStreetDocument document;
    document.name = text("name");
    if (!plain_name(document.name, 64, false)) {
      fail("name must be a plain word (letters, digits, '_', '-'), got '" + document.name + "'");
    }
    if (!names.insert(document.name).second) fail("the name '" + document.name + "' is used twice");
    const std::string response = text("response");
    if (!response_of(response, document.options.response)) {
      fail("response must be next-actions, plo, players, or range (got '" + response + "')");
    }
    const auto count = [&](const char* key) -> std::int64_t {
      if (!d.at(key).is_number_integer() || d.at(key).get<std::int64_t>() < 0 ||
          d.at(key).get<std::int64_t>() > 1000000) {
        fail(std::string(key) + " must be a non-negative integer");
      }
      return d.at(key).get<std::int64_t>();
    };
    if (d.contains("limit")) document.options.limit = static_cast<int>(count("limit"));
    if (d.contains("weight_from")) {
      if (!d.at("weight_from").is_number()) fail("weight_from must be a number");
      document.options.weight_from = d.at("weight_from").get<double>();
    }
    if (d.contains("show_zero_action_combos")) {
      if (!d.at("show_zero_action_combos").is_boolean()) fail("show_zero_action_combos must be true or false");
      document.options.show_zero_action_combos = d.at("show_zero_action_combos").get<bool>();
    }
    if (d.contains("first")) document.first = static_cast<std::size_t>(count("first"));
    out.push_back(std::move(document));
  }
  return out;
}

std::string spot_street_file(std::size_t decision, const std::string& document) {
  char number[32];
  std::snprintf(number, sizeof number, "%06zu", decision);
  return std::string(number) + "." + document + ".json";
}

nlohmann::json write_spot_street(ArtifactStore& store, const std::string& artifact,
                                 const SpotStreetRequest& request, const std::string& out_dir,
                                 bool compact, int threads, SpotStreetStats* stats) {
  const auto opened_at = std::chrono::steady_clock::now();
  ThreadPool pool(resolve_thread_count(threads));
  // The street's first decision, resolved as any spot is: a line the tree
  // does not have is refused here, before anything is written.
  SpotOptions start = request.start;
  start.response = SpotResponse::NextActions;
  const SpotView base(store, artifact, start);
  const std::uint8_t street = base.street();
  std::string SpotOptions::* const lines[4] = {nullptr, &SpotOptions::flop_actions,
                                               &SpotOptions::turn_actions,
                                               &SpotOptions::river_actions};
  if (street < 1 || street > 3) {
    throw std::runtime_error("spot --street reads a flop, a turn or a river");
  }
  if (!(start.*lines[street]).empty()) {
    throw std::runtime_error(std::string("spot --street starts at a street's first decision: ") +
                             street_flag(street) + " must be empty there (got '" +
                             start.*lines[street] + "')");
  }
  bool per_hand = false;
  for (const SpotStreetDocument& document : request.documents) {
    per_hand = per_hand || document.options.response != SpotResponse::NextActions;
  }
  if (per_hand) base.prepare(pool);
  const double open_s = seconds_since(opened_at);

  const auto walked_at = std::chrono::steady_clock::now();
  const std::vector<StreetDecision> decisions = base.walk_street(request.max_decisions);
  const double walk_s = seconds_since(walked_at);

  // One task a document. Tasks share the reader, which is safe to read from
  // many threads, and each decision's per-hand data, read once (SharedNode);
  // everything else a task touches is its own copy of the view, so a
  // document's bytes cannot depend on which thread wrote it or on how many
  // there were.
  struct Task {
    std::size_t decision = 0;
    std::size_t document = 0;
  };
  std::vector<Task> tasks;
  std::vector<std::unique_ptr<SharedNode>> shared(decisions.size());
  for (std::size_t d = 0; d < decisions.size(); ++d) {
    int asked = 0;
    for (std::size_t k = 0; k < request.documents.size(); ++k) {
      if (d >= request.documents[k].first) continue;
      tasks.push_back({d, k});
      ++asked;
    }
    shared[d] = std::make_unique<SharedNode>();
    shared[d]->left.store(asked, std::memory_order_relaxed);
  }

  std::filesystem::create_directories(out_dir);
  const auto documents_at = std::chrono::steady_clock::now();
  std::vector<std::size_t> bytes(tasks.size(), 0);
  pool.parallel_for(static_cast<int>(tasks.size()), [&](int index) {
    const Task& task = tasks[static_cast<std::size_t>(index)];
    const SpotStreetDocument& document = request.documents[task.document];
    SpotOptions options = document.options;
    options.flop_actions = start.flop_actions;
    options.turn_actions = start.turn_actions;
    options.river_actions = start.river_actions;
    options.board = start.board;
    options.*lines[street] = decisions[task.decision].line;
    SpotView view(base);
    const json answer = view.answer(options, shared[task.decision].get());
    if (view.node_id() != decisions[task.decision].node) {
      throw std::logic_error("spot --street: a decision's line does not lead back to it");
    }
    const std::string text = compact ? answer.dump() : answer.dump(2);
    write_spot_document(
        (std::filesystem::path(out_dir) / spot_street_file(task.decision, document.name)).string(), text);
    bytes[static_cast<std::size_t>(index)] = text.size() + 1;
    // The decision's data is megabytes for Pot-Limit Omaha: let go of it with
    // its last document rather than hold a street's worth to the end.
    if (shared[task.decision]->left.fetch_sub(1, std::memory_order_acq_rel) == 1) {
      shared[task.decision].reset();
    }
  });
  const double documents_s = seconds_since(documents_at);

  json listed = json::array();
  for (std::size_t d = 0; d < decisions.size(); ++d) {
    SpotOptions at = start;
    at.*lines[street] = decisions[d].line;
    json files = json::array();
    for (const SpotStreetDocument& document : request.documents) {
      if (d >= document.first) continue;
      files.push_back({{"document", document.name}, {"file", spot_street_file(d, document.name)}});
    }
    listed.push_back({{"line", decisions[d].line},
                      {"flop_actions", at.flop_actions},
                      {"turn_actions", at.turn_actions},
                      {"river_actions", at.river_actions},
                      {"files", std::move(files)}});
  }
  json index;
  index["street"] = street_type(street);
  index["board"] = base.board_text();
  index["start"] = {{"flop_actions", start.flop_actions},
                    {"turn_actions", start.turn_actions},
                    {"river_actions", start.river_actions},
                    {"board", start.board}};
  index["decisions"] = std::move(listed);
  // Last, and by that the sign that the street is whole.
  write_spot_document((std::filesystem::path(out_dir) / kSpotStreetIndex).string(), index.dump(2));

  if (stats != nullptr) {
    stats->decisions = decisions.size();
    stats->documents = tasks.size();
    for (std::size_t b : bytes) stats->bytes += b;
    stats->open_seconds = open_s;
    stats->walk_seconds = walk_s;
    stats->documents_seconds = documents_s;
    stats->threads = pool.threads();
  }
  return index;
}

std::vector<SpotBatchRequest> parse_spot_batch(const nlohmann::json& doc) {
  if (!doc.is_object() || !doc.contains("requests") || !doc.at("requests").is_array()) {
    throw std::runtime_error("a spot batch is {\"requests\": [...]}");
  }
  std::vector<SpotBatchRequest> out;
  const json& requests = doc.at("requests");
  for (std::size_t i = 0; i < requests.size(); ++i) {
    const json& r = requests[i];
    const auto fail = [i](const std::string& why) {
      throw std::runtime_error("spot batch request " + std::to_string(i) + ": " + why);
    };
    if (!r.is_object()) fail("not an object");
    static const char* kKeys[] = {"response",      "flop_actions", "turn_actions",
                                  "river_actions", "board",        "limit",
                                  "weight_from",   "show_zero_action_combos", "out"};
    for (const auto& item : r.items()) {
      bool known = false;
      for (const char* k : kKeys) known = known || item.key() == k;
      if (!known) fail("unknown key '" + item.key() + "'");
    }
    SpotBatchRequest req;
    const auto text = [&](const char* key) -> std::string {
      if (!r.contains(key)) return "";
      if (!r.at(key).is_string()) fail(std::string(key) + " must be a string");
      return r.at(key).get<std::string>();
    };
    const std::string response = text("response");
    if (!response_of(response, req.options.response)) {
      fail("response must be next-actions, plo, players, or range (got '" + response + "')");
    }
    req.options.flop_actions = text("flop_actions");
    req.options.turn_actions = text("turn_actions");
    req.options.river_actions = text("river_actions");
    req.options.board = text("board");
    if (r.contains("limit")) {
      if (!r.at("limit").is_number_integer() || r.at("limit").get<std::int64_t>() < 0 ||
          r.at("limit").get<std::int64_t>() > 1000000) {
        fail("limit must be a non-negative integer");
      }
      req.options.limit = r.at("limit").get<int>();
    }
    if (r.contains("weight_from")) {
      if (!r.at("weight_from").is_number()) fail("weight_from must be a number");
      req.options.weight_from = r.at("weight_from").get<double>();
    }
    if (r.contains("show_zero_action_combos")) {
      if (!r.at("show_zero_action_combos").is_boolean()) fail("show_zero_action_combos must be true or false");
      req.options.show_zero_action_combos = r.at("show_zero_action_combos").get<bool>();
    }
    req.out = text("out");
    if (!plain_name(req.out, 128, true)) {
      fail("out must be a plain file name (letters, digits, '.', '_', '-'), got '" + req.out + "'");
    }
    out.push_back(std::move(req));
  }
  return out;
}

}  // namespace engine
