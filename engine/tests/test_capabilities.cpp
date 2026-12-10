// `engine capabilities` against the parser, in both directions.
//
// The document is what the worker, the API and the /solver page read to learn
// what a solve may be, so it must be neither optimistic nor stale: everything
// it claims has to load, and nothing it leaves out may. Each test below probes
// the REAL parser (parse_config) across a grid wider than the claim and
// requires acceptance to equal the claim, cell by cell. Changing what
// config.cpp accepts therefore fails here until config/capabilities.cpp says
// the same thing, and the reverse.
#include <doctest/doctest.h>

#include <cstddef>
#include <exception>
#include <map>
#include <set>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "cli/args.hpp"
#include "config/capabilities.hpp"
#include "config/schema.hpp"
#include "game/toy/kuhn.hpp"
#include "game/toy/leduc.hpp"
#include "game/types.hpp"
#include "util/build_info.hpp"

using namespace engine;
using nlohmann::json;

namespace {

const std::vector<std::string> kFamilies = {"vectorized", "sampled"};

bool accepts(const json& config, std::string* why = nullptr) {
  try {
    parse_config(config);
    return true;
  } catch (const std::exception& e) {
    if (why != nullptr) *why = e.what();
    return false;
  }
}

json players(int seats) {
  json out = json::array();
  for (int s = 0; s < seats; ++s) {
    out.push_back({{"seat", "S" + std::to_string(s)}, {"stack", 1000}, {"range", "AA,KK"}});
  }
  return out;
}

std::string board_of(std::size_t cards) {
  static const std::vector<std::string> deck = {"Ah", "Kd", "9c", "5s", "2h", "7d"};
  std::string board;
  for (std::size_t i = 0; i < cards && i < deck.size(); ++i) {
    board += (i == 0 ? "" : " ") + deck[i];
  }
  return board;
}

json street() { return {{"bets", {50}}, {"raises", {100}}}; }

// The smallest postflop config that loads, parameterized on the three things
// the document makes claims about.
json postflop(int seats, std::size_t cards, const std::string& family) {
  json config = {
      {"schema", 1},
      {"game", "nlhe"},
      {"board", board_of(cards)},
      {"pot", 100},
      {"players", players(seats)},
      {"bet_sizing", {{"flop", street()}, {"turn", street()}, {"river", street()}}},
  };
  config["algorithm"] = {{"family", family}};
  return config;
}

// The smallest PLO config that loads, on the same three axes.
json plo_river(int seats, std::size_t cards, const std::string& family) {
  json config = {
      {"schema", 1},
      {"game", "plo"},
      {"board", board_of(cards)},
      {"pot", 100},
      {"players", players(seats)},
  };
  if (cards <= 3) config["bet_sizing"]["flop"] = street();
  if (cards <= 4) config["bet_sizing"]["turn"] = street();
  config["bet_sizing"]["river"] = street();
  if (!family.empty()) config["algorithm"]["family"] = family;
  return config;
}

json preflop(int seats, const std::string& family) {
  return {
      {"schema", 1},
      {"game", "nlhe_preflop"},
      {"players", players(seats)},
      {"preflop", {{"small_blind", 50}, {"big_blind", 100}, {"button", 0}}},
      {"algorithm", {{"family", family}}},
  };
}

// A toy game's whole config. Built key by key rather than with a nested
// brace list: a one-pair initializer is the one spelling of a JSON object that
// has been read differently by different compilers, and this test exists to be
// believed on all of them.
json toy_config(const std::string& game, const std::string& family = "") {
  json config = json::object();
  config["game"] = game;
  if (!family.empty()) config["algorithm"]["family"] = family;
  return config;
}

std::set<int> seats_of(const json& game, const std::string& family) {
  std::set<int> seats;
  for (const json& n : game.at("cores").at(family).at("seats")) seats.insert(n.get<int>());
  return seats;
}

std::set<std::string> strings_of(const json& list) {
  std::set<std::string> out;
  for (const json& v : list) out.insert(v.get<std::string>());
  return out;
}

// A value that is VALID for each sizing key, so "the document lists this key"
// can be turned into a config that must load. A key the document gains without
// an entry here fails the test rather than going unprobed.
const std::map<std::string, json>& street_samples() {
  static const std::map<std::string, json> samples = {
      {"ip", {{"bets", {50}}}},
      {"oop", {{"bets", {50}}}},
      {"bets", {50}},
      {"raises", {100}},
      {"add_allin", true},
      {"allin_threshold", 0.6},
      {"max_raises", 3},
      {"add_allin_max_pot_ratio", 2.5},
      {"merge_similar_pct", 12.0},
  };
  return samples;
}

const std::map<std::string, json>& seat_samples() {
  static const std::map<std::string, json> samples = {
      {"bets", {50}}, {"donks", {30}}, {"raises", {100}}, {"no_3bet", true}, {"add_allin", true},
  };
  return samples;
}

json with_flop_block(const json& block) {
  json config = postflop(2, 3, "vectorized");
  config["bet_sizing"]["flop"] = block;
  return config;
}

// {key: value}, spelled so no compiler can read it as anything else.
json one(const std::string& key, const json& value) {
  json object = json::object();
  object[key] = value;
  return object;
}

}  // namespace

