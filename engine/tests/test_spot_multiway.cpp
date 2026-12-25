#include <doctest/doctest.h>

#include <cmath>
#include <cstdint>
#include <filesystem>
#include <stdexcept>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "config/capabilities.hpp"
#include "config/schema.hpp"
#include "game/nlhe_river.hpp"
#include "io/artifact_reader.hpp"
#include "io/artifact_store.hpp"
#include "io/artifact_writer.hpp"
#include "io/spot.hpp"
#include "solver/cfr.hpp"
#include "solver/sampled_cfr.hpp"
#include "spot_street_check.hpp"

// `engine spot` past two seats (io/spot.cpp).
//
// The documents are the heads-up ones with a player per seat. What a third
// seat changes is asserted here: a fold that does not end the hand, the bet
// to match being the most ANY seat has in, a short stack calling all-in for
// less, and whose EV a bucketed solve can state (the actor's, nobody
// else's). The heads-up documents themselves are held byte for byte by
// test_spot.cpp and by the worker's published fixtures.

using namespace engine;
using nlohmann::json;

namespace {

const char* kRange =
    "AA,KK,QQ,JJ,TT,99,88,77,66,55,"
    "AKs,AQs,AJs,ATs,A5s,A4s,KQs,KJs,QJs,JTs,T9s,98s,87s,"
    "AKo,AQo,AJo,KQo";

// A three-way river on the exact core, per-hand export. The small blind is
// short: a 60% pot bet is 54 and it has 40 behind.
json river_config() {
  json config = json::parse(R"({
    "schema": 1,
    "game": "nlhe",
    "board": "9c 5d Jc 7s 2h",
    "pot": 90,
    "chip_scale": 100,
    "isomorphism": false,
    "bet_sizing": {"river": {"bets": [60], "raises": [100], "allin_threshold": 0.9, "max_raises": 2}},
    "output": {"strategy_quantize_u8": false},
    "budget": {"iterations": 300, "checkpoint_every": 100}
  })");
  config["players"] = json::array({{{"seat", "SB"}, {"stack", 40}, {"range", kRange}},
                                   {{"seat", "BB"}, {"stack", 300}, {"range", kRange}},
                                   {{"seat", "BTN"}, {"stack", 300}, {"range", kRange}}});
  return config;
}

const std::string& river_artifact() {
  static const std::string path = [] {
    const SolveConfig config = parse_config(river_config());
    const NlhePostflopGame game(config);
    CfrSolver solver(game, config.update, 1, config.recalc, config.sampling, config.qre);
    solver.run(300);
    SolveStats stats;
    stats.iterations = solver.iteration();
    const std::string p = (std::filesystem::temp_directory_path() / "engine_spot_mw_river.hta").string();
    LocalStore store;
    write_artifact(store, p, game, solver, config, stats);
    return p;
  }();
  return path;
}

json ask(const std::string& path, SpotResponse response, const std::string& turn,
         const std::string& river, const std::string& board = "") {
  SpotOptions options;
  options.response = response;
  options.turn_actions = turn;
  options.river_actions = river;
  options.board = board;
  LocalStore store;
  return spot_json(store, path, options);
}

std::vector<std::string> codes(const json& next) {
  std::vector<std::string> out;
  for (const json& a : next.at("next_actions").at("available_actions")) {
    out.push_back(a.at("action").at("code").get<std::string>());
  }
  return out;
}

const json& action(const json& next, const std::string& code) {
  for (const json& a : next.at("next_actions").at("available_actions")) {
    if (a.at("action").at("code") == code) return a.at("action");
  }
  throw std::runtime_error("no action " + code);
}

std::string first_bet(const json& next) {
  for (const std::string& code : codes(next)) {
    if (code[0] == 'R') return code;
  }
  throw std::runtime_error("no bet offered");
}

}  // namespace