TEST_CASE("capabilities: the document names this build") {
  const json doc = capabilities();
  CHECK(doc.at("schema").get<int>() == kCapabilitiesSchema);
  CHECK(doc.at("engine").at("version").get<std::string>() == kSolverVersion);
  CHECK(doc.at("engine").at("build").get<std::string>() == engine_build_id());
  // Deterministic: a worker that reports it twice reports the same bytes.
  CHECK(doc.dump() == capabilities().dump());
}

TEST_CASE("capabilities: engine spot reads every seat count a tree can have") {
  // tests/test_spot_multiway.cpp reads a three-seat artifact; the ceiling is
  // the node record's nine commitments.
  const json seats = capabilities().at("spot").at("seats");
  REQUIRE(seats.size() == static_cast<std::size_t>(kMaxSeats - 1));
  for (int s = 2; s <= kMaxSeats; ++s) CHECK(seats[static_cast<std::size_t>(s - 2)] == s);
}

TEST_CASE("capabilities: the game list is exactly what the parser takes") {
  const json doc = capabilities();
  std::set<std::string> listed;
  for (const auto& item : doc.at("games").items()) listed.insert(item.key());
  const std::set<std::string> known(known_games().begin(), known_games().end());
  CHECK(listed == known);

  // Every listed game loads from its smallest config...
  CHECK(accepts(postflop(2, 3, "vectorized")));
  CHECK(accepts(preflop(2, "vectorized")));
  CHECK(accepts(plo_river(2, 5, "vectorized")));
  CHECK(accepts(toy_config("kuhn")));
  CHECK(accepts(toy_config("leduc")));
  // ...and a game the document does not list does not, whatever else the
  // config says. Five-card PLO is the one a product page will ask about next.
  for (const char* game : {"plo5", "plo_hilo", "nlhe_6max", "holdem", ""}) {
    CAPTURE(game);
    REQUIRE(listed.count(game) == 0);
    json config = postflop(2, 3, "vectorized");
    config["game"] = game;
    CHECK_FALSE(accepts(config));
  }
}

TEST_CASE("capabilities: every game names exactly the cores the parser knows") {
  const json doc = capabilities();
  const std::set<std::string> families(kFamilies.begin(), kFamilies.end());
  for (const auto& item : doc.at("games").items()) {
    CAPTURE(item.key());
    std::set<std::string> cores;
    for (const auto& core : item.value().at("cores").items()) cores.insert(core.key());
    CHECK(cores == families);
  }
  // A core the document does not name is not a family the parser takes.
  for (const char* family : {"gpu", "depth_limited", "mccfr"}) {
    CAPTURE(family);
    CHECK_FALSE(accepts(postflop(2, 3, family)));
  }
}

TEST_CASE("capabilities: postflop seat counts and starting streets match the parser") {
  const json game = capabilities().at("games").at("nlhe");
  const std::set<std::string> streets = strings_of(game.at("starting_streets"));
  // Nothing may be claimed that the grid below cannot reach.
  for (const std::string& s : streets) {
    CAPTURE(s);
    CHECK((s == "flop" || s == "turn" || s == "river"));
  }

  int claimed = 0;
  for (const std::string& family : kFamilies) {
    const std::set<int> seats = seats_of(game, family);
    // Both hold'em cores start where the game does; neither names its own.
    CHECK_FALSE(game.at("cores").at(family).contains("starting_streets"));
    for (int n : seats) CHECK((n >= 1 && n <= kMaxSeats));
    for (int n = 1; n <= kMaxSeats + 1; ++n) {
      for (std::size_t cards = 2; cards <= 6; ++cards) {
        const bool claims =
            seats.count(n) > 0 && streets.count(starting_street_for(cards)) > 0;
        std::string why;
        const bool loads = accepts(postflop(n, cards, family), &why);
        CAPTURE(family);
        CAPTURE(n);
        CAPTURE(cards);
        CAPTURE(why);
        CHECK(loads == claims);
        claimed += claims ? 1 : 0;
      }
    }
  }
  // The grid is not vacuous: heads-up through nine seats on three streets.
  CHECK(claimed > 0);
}