TEST_CASE("spot at three seats: a player per seat, in acting order") {
  const json root = ask(river_artifact(), SpotResponse::NextActions, "", "");
  const json& game = root.at("next_actions").at("game");
  REQUIRE(game.at("players").size() == 3);
  const char* seats[] = {"SB", "BB", "BTN"};
  const char* relative[] = {"OOP", "MP", "IP"};
  for (std::size_t s = 0; s < 3; ++s) {
    const json& p = game.at("players")[s];
    CHECK(p.at("position") == seats[s]);
    CHECK(p.at("relative_postflop_position") == relative[s]);
    CHECK(p.at("is_folded") == false);
    CHECK(p.at("is_active") == (s == 0));
  }
  CHECK(game.at("active_position") == "SB");
  CHECK(game.at("pot") == "0.900");
  CHECK(game.at("players")[0].at("stack") == "0.400");
  // A check passes the action along; it does not close the street.
  CHECK(action(root, "X").at("next_position") == "BB");
  CHECK(action(root, "X").at("is_hand_end") == false);
  CHECK(action(root, "X").at("next_street") == false);
}

TEST_CASE("spot at three seats: a fold leaves two in, and the level is the most any seat has in") {
  const std::string& path = river_artifact();
  // Checked to the button, who bets 60% of the pot: 54.
  const json button = ask(path, SpotResponse::NextActions, "", "X-X");
  CHECK(button.at("next_actions").at("game").at("active_position") == "BTN");
  const std::string bet = first_bet(button);
  CHECK(bet == "R0.54");
  CHECK(action(button, bet).at("display_name") == "BET");
  CHECK(action(button, bet).at("next_position") == "SB");

  // The small blind has 40 behind: its call is all-in for less than the bet.
  const json small = ask(path, SpotResponse::NextActions, "", "X-X-" + bet);
  const json& game = small.at("next_actions").at("game");
  CHECK(game.at("active_position") == "SB");
  CHECK(game.at("bet_display_name") == "RAISE");
  // 40 to call into 144: what it has left, not the 54 it faces.
  CHECK(game.at("pot_odds") == "0.217");
  const json call = action(small, "C");  // a copy: GCC 13 reads a reference here as dangling
  CHECK(call.at("type") == "CALL");
  CHECK(call.at("betsize") == "0.4");
  CHECK(call.at("allin") == true);
  // Two seats are still to answer the bet, so neither a call nor a fold ends it.
  CHECK(call.at("is_hand_end") == false);
  CHECK(call.at("next_position") == "BB");
  const json fold = action(small, "F");
  CHECK(fold.at("is_hand_end") == false);
  CHECK(fold.at("next_position") == "BB");

  // After the short call the big blind still faces the whole 54, not the 40
  // the seat before it put in.
  const json big = ask(path, SpotResponse::NextActions, "", "X-X-" + bet + "-C");
  const json& after_call = big.at("next_actions").at("game");
  CHECK(after_call.at("active_position") == "BB");
  CHECK(after_call.at("pot") == "1.840");
  CHECK(action(big, "C").at("betsize") == "0.54");
  CHECK(after_call.at("players")[0].at("current_stack") == "0.000");
  CHECK(after_call.at("players")[0].at("chips_on_table") == "0.400");
  // 54 to call into 184.
  CHECK(after_call.at("pot_odds") == "0.227");

  // After a fold the folder is marked, and the last fold ends the hand.
  const json heads_up = ask(path, SpotResponse::NextActions, "", "X-X-" + bet + "-F");
  const json& two = heads_up.at("next_actions").at("game");
  CHECK(two.at("players")[0].at("is_folded") == true);
  CHECK(two.at("players")[1].at("is_folded") == false);
  CHECK(two.at("active_position") == "BB");
  CHECK(action(heads_up, "F").at("is_hand_end") == true);
  CHECK(action(heads_up, "F").at("is_showdown") == false);
  CHECK(action(heads_up, "C").at("is_hand_end") == true);
  CHECK(action(heads_up, "C").at("is_showdown") == true);
}