TEST_CASE("capabilities: PLO is a heads-up turn or river on the vectorized core and a flop of two "
          "to six seats on the sampled one, and the parser agrees") {
  const json game = capabilities().at("games").at("plo");
  // The game's list is the vectorized core's, which names none of its own:
  // what a reader from before per-core streets pairs with the seats of the
  // core it runs. The sampled core's own list replaces it.
  CHECK(strings_of(game.at("starting_streets")) == std::set<std::string>{"turn", "river"});
  CHECK_FALSE(game.at("cores").at("vectorized").contains("starting_streets"));
  CHECK(strings_of(game.at("cores").at("sampled").at("starting_streets")) ==
        std::set<std::string>{"flop"});

  int claimed = 0;
  for (const std::string& family : kFamilies) {
    const std::set<int> seats = seats_of(game, family);
    const std::vector<std::string> own = core_starting_streets(game, family);
    const std::set<std::string> streets(own.begin(), own.end());
    for (int n = 1; n <= kMaxSeats + 1; ++n) {
      for (std::size_t cards = 2; cards <= 6; ++cards) {
        const bool claims =
            seats.count(n) > 0 && streets.count(starting_street_for(cards)) > 0;
        std::string why;
        const bool loads = accepts(plo_river(n, cards, family), &why);
        CAPTURE(family);
        CAPTURE(n);
        CAPTURE(cards);
        CAPTURE(why);
        CHECK(loads == claims);
        claimed += claims ? 1 : 0;
      }
    }
  }
  // Exactly seven cells today: two seats, vectorized, four cards or five;
  // and two to six seats, sampled, three cards. When that grows, this count
  // is what says the document and the parser grew together.
  CHECK(claimed == 7);
  CHECK(seats_of(game, "sampled") == std::set<int>{2, 3, 4, 5, 6});
  CHECK(seats_of(game, "vectorized") == std::set<int>{2});
  // With no algorithm block at all it is the vectorized core.
  CHECK(accepts(plo_river(2, 5, "")));
  CHECK(accepts(plo_river(2, 4, "")));

  // The limits that are not a seat count or a street, each refused by name.
  std::string why;
  json uneven = plo_river(2, 5, "vectorized");
  uneven["players"][1]["stack"] = 500;
  CHECK_FALSE(accepts(uneven, &why));
  CHECK(why.find("equal stacks") != std::string::npos);

  json iso = plo_river(2, 5, "vectorized");
  iso["isomorphism"] = true;
  CHECK_FALSE(accepts(iso));
  iso["isomorphism"] = false;
  CHECK(accepts(iso));

  json qre = plo_river(2, 5, "vectorized");
  qre["qre"] = {{"mode", "qre"}, {"lambda", 1.0}};
  CHECK_FALSE(accepts(qre));

  json depth = plo_river(2, 5, "vectorized");
  depth["algorithm"]["depth_limit"] = "turn";
  CHECK_FALSE(accepts(depth));

  json no_river = plo_river(2, 5, "vectorized");
  no_river["bet_sizing"] = json::object();
  CHECK_FALSE(accepts(no_river));

  // A turn tree bets on two streets and needs the sizing for both.
  json no_turn = plo_river(2, 4, "vectorized");
  no_turn["bet_sizing"].erase("turn");
  CHECK_FALSE(accepts(no_turn, &why));
  CHECK(why.find("bet_sizing.turn") != std::string::npos);
  json turn_only = plo_river(2, 4, "vectorized");
  turn_only["bet_sizing"].erase("river");
  CHECK_FALSE(accepts(turn_only));

  // What the parser hands the game: no isomorphism, an accuracy target that
  // has a pot to be a percent of.
  json target = plo_river(2, 5, "vectorized");
  target["budget"] = one("target_exploitable_pct", 0.5);
  const SolveConfig config = parse_config(target);
  CHECK(config.game == "plo");
  CHECK_FALSE(config.isomorphism);
  CHECK_FALSE(config.sampled.enabled);
  CHECK(config.target_exploitable_pct == doctest::Approx(0.5));
}