TEST_CASE("spot at three seats: the strategy and the range report of the seat to act") {
  const std::string& path = river_artifact();
  const json solution = ask(path, SpotResponse::Solution, "", "X-X");
  REQUIRE(solution.at("action_solutions").size() == codes(ask(path, SpotResponse::NextActions, "", "X-X")).size());
  double frequency = 0.0;
  for (const json& a : solution.at("action_solutions")) {
    frequency += a.at("overall_frequency").get<double>();
    CHECK(a.at("action").at("position") == "BTN");
  }
  CHECK(frequency == doctest::Approx(1.0).epsilon(1e-6));
  CHECK(solution.at("game").at("players").size() == 3);

  // The exact core keeps an EV per hand for every seat, so each seat has one
  // here; they share the pot. The weight behind each (how much of the other
  // two ranges a hand can face) leaves out the two opponents' cards colliding
  // with each other past two seats, so the sum is close to the pot rather
  // than equal to it.
  const json players = ask(path, SpotResponse::Players, "", "");
  const json& report = players.at("players_report");
  REQUIRE(report.size() == 3);
  double sum = 0.0;
  for (const json& seat : report) {
    REQUIRE(seat.at("ev").is_number());
    CHECK(seat.at("num_combos").get<double>() > 0.0);
    sum += seat.at("ev").get<double>();
  }
  MESSAGE("three seats' root EVs sum to " << sum << " of a 0.9 pot");
  CHECK(std::abs(sum - 0.9) < 0.02);
  // Only the seat to act has a range report.
  CHECK(report[0].at("single_cards").size() == 13);
  CHECK(report[1].at("single_cards").empty());
  CHECK(report[0].at("ev_data").size() == 101);
  CHECK_FALSE(report[0].contains("hand_categories"));

  // The whole range: 1,326 two-card hands at most, four characters each.
  const json range = ask(path, SpotResponse::Range, "", "").at("range");
  CHECK(range.at("hand_chars") == 4);
  CHECK(range.at("hands").get<std::string>().size() == 4 * range.at("num_hands").get<std::size_t>());
  CHECK(range.at("classes").is_null());
  CHECK(range.at("player").at("position") == "SB");
}