TEST_CASE("capabilities: PLO reads the hold'em sizing keys on its river block") {
  const json options = capabilities().at("games").at("plo").at("tree_options");
  // One tree builder, so one set of options.
  CHECK(options == capabilities().at("games").at("nlhe").at("tree_options"));

  const auto with_river = [](const json& block) {
    json config = plo_river(2, 5, "vectorized");
    config["bet_sizing"]["river"] = block;
    return config;
  };
  for (const std::string& key : strings_of(options.at("street"))) {
    CAPTURE(key);
    REQUIRE(street_samples().count(key) == 1);
    std::string why;
    const bool loads = accepts(with_river(one(key, street_samples().at(key))), &why);
    CAPTURE(why);
    CHECK(loads);
  }
  for (const char* seat : {"oop", "ip"}) {
    for (const std::string& key : strings_of(options.at(seat))) {
      CAPTURE(seat);
      CAPTURE(key);
      REQUIRE(seat_samples().count(key) == 1);
      CHECK(accepts(with_river(one(seat, one(key, seat_samples().at(key))))));
    }
  }
  for (const char* key : {"bogus", "pot_limit", "donks"}) {
    CAPTURE(key);
    std::string why;
    CHECK_FALSE(accepts(with_river(one(key, 1)), &why));
    CHECK(why.find(std::string("unknown key '") + key + "'") != std::string::npos);
  }
  for (const std::string& value : strings_of(options.at("preflop_aggressor"))) {
    json config = plo_river(2, 5, "vectorized");
    config["preflop_aggressor"] = value;
    CAPTURE(value);
    CHECK(accepts(config));
  }
  json config = plo_river(2, 5, "vectorized");
  config["preflop_aggressor"] = "button";
  CHECK_FALSE(accepts(config));
}

TEST_CASE("capabilities: preflop seat counts match the parser, and it starts nowhere else") {
  const json game = capabilities().at("games").at("nlhe_preflop");
  CHECK(strings_of(game.at("starting_streets")) == std::set<std::string>{"preflop"});

  for (const std::string& family : kFamilies) {
    const std::set<int> seats = seats_of(game, family);
    for (int n = 1; n <= kMaxSeats + 1; ++n) {
      std::string why;
      const bool loads = accepts(preflop(n, family), &why);
      CAPTURE(family);
      CAPTURE(n);
      CAPTURE(why);
      CHECK(loads == (seats.count(n) > 0));
    }
  }
  // "preflop" is the only start: a board (a postflop root) is refused.
  json with_board = preflop(2, "vectorized");
  with_board["board"] = board_of(3);
  CHECK_FALSE(accepts(with_board));

  // The one tree option it has.
  const std::set<std::string> action_sets = strings_of(game.at("tree_options").at("action_set"));
  for (const std::string& set : action_sets) {
    json config = preflop(2, "vectorized");
    config["preflop"]["action_set"] = set;
    CAPTURE(set);
    CHECK(accepts(config));
  }
  json other = preflop(2, "vectorized");
  other["preflop"]["action_set"] = "open_raise";
  REQUIRE(action_sets.count("open_raise") == 0);
  CHECK_FALSE(accepts(other));
}

TEST_CASE("capabilities: the toy games are the two-seat trees the document says") {
  const json games = capabilities().at("games");
  for (const std::string& family : kFamilies) {
    CAPTURE(family);
    CHECK(seats_of(games.at("kuhn"), family) == std::set<int>{toy::KuhnGame().num_seats()});
    CHECK(seats_of(games.at("leduc"), family) == std::set<int>{toy::LeducGame().num_seats()});
    CHECK(accepts(toy_config("kuhn", family)));
    CHECK(accepts(toy_config("leduc", family)));
  }
  CHECK(games.at("kuhn").at("starting_streets").empty());
  CHECK(games.at("leduc").at("starting_streets").empty());
}

TEST_CASE("capabilities: tree options are exactly the sizing keys the parser reads") {
  const json options = capabilities().at("games").at("nlhe").at("tree_options");

  SUBCASE("every listed street key loads, and lands where it should") {
    for (const std::string& key : strings_of(options.at("street"))) {
      CAPTURE(key);
      REQUIRE(street_samples().count(key) == 1);
      std::string why;
      const bool loads = accepts(with_flop_block(one(key, street_samples().at(key))), &why);
      CAPTURE(why);
      CHECK(loads);
    }
    const SolveConfig config = parse_config(with_flop_block({
        {"max_raises", 3},
        {"allin_threshold", 0.6},
        {"add_allin_max_pot_ratio", 2.5},
        {"merge_similar_pct", 12.0},
        {"oop", {{"bets", {50}}, {"donks", {30}}, {"add_allin", true}, {"no_3bet", true}}},
        {"ip", {{"raises", {100}}, {"add_allin", true}}},
    }));
    CHECK(config.flop_sizing.max_raises == 3);
    CHECK(config.flop_sizing.allin_threshold == doctest::Approx(0.6));
    CHECK(config.flop_sizing.add_allin_max_pot_ratio == doctest::Approx(2.5));
    CHECK(config.flop_sizing.merge_similar_pct == doctest::Approx(12.0));
    CHECK(config.flop_sizing.oop.donks.size() == 1);
    CHECK(config.flop_sizing.oop.add_allin);
    CHECK(config.flop_sizing.oop.no_3bet);
    CHECK(config.flop_sizing.ip.raises.size() == 1);
    CHECK(config.flop_sizing.ip.add_allin);
  }

  SUBCASE("every listed seat key loads under its seat") {
    for (const char* seat : {"oop", "ip"}) {
      for (const std::string& key : strings_of(options.at(seat))) {
        CAPTURE(seat);
        CAPTURE(key);
        REQUIRE(seat_samples().count(key) == 1);
        std::string why;
        const bool loads =
            accepts(with_flop_block(one(seat, one(key, seat_samples().at(key)))), &why);
        CAPTURE(why);
        CHECK(loads);
      }
    }
  }

  SUBCASE("a key the document leaves out is refused, not ignored") {
    const std::set<std::string> street_keys = strings_of(options.at("street"));
    for (const char* key : {"bogus", "donks", "no_3bet", "raise_cap", "bet", "geometric"}) {
      CAPTURE(key);
      REQUIRE(street_keys.count(key) == 0);
      std::string why;
      CHECK_FALSE(accepts(with_flop_block(one(key, 1)), &why));
      CHECK(why.find(std::string("unknown key '") + key + "'") != std::string::npos);
    }
    for (const char* seat : {"oop", "ip"}) {
      const std::set<std::string> seat_keys = strings_of(options.at(seat));
      // `donks` is the one that differs by seat: OOP's, never IP's.
      for (const char* key : {"bogus", "donks", "max_raises", "allin_threshold"}) {
        CAPTURE(seat);
        CAPTURE(key);
        const json value = seat_samples().count(key) ? seat_samples().at(key) : json(1);
        std::string why;
        const bool loads = accepts(with_flop_block(one(seat, one(key, value))), &why);
        CAPTURE(why);
        CHECK(loads == (seat_keys.count(key) > 0));
      }
    }
    // Every street's block is held to the same rule, not just the flop's.
    for (const char* which : {"turn", "river"}) {
      json config = postflop(2, 3, "vectorized");
      config["bet_sizing"][which]["bogus"] = 1;
      CAPTURE(which);
      CHECK_FALSE(accepts(config));
    }
  }

  SUBCASE("preflop_aggressor takes the listed values and no other") {
    const std::set<std::string> values = strings_of(options.at("preflop_aggressor"));
    for (const std::string& value : values) {
      json config = postflop(2, 3, "vectorized");
      config["preflop_aggressor"] = value;
      CAPTURE(value);
      CHECK(accepts(config));
    }
    json config = postflop(2, 3, "vectorized");
    config["preflop_aggressor"] = "button";
    REQUIRE(values.count("button") == 0);
    CHECK_FALSE(accepts(config));
  }
}

TEST_CASE("capabilities: the subcommand takes no arguments") {
  const char* ok[] = {"engine", "capabilities"};
  const CliArgs parsed = parse_args(2, ok);
  CHECK(parsed.valid);
  CHECK(parsed.subcommand == "capabilities");

  const char* extra[] = {"engine", "capabilities", "config.json"};
  CHECK_FALSE(parse_args(3, extra).valid);
}