// A three-way turn on the sampled core, as a recorded hand's flop is solved:
// pinned hero, external sampling, hand buckets, row EVs, the bucketed export.
TEST_CASE("spot at three seats: a bucketed solve states the actor's EV and nobody else's") {
  json doc = json::parse(R"({
    "schema": 1,
    "game": "nlhe",
    "board": "9c 5d Jc 7s",
    "pot": 90,
    "chip_scale": 100,
    "isomorphism": false,
    "bet_sizing": {
      "turn": {"bets": [60], "raises": [100], "allin_threshold": 0.9, "max_raises": 1},
      "river": {"bets": [60], "raises": [100], "allin_threshold": 0.9, "max_raises": 1}
    },
    "algorithm": {
      "family": "sampled",
      "sampled": {"seed": 7, "batch": 256, "lanes": 8, "hero": "pinned", "update": "external",
                  "row_ev": true, "abstraction": {"preset": "monker"}}
    },
    "output": {"export": "bucketed"},
    "budget": {"iterations": 600000}
  })");
  doc["players"] = json::array({{{"seat", "SB"}, {"stack", 300}, {"range", kRange}},
                                {{"seat", "BB"}, {"stack", 300}, {"range", kRange}},
                                {{"seat", "BTN"}, {"stack", 300}, {"range", kRange}}});
  const SolveConfig config = parse_config(doc);
  REQUIRE(config.export_bucketed);
  const NlhePostflopGame game(config);
  SampledCfrSolver solver(game, game, config.sampled, 8);
  const std::uint64_t kDeals = 600000;
  solver.run(kDeals);
  SolveStats stats;
  stats.iterations = kDeals;
  const std::vector<double> root_ev = solver.sampled_ev(200000, 99);
  stats.ev_chips = root_ev;
  const std::string path = (std::filesystem::temp_directory_path() / "engine_spot_mw_turn.hta").string();
  LocalStore store;
  write_artifact(store, path, game, solver, config, stats);

  ArtifactReader reader(store, path);
  REQUIRE(reader.bucketed());
  REQUIRE(reader.row_ev());
  REQUIRE(reader.hand_dicts().size() == 3);

  // What dry-run prints for a reader that takes the tree a street at a time:
  // the turn's decisions are the ones above the first deal, and every river
  // after a checked-through turn is the same three-way street.
  const PublicTree& tree = game.tree();
  std::uint32_t above_deal = 0;
  std::vector<NodeId> open = {tree.root()};
  while (!open.empty()) {
    const Node& node = tree[open.back()];
    open.pop_back();
    if (node.kind != NodeKind::Decision) continue;
    ++above_deal;
    for (std::uint16_t c = 0; c < node.num_children; ++c) open.push_back(node.first_child + c);
  }
  const StreetDecisions streets = max_street_decisions(tree);
  CHECK(streets.flop == 0);
  CHECK(streets.turn == above_deal);
  CHECK(streets.river == above_deal);
  CHECK(streets.turn > 3);
  // And the document says this reader takes three seats.
  CHECK(capabilities().at("spot").at("seats").dump() == "[2,3,4,5,6,7,8,9]");

  const json players = ask(path, SpotResponse::Players, "", "");
  const json& report = players.at("players_report");
  REQUIRE(report.size() == 3);
  // Row EVs are the hero's at its own decision: the seat to act has one, and
  // what the pot leaves is not split between the other two by anything here.
  REQUIRE(report[0].at("ev").is_number());
  CHECK(report[1].at("ev").is_null());
  CHECK(report[2].at("ev").is_null());
  const double seat0 = report[0].at("ev").get<double>() * 100.0;
  MESSAGE("spot's EV for the seat to act " << seat0 << " chips, the sampled EV pass " << root_ev[0]);
  // Loose: 600k deals of a bucketed three-way turn, and a mean over the
  // iterates against the value of their average (tests/test_row_ev.cpp has
  // the tight comparisons).
  CHECK(std::abs(seat0 - root_ev[0]) < 0.1 * 90.0);

  // The hands under an action carry their row's EV.
  const json solution = ask(path, SpotResponse::Solution, "", "");
  std::size_t with_ev = 0;
  for (const json& a : solution.at("action_solutions")) {
    for (const json& hand : a.at("hands")) with_ev += hand.at("ev").is_number() ? 1 : 0;
  }
  CHECK(with_ev > 0);

  // And a line that crosses the deal reads the river it deals.
  const json river = ask(path, SpotResponse::NextActions, "X-X-X", "", "9c5dJc7s2h");
  const json& game_json = river.at("next_actions").at("game");
  CHECK(game_json.at("current_street").at("type") == "RIVER");
  CHECK(game_json.at("active_position") == "SB");
  CHECK(game_json.at("players").size() == 3);
  CHECK(game_json.at("board") == "9c5dJc7s2h");

  // A street of it read in one process is the batch's documents, byte for
  // byte: the turn, and the river after two cards (spot_street_check.hpp).
  const street_check::Totals held = street_check::check_streets(store, path, "mw_turn", {"2h", "Ad"});
  CHECK(held.streets == 3);
  CHECK(held.decisions == 3 * above_deal);
}

TEST_CASE("spot street at three seats: the exact river's documents are the batch's") {
  LocalStore store;
  const street_check::Totals river = street_check::check_streets(store, river_artifact(), "mw_river");
  CHECK(river.streets == 1);
  CHECK(river.decisions > 3);
}
