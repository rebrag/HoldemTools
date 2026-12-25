#include <doctest/doctest.h>

#include <algorithm>
#include <bit>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <functional>
#include <map>
#include <stdexcept>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "cards/cards.hpp"
#include "cards/plo_hands.hpp"
#include "cli/args.hpp"
#include "config/schema.hpp"
#include "game/nlhe_river.hpp"
#include "game/plo_river.hpp"
#include "game/toy/kuhn.hpp"
#include "io/artifact_reader.hpp"
#include "io/artifact_store.hpp"
#include "io/artifact_writer.hpp"
#include "io/spot.hpp"
#include "solver/cfr.hpp"
#include "spot_street_check.hpp"

// `engine spot`: one decision of an artifact in GTO Wizard's response shapes.
// Every number here is checked against the artifact it came from (the node
// table and ArtifactReader::read_node), never against a stored expectation:
// the shapes are the contract, the numbers are the solve's.

using namespace engine;
using nlohmann::json;

namespace {

// A PLO river with one bet and one raise, so there is a node where the seat
// to act already has chips in: the node an EV convention shows itself at.
const char* kPloConfig = R"({
  "schema": 1,
  "game": "plo",
  "board": "Ah Kd 7c 4s 2d",
  "pot": 100,
  "chip_scale": 100,
  "players": [
    {"seat": "BB", "stack": 300, "range": "AAQQ, 7766:xxyy, 5533:xxyy"},
    {"seat": "BTN", "stack": 300, "range": "KKJJ:xxyy, QJT9:xxyy, A553:xxyy"}
  ],
  "bet_sizing": {"river": {"bets": [50], "raises": [100], "allin_threshold": 0.9, "max_raises": 2}},
  "output": {"strategy_quantize_u8": false},
  "budget": {"iterations": 200, "checkpoint_every": 100}
})";

const std::string& plo_artifact() {
  static const std::string path = [] {
    const SolveConfig config = parse_config(json::parse(kPloConfig));
    const PloPostflopGame game(config);
    CfrSolver solver(game, config.update, 1, config.recalc, config.sampling, config.qre);
    solver.run(200);
    SolveStats stats;
    stats.iterations = solver.iteration();
    const std::string p = (std::filesystem::temp_directory_path() / "engine_spot_plo.hta").string();
    LocalStore store;
    write_artifact(store, p, game, solver, config, stats);
    return p;
  }();
  return path;
}

// A hold'em flop tree, for the one thing a river tree cannot show: a line
// that crosses a deal. Same shape as the dump-streets fixture.
constexpr const char* kFlop = "Qs Jh 2h";

const std::string& flop_artifact() {
  static const std::string path = [] {
    SolveConfig config;
    config.game = "nlhe";
    config.board = kFlop;
    config.pot = 100;
    config.chip_scale = 1.0;
    config.players = {{"SB", 120, "AA,KK,QQ,AKs"}, {"BTN", 120, "JJ,TT,AQs,KQs,AhKh"}};
    for (StreetSizing* s : {&config.flop_sizing, &config.turn_sizing, &config.river_sizing}) {
      s->oop.bets = {50.0, 10000.0};
      s->ip.bets = {50.0, 10000.0};
      s->max_raises = 0;
    }
    config.strategy_quantize_u8 = false;
    config.ev_float32 = true;
    config.rollups_169 = false;
    config.raw = json{{"game", "nlhe"}, {"board", kFlop}};
    NlhePostflopGame game(config);
    CfrSolver solver(game, UpdateConfig{}, 4);
    solver.run(40);
    SolveStats stats;
    stats.iterations = solver.iteration();
    const std::string p = (std::filesystem::temp_directory_path() / "engine_spot_flop.hta").string();
    LocalStore store;
    write_artifact(store, p, game, solver, config, stats);
    return p;
  }();
  return path;
}

// A PLO tree that starts on the turn: a deal read with four-card hands. One
// pot-sized bet a street that nobody can raise, a few hundred hands a seat.
constexpr const char* kPloTurn = "Qs Jh 2h 8d";

const std::string& plo_turn_artifact() {
  static const std::string path = [] {
    const json raw = {
        {"schema", 1},
        {"game", "plo"},
        {"board", kPloTurn},
        {"pot", 100},
        {"chip_scale", 100},
        {"players",
         {{{"seat", "BB"}, {"stack", 400}, {"range", "AKQT, JJ99, 7766"}},
          {{"seat", "BTN"}, {"stack", 400}, {"range", "KKTT, AT98, QQ66"}}}},
        {"bet_sizing",
         {{"turn", {{"bets", {100}}, {"raises", {100}}, {"max_raises", 1}}},
          {"river", {{"bets", {100}}, {"raises", {100}}, {"max_raises", 1}}}}},
        {"output", {{"strategy_quantize_u8", false}}},
        {"budget", {{"iterations", 30}, {"checkpoint_every", 30}}},
    };
    const SolveConfig config = parse_config(raw);
    const PloPostflopGame game(config);
    CfrSolver solver(game, config.update, 4, config.recalc, config.sampling, config.qre);
    solver.run(30);
    SolveStats stats;
    stats.iterations = solver.iteration();
    const std::string p =
        (std::filesystem::temp_directory_path() / "engine_spot_plo_turn.hta").string();
    LocalStore store;
    write_artifact(store, p, game, solver, config, stats);
    return p;
  }();
  return path;
}

json spot(const std::string& path, SpotResponse response, const std::string& river = "",
          const SpotOptions& base = SpotOptions{}) {
  SpotOptions options = base;
  options.response = response;
  if (!river.empty()) options.river_actions = river;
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

// The node a river line of the PLO artifact ends at, found the slow way:
// walking the reader's node table by action kind. `path` is one of f / c / b
// per step ("b" takes the first bet child).
std::uint32_t walk(const ArtifactReader& reader, const std::string& path) {
  std::uint32_t node = 0;
  for (char step : path) {
    const ArtifactNodeRecord& n = reader.nodes()[node];
    const std::uint8_t kind = step == 'f' ? 1 : step == 'c' ? 2 : 3;
    std::uint32_t next = 0xFFFFFFFFu;
    for (std::uint16_t c = 0; c < n.num_children; ++c) {
      if (reader.nodes()[n.first_child + c].action_kind == kind && next == 0xFFFFFFFFu) {
        next = n.first_child + c;
      }
    }
    REQUIRE(next != 0xFFFFFFFFu);
    node = next;
  }
  return node;
}

std::string error_of(const std::string& path, const SpotOptions& options) {
  LocalStore store;
  try {
    spot_json(store, path, options);
  } catch (const std::runtime_error& e) {
    return e.what();
  }
  return "";
}

bool contains(const std::string& text, const std::string& part) {
  return text.find(part) != std::string::npos;
}

}  // namespace

TEST_CASE("spot next-actions: the root of a PLO river, in their shape") {
  const json out = spot(plo_artifact(), SpotResponse::NextActions);
  const json& game = out.at("next_actions").at("game");

  // Chips are decimal strings in display units: 100 chips at chip_scale 100.
  CHECK(game.at("pot") == "1.000");
  CHECK(game.at("pot_odds") == "0.000");
  CHECK(game.at("board") == "AhKd7c4s2d");
  CHECK(game.at("active_position") == "BB");
  CHECK(game.at("bet_display_name") == "BET");
  CHECK(game.at("current_street") ==
        json({{"type", "RIVER"}, {"start_pot", "1.000"}, {"end_pot", "1.000"}}));

  const json& players = game.at("players");
  REQUIRE(players.size() == 2);
  CHECK(players[0].at("position") == "BB");
  CHECK(players[0].at("relative_postflop_position") == "OOP");
  CHECK(players[0].at("is_active") == true);
  CHECK(players[1].at("position") == "BTN");
  CHECK(players[1].at("relative_postflop_position") == "IP");
  CHECK(players[1].at("is_active") == false);
  for (const json& p : players) {
    CHECK(p.at("is_folded") == false);
    CHECK(p.at("stack") == "3.000");
    CHECK(p.at("current_stack") == "3.000");
    CHECK(p.at("chips_on_table") == "0.000");
  }

  // Check, or bet half the pot: the size is the street total it bets TO.
  CHECK(codes(out) == std::vector<std::string>{"X", "R0.5"});
  const json& actions = out.at("next_actions").at("available_actions");
  const json& check = actions[0].at("action");
  CHECK(check.at("type") == "CHECK");
  CHECK(check.at("betsize") == "0");
  CHECK(check.at("betsize_by_pot").is_null());
  CHECK(check.at("is_hand_end") == false);
  CHECK(check.at("next_position") == "BTN");
  const json& bet = actions[1].at("action");
  CHECK(bet.at("type") == "RAISE");
  CHECK(bet.at("display_name") == "BET");
  CHECK(bet.at("position") == "BB");
  CHECK(bet.at("betsize") == "0.5");
  CHECK(bet.at("betsize_by_pot") == "0.5");
  CHECK(bet.at("allin") == false);
  CHECK(bet.at("next_street") == false);
  // No strategy in this response, as in theirs.
  CHECK(actions[1].at("frequency").is_null());
  CHECK(actions[1].at("is_solution_end") == false);

  // What this build cannot say is absent, not invented.
  for (const char* key : {"simple_group", "advanced_group"}) CHECK_FALSE(bet.contains(key));
  for (const char* key : {"hand", "is_hero", "is_dealer", "bounty", "profile"}) {
    CHECK_FALSE(players[0].contains(key));
  }
}

TEST_CASE("spot: a line is followed code by code, and the game follows it") {
  // Check, bet: the big blind faces half a pot.
  const json facing = spot(plo_artifact(), SpotResponse::NextActions, "X-R0.5");
  const json& game = facing.at("next_actions").at("game");
  CHECK(game.at("active_position") == "BB");
  CHECK(game.at("pot") == "1.500");
  CHECK(game.at("pot_odds") == "0.250");  // 0.5 to call into 1.5 + 0.5
  CHECK(game.at("bet_display_name") == "RAISE");
  CHECK(game.at("current_street").at("start_pot") == "1.000");
  CHECK(game.at("players")[1].at("chips_on_table") == "0.500");
  CHECK(game.at("players")[1].at("current_stack") == "2.500");

  const std::vector<std::string> offered = codes(facing);
  REQUIRE(offered.size() == 3);
  CHECK(offered[0] == "F");
  CHECK(offered[1] == "C");
  const json& actions = facing.at("next_actions").at("available_actions");
  const json& fold = actions[0].at("action");
  CHECK(fold.at("is_hand_end") == true);
  CHECK(fold.at("is_showdown") == false);
  CHECK(fold.at("next_position").is_null());
  CHECK(actions[0].at("is_solution_end") == true);
  const json& call = actions[1].at("action");
  CHECK(call.at("betsize") == "0.5");  // the level it matches, as theirs
  CHECK(call.at("is_hand_end") == true);
  CHECK(call.at("is_showdown") == true);
  // The raise is pot-limit: 0.5 to call makes the pot 2, a pot raise is 2
  // more, to 2.5 in all.
  const json& raise = actions[2].at("action");
  CHECK(raise.at("code") == "R2.5");
  CHECK(raise.at("display_name") == "RAISE");
  CHECK(raise.at("betsize_by_pot") == "1");
  CHECK(raise.at("allin") == false);

  // And the raise can be walked into in turn.
  const json reraised = spot(plo_artifact(), SpotResponse::NextActions, "X-R0.5-R2.5");
  CHECK(reraised.at("next_actions").at("game").at("active_position") == "BTN");
  CHECK(reraised.at("next_actions").at("game").at("pot") == "4.000");
  CHECK(codes(reraised) == std::vector<std::string>{"F", "C"});
}

TEST_CASE("spot plo: every number is the artifact's") {
  LocalStore store;
  const ArtifactReader reader(store, plo_artifact());
  // The big blind bet, the button raised: the big blind has 0.5 in.
  const std::uint32_t node = walk(reader, "bb");
  const ArtifactNodeData data = reader.read_node(node);
  REQUIRE(data.actor == 0);
  REQUIRE(data.num_actions == 2);
  const ArtifactSeatData& seat = data.seats[0];
  const std::int64_t committed = reader.nodes()[node].commit[0];
  REQUIRE(committed == 50);

  SpotOptions all;
  all.limit = 1000000;
  all.show_zero_action_combos = true;
  const json out = spot(plo_artifact(), SpotResponse::Solution, "R0.5-R2.5", all);
  const json& solutions = out.at("action_solutions");
  REQUIRE(solutions.size() == 2);
  CHECK(solutions[0].at("action").at("code") == "F");
  CHECK(solutions[1].at("action").at("code") == "C");

  double reach = 0.0;
  for (float w : seat.reach) reach += w;
  CHECK(out.at("combo_stats").at("total_combos").get<double>() == doctest::Approx(reach));
  CHECK(out.at("combo_stats").at("filtered_combos_ratio").get<double>() == doctest::Approx(1.0));

  double combos = 0.0, frequency = 0.0;
  std::map<std::string, double> per_hand;
  for (std::size_t k = 0; k < 2; ++k) {
    const json& s = solutions[k];
    combos += s.at("total_combos").get<double>();
    frequency += s.at("overall_frequency").get<double>();
    CHECK(s.at("filtered_combos").get<double>() == doctest::Approx(s.at("total_combos").get<double>()));
    const json& hands = s.at("hands");
    REQUIRE(hands.size() == seat.idx.size());
    CHECK(s.at("total_hands_rows_count") == seat.idx.size());
    double previous = 1e30;
    for (const json& row : hands) {
      // Find the hand in the blob by its name.
      const std::string name = row.at("hand").get<std::string>();
      std::size_t i = 0;
      while (i < seat.idx.size() &&
             plo_hand_to_string(static_cast<int>(reader.hand_dicts()[0][seat.idx[i]])) != name) {
        ++i;
      }
      REQUIRE(i < seat.idx.size());
      CHECK(row.at("weight").get<double>() == doctest::Approx(seat.reach[i]));
      CHECK(row.at("frequency").get<double>() == doctest::Approx(data.strategy[i * 2 + k]));
      // Shown with what the seat already put in added back, in display units.
      const double ev = (static_cast<double>(data.action_ev[i * 2 + k]) + 50.0) / 100.0;
      CHECK(row.at("ev").get<double>() == doctest::Approx(ev).epsilon(1e-6));
      const double other = data.action_ev[i * 2 + (1 - k)];
      CHECK(row.at("ev_diff").get<double>() ==
            doctest::Approx((static_cast<double>(data.action_ev[i * 2 + k]) - other) / 100.0)
                .epsilon(1e-6));
      // Which is the convention in which folding is worth nothing.
      if (k == 0) CHECK(std::abs(row.at("ev").get<double>()) < 1e-6);
      CHECK(row.at("ev").get<double>() <= previous);
      previous = row.at("ev").get<double>();
      per_hand[name] += row.at("frequency").get<double>();
    }
  }
  CHECK(combos == doctest::Approx(reach));
  CHECK(frequency == doctest::Approx(1.0));
  for (const auto& [name, sum] : per_hand) CHECK(sum == doctest::Approx(1.0).epsilon(1e-5));

  // The game rides along, so one response renders on its own.
  CHECK(out.at("game").at("active_position") == "BB");
  CHECK(out.at("game").at("players")[0].at("chips_on_table") == "0.500");
}

TEST_CASE("spot plo: limit, weight_from and zero-frequency rows") {
  const json everything = spot(plo_artifact(), SpotResponse::Solution);
  SpotOptions three;
  three.limit = 3;
  const json top = spot(plo_artifact(), SpotResponse::Solution, "", three);
  for (std::size_t k = 0; k < everything.at("action_solutions").size(); ++k) {
    const json& full = everything.at("action_solutions")[k];
    const json& cut = top.at("action_solutions")[k];
    CHECK(cut.at("hands").size() <= 3);
    // The count is of the rows there are, not of the rows sent.
    CHECK(cut.at("total_hands_rows_count") == full.at("total_hands_rows_count"));
    CHECK(cut.at("total_combos") == full.at("total_combos"));
    for (std::size_t r = 0; r < cut.at("hands").size(); ++r) {
      CHECK(cut.at("hands")[r] == full.at("hands")[r]);
    }
    // By default a hand that never takes the action is not listed under it.
    for (const json& row : full.at("hands")) CHECK(row.at("frequency").get<double>() > 0.0);
  }

  // No hand weighs 2, so nothing passes the filter - and the totals, which
  // are the range's, do not move.
  SpotOptions heavy;
  heavy.weight_from = 2.0;
  const json none = spot(plo_artifact(), SpotResponse::Solution, "", heavy);
  CHECK(none.at("combo_stats").at("filtered_combos") == 0.0);
  CHECK(none.at("combo_stats").at("total_combos") == everything.at("combo_stats").at("total_combos"));
  for (const json& s : none.at("action_solutions")) {
    CHECK(s.at("hands").empty());
    CHECK(s.at("total_hands_rows_count") == 0);
    CHECK(s.at("filtered_combos") == 0.0);
  }
}

TEST_CASE("spot players: the range report of the seat to act") {
  LocalStore store;
  const ArtifactReader reader(store, plo_artifact());
  const ArtifactNodeData data = reader.read_node(0);
  const json out = spot(plo_artifact(), SpotResponse::Players);
  const json& report = out.at("players_report");
  REQUIRE(report.size() == 2);

  for (int s = 0; s < 2; ++s) {
    const ArtifactSeatData& seat = data.seats[static_cast<std::size_t>(s)];
    const ArtifactSeatData& other = data.seats[static_cast<std::size_t>(1 - s)];
    // The seat's EV the slow way: every pair of hands that can be dealt
    // together, weighted by both reaches.
    double combos = 0.0, deals = 0.0, ev = 0.0;
    for (std::size_t i = 0; i < seat.idx.size(); ++i) {
      combos += seat.reach[i];
      const std::uint64_t mine = plo_hand_mask(static_cast<int>(reader.hand_dicts()[0][seat.idx[i]]));
      for (std::size_t o = 0; o < other.idx.size(); ++o) {
        if (mine & plo_hand_mask(static_cast<int>(reader.hand_dicts()[0][other.idx[o]]))) continue;
        const double w = static_cast<double>(seat.reach[i]) * other.reach[o];
        deals += w;
        ev += w * seat.ev[i] / 100.0;  // nothing committed at the root
      }
    }
    const json& entry = report[static_cast<std::size_t>(s)];
    CHECK(entry.at("player").at("position") == (s == 0 ? "BB" : "BTN"));
    CHECK(entry.at("num_combos").get<double>() == doctest::Approx(combos));
    CHECK(entry.at("ev").get<double>() == doctest::Approx(ev / deals).epsilon(1e-6));
  }
  // Which is the weighting under which the chips add up: the two seats' EVs
  // are the pot, here and at a node where both have put chips in.
  CHECK(report[0].at("ev").get<double>() + report[1].at("ev").get<double>() ==
        doctest::Approx(1.0).epsilon(1e-4));
  const json deeper = spot(plo_artifact(), SpotResponse::Players, "R0.5-R2.5");
  CHECK(deeper.at("game").at("pot") == "4.000");
  CHECK(deeper.at("players_report")[0].at("ev").get<double>() +
            deeper.at("players_report")[1].at("ev").get<double>() ==
        doctest::Approx(4.0).epsilon(1e-4));
  // The seat not to act has no strategy here, so no rows that carry one.
  CHECK(report[1].at("single_cards").empty());
  CHECK(report[1].at("ev_data").empty());
  CHECK(report[1].at("ev_diff_stats").is_null());

  const json& actor = report[0];
  const ArtifactSeatData& seat = data.seats[0];
  const double combos = actor.at("num_combos").get<double>();

  // One row per rank, 2 to A, joined to the other responses by action code.
  const json& cards = actor.at("single_cards");
  REQUIRE(cards.size() == 13);
  for (int rank = 0; rank < 13; ++rank) {
    const json& row = cards[static_cast<std::size_t>(rank)];
    const std::string name(1, kRankChars[rank]);
    CHECK(row.at("name") == name);
    CHECK(row.at("filter_syntax") == name);
    double mass = 0.0;
    for (std::size_t i = 0; i < seat.idx.size(); ++i) {
      const std::uint64_t mask = plo_hand_mask(static_cast<int>(reader.hand_dicts()[0][seat.idx[i]]));
      if ((mask >> (rank * 4)) & 0xFULL) mass += seat.reach[i];
    }
    CHECK(row.at("num_combos").get<double>() == doctest::Approx(mass));
    CHECK(row.at("range_ratio").get<double>() == doctest::Approx(mass / combos));
    const json& frequencies = row.at("actions_frequencies");
    REQUIRE(frequencies.size() == 2);
    CHECK(frequencies[0].at("action") == "X");
    CHECK(frequencies[1].at("action") == "R0.5");
    const double sum = frequencies[0].at("frequency").get<double>() +
                       frequencies[1].at("frequency").get<double>();
    CHECK(sum == doctest::Approx(mass > 0.0 ? 1.0 : 0.0));
  }
  // The big blind's range is AAQQ, 7766 and 5533: aces in it, no kings.
  CHECK(cards[12].at("num_combos").get<double>() > 0.0);
  CHECK(cards[11].at("num_combos").get<double>() == 0.0);

  // One hand per percentile, worst first.
  const json& ev_data = actor.at("ev_data");
  REQUIRE(ev_data.size() == 101);
  double lowest = 1e30, highest = -1e30;
  for (float v : seat.ev) {
    lowest = std::min(lowest, static_cast<double>(v) / 100.0);
    highest = std::max(highest, static_cast<double>(v) / 100.0);
  }
  for (int pct = 0; pct <= 100; ++pct) {
    const json& row = ev_data[static_cast<std::size_t>(pct)];
    CHECK(row.at("percentile") == pct);
    CHECK(row.at("hand").get<std::string>().size() == 8);
    if (pct > 0) {
      CHECK(row.at("ev").get<double>() >=
            ev_data[static_cast<std::size_t>(pct - 1)].at("ev").get<double>());
    }
  }
  CHECK(ev_data[0].at("ev").get<double>() == doctest::Approx(lowest).epsilon(1e-6));
  CHECK(ev_data[100].at("ev").get<double>() == doctest::Approx(highest).epsilon(1e-6));

  // Ten bins of the range's weight over how much the choice matters.
  const json& stats = actor.at("ev_diff_stats");
  const json& points = stats.at("data_points");
  REQUIRE(points.size() == 10);
  CHECK(stats.at("total_min").get<double>() >= 0.0);
  CHECK(points[0].at("min_value") == stats.at("total_min"));
  CHECK(points[9].at("max_value") == stats.at("total_max"));
  double height = 0.0;
  for (const json& p : points) {
    height += p.at("height_ratio").get<double>();
    CHECK(p.at("max_value").get<double>() >= p.at("min_value").get<double>());
  }
  CHECK(height == doctest::Approx(1.0));

  // Left out, because this build cannot compute them as they do.
  for (const char* key : {"ev_buckets", "ev_win_rate_per_100"}) {
    CHECK_FALSE(actor.contains(key));
  }
}

TEST_CASE("spot players: the range grouped by what each hand is on the board") {
  LocalStore store;
  const ArtifactReader reader(store, plo_artifact());
  const ArtifactNodeData data = reader.read_node(0);
  const ArtifactSeatData& seat = data.seats[0];
  const std::size_t num_actions = data.num_actions;
  const json out = spot(plo_artifact(), SpotResponse::Players);
  const json& actor = out.at("players_report")[0];
  const double combos = actor.at("num_combos").get<double>();

  // The seat not to act has no strategy here, so no categories; and a river
  // has nothing left to draw to.
  CHECK_FALSE(out.at("players_report")[1].contains("hand_categories"));
  CHECK_FALSE(actor.contains("draw_categories"));

  // On Ah Kd 7c 4s 2d the big blind's AAQQ is top set, its 7766 middle set
  // and its 5533 the wheel, which is the only straight there is.
  const json& rows = actor.at("hand_categories");
  REQUIRE(rows.size() == 2);
  CHECK(rows[0].at("name") == "straight");
  CHECK(rows[0].at("filter_syntax") == "STR");
  CHECK(rows[1].at("name") == "set");
  CHECK(rows[1].at("filter_syntax") == "SET");
  REQUIRE(rows[0].at("subcategories").size() == 1);
  CHECK(rows[0].at("subcategories")[0].at("name") == "straight/nut_straight");
  REQUIRE(rows[1].at("subcategories").size() == 2);
  CHECK(rows[1].at("subcategories")[0].at("name") == "set/top_set");
  CHECK(rows[1].at("subcategories")[0].at("filter_syntax") == "SETT");
  CHECK(rows[1].at("subcategories")[1].at("name") == "set/middle_set");

  // The top rows are a partition of the range, and each row is the sum of
  // the rows under it.
  double top_mass = 0.0;
  for (const json& row : rows) {
    top_mass += row.at("num_combos").get<double>();
    CHECK(row.at("has_subcategories") == true);
    double under = 0.0;
    for (const json& sub : row.at("subcategories")) {
      under += sub.at("num_combos").get<double>();
      CHECK(sub.at("has_subcategories") == false);
      CHECK(sub.at("subcategories").empty());
    }
    CHECK(under == doctest::Approx(row.at("num_combos").get<double>()));
    CHECK(row.at("range_ratio").get<double>() ==
          doctest::Approx(row.at("num_combos").get<double>() / combos));
  }
  CHECK(top_mass == doctest::Approx(combos));

  // A row's numbers are the artifact's, over the hands that hold what its
  // name says: here, the sets are every hand with a pocket pair of a board
  // rank (aces or sevens).
  const auto is_set = [&](std::size_t i) {
    const std::uint64_t mask = plo_hand_mask(static_cast<int>(reader.hand_dicts()[0][seat.idx[i]]));
    for (int rank : {12, 5}) {
      if (std::popcount((mask >> (rank * 4)) & 0xFULL) >= 2) return true;
    }
    return false;
  };
  double mass = 0.0;
  std::vector<double> by(num_actions, 0.0);
  std::vector<std::size_t> members;
  for (std::size_t i = 0; i < seat.idx.size(); ++i) {
    if (!is_set(i)) continue;
    members.push_back(i);
    mass += seat.reach[i];
    for (std::size_t k = 0; k < num_actions; ++k) {
      by[k] += static_cast<double>(seat.reach[i]) * data.strategy[i * num_actions + k];
    }
  }
  const json& sets = rows[1];
  CHECK(sets.at("num_combos").get<double>() == doctest::Approx(mass));
  REQUIRE(sets.at("actions_frequencies").size() == num_actions);
  REQUIRE(sets.at("hands_by_action").size() == num_actions);
  SpotOptions every_hand;
  every_hand.limit = 1000000;
  every_hand.weight_from = 0.01;
  const json whole = spot(plo_artifact(), SpotResponse::Solution, "", every_hand);
  for (std::size_t k = 0; k < num_actions; ++k) {
    const json& frequency = sets.at("actions_frequencies")[k];
    CHECK(frequency.at("action") == whole.at("action_solutions")[k].at("action").at("code"));
    CHECK(frequency.at("frequency").get<double>() == doctest::Approx(by[k] / mass));

    // Its listing is the strategy response's listing, narrowed to the
    // category: the same rows in the same order.
    const json& listing = sets.at("hands_by_action")[k];
    CHECK(listing.at("action") == frequency.at("action"));
    std::map<std::string, bool> in_category;
    for (std::size_t i : members) {
      in_category[plo_hand_to_string(static_cast<int>(reader.hand_dicts()[0][seat.idx[i]]))] = true;
    }
    json expected = json::array();
    for (const json& row : whole.at("action_solutions")[k].at("hands")) {
      if (in_category.count(row.at("hand").get<std::string>())) expected.push_back(row);
    }
    CHECK(listing.at("total_hands_rows_count") == expected.size());
    REQUIRE(expected.size() <= 50);  // the test's range is small enough to list whole
    CHECK(listing.at("hands") == expected);
  }
}

TEST_CASE("spot: a line that crosses a deal needs the card, and gets the street") {
  LocalStore store;
  const ArtifactReader reader(store, flop_artifact());
  // Check, check: a chance node. Take whichever card it deals first.
  const std::uint32_t deal = walk(reader, "cc");
  REQUIRE(reader.nodes()[deal].kind == 1);
  const ArtifactNodeRecord& first = reader.nodes()[reader.nodes()[deal].first_child];
  const std::string card = card_to_string(static_cast<Card>(first.dealt_card));

  SpotOptions options;
  options.flop_actions = "X-X";
  options.board = std::string(kFlop) + " " + card;
  const json turn = spot_json(store, flop_artifact(), options);
  const json& game = turn.at("next_actions").at("game");
  CHECK(game.at("board") == "QsJh2h" + card);
  CHECK(game.at("current_street").at("type") == "TURN");
  CHECK(game.at("active_position") == "SB");
  // chip_scale 1: the units are the chips.
  CHECK(game.at("pot") == "100.000");
  CHECK(codes(turn) == std::vector<std::string>{"X", "R50", "R120"});

  // A bet and a call carry into the turn, where the street starts again.
  options.flop_actions = "R50-C";
  const json after_bet = spot_json(store, flop_artifact(), options);
  const json& bet_game = after_bet.at("next_actions").at("game");
  CHECK(bet_game.at("pot") == "200.000");
  CHECK(bet_game.at("current_street").at("start_pot") == "200.000");
  CHECK(bet_game.at("players")[0].at("chips_on_table") == "0.000");
  CHECK(bet_game.at("players")[0].at("current_stack") == "70.000");
  // 70 behind into 200: half the pot is more than the stack, so the one bet
  // left is the all-in, named like any other by the street total it reaches.
  CHECK(codes(after_bet) == std::vector<std::string>{"X", "R70"});
  const json& jam = after_bet.at("next_actions").at("available_actions")[1].at("action");
  CHECK(jam.at("allin") == true);
  CHECK(jam.at("betsize_by_pot") == "0.35");

  // On the flop: the call that sends the hand to the turn, and the call of
  // an all-in, which runs the board out with nothing left to decide.
  SpotOptions flop;
  flop.flop_actions = "R50";
  const json facing = spot_json(store, flop_artifact(), flop);
  const json& call = facing.at("next_actions").at("available_actions")[1].at("action");
  CHECK(call.at("code") == "C");
  CHECK(call.at("next_street") == true);
  CHECK(call.at("is_hand_end") == false);
  CHECK(call.at("next_position") == "SB");
  flop.flop_actions = "RAI";  // their name for the all-in size, accepted on input
  const json jammed = spot_json(store, flop_artifact(), flop);
  CHECK(jammed.at("next_actions").at("game").at("players")[0].at("current_stack") == "0.000");
  const json& call_all = jammed.at("next_actions").at("available_actions")[1].at("action");
  CHECK(call_all.at("allin") == true);
  CHECK(call_all.at("is_showdown") == true);
  CHECK(call_all.at("is_hand_end") == true);
  CHECK(call_all.at("next_street") == false);
  flop.flop_actions = "R120";
  CHECK(spot_json(store, flop_artifact(), flop) == jammed);

  // A hold'em artifact answers the strategy response too, by two-card names.
  options.response = SpotResponse::Solution;
  options.flop_actions = "X-X";
  const json strategy = spot_json(store, flop_artifact(), options);
  const json& hands = strategy.at("action_solutions")[0].at("hands");
  REQUIRE(!hands.empty());
  CHECK(hands[0].at("hand").get<std::string>().size() == 4);
}

TEST_CASE("spot: a PLO turn is read across the river card it deals") {
  LocalStore store;
  const ArtifactReader reader(store, plo_turn_artifact());

  const json root = spot(plo_turn_artifact(), SpotResponse::NextActions);
  const json& game = root.at("next_actions").at("game");
  CHECK(game.at("board") == "QsJh2h8d");
  CHECK(game.at("current_street").at("type") == "TURN");
  CHECK(game.at("active_position") == "BB");
  REQUIRE(codes(root).size() == 2);
  CHECK(codes(root)[0] == "X");

  // The check behind a check ends the street, and says so: that flag is how
  // a walker of the tree knows a card comes next.
  SpotOptions options;
  options.turn_actions = "X";
  const json behind = spot_json(store, plo_turn_artifact(), options);
  const json& check = behind.at("next_actions").at("available_actions")[0].at("action");
  CHECK(check.at("code") == "X");
  CHECK(check.at("next_street") == true);
  CHECK(check.at("is_hand_end") == false);
  // The line on its own stops at the deal, which is refused by name.
  options.turn_actions = "X-X";
  CHECK(contains(error_of(plo_turn_artifact(), options), "name it with --board"));

  // A PLO deal is every card the board leaves, 48 of them.
  const std::uint32_t deal = walk(reader, "cc");
  REQUIRE(reader.nodes()[deal].kind == 1);
  REQUIRE(reader.nodes()[deal].num_children == 48);
  const std::uint32_t river_node = reader.nodes()[deal].first_child;
  const ArtifactNodeRecord& first = reader.nodes()[river_node];
  const std::string card = card_to_string(static_cast<Card>(first.dealt_card));

  // With the card named it is a river decision between the same two seats.
  options.board = std::string(kPloTurn) + " " + card;
  const json river = spot_json(store, plo_turn_artifact(), options);
  const json& river_game = river.at("next_actions").at("game");
  CHECK(river_game.at("board") == "QsJh2h8d" + card);
  CHECK(river_game.at("current_street").at("type") == "RIVER");
  CHECK(river_game.at("active_position") == "BB");
  CHECK(river_game.at("pot") == "1.000");
  CHECK(codes(river) == codes(root));

  // The universe is the turn's, so the node still lists the hands that hold
  // the river card - at no weight. The report counts the rest, and the two
  // seats' EVs are the pot on this board as on any other.
  const ArtifactNodeData data = reader.read_node(river_node);
  options.response = SpotResponse::Players;
  const json players = spot_json(store, plo_turn_artifact(), options);
  const json& report = players.at("players_report");
  REQUIRE(report.size() == 2);
  for (int s = 0; s < 2; ++s) {
    const ArtifactSeatData& seat = data.seats[static_cast<std::size_t>(s)];
    double combos = 0.0;
    for (std::size_t i = 0; i < seat.idx.size(); ++i) {
      const std::uint64_t mask = plo_hand_mask(
          static_cast<int>(reader.hand_dicts()[static_cast<std::size_t>(s)][seat.idx[i]]));
      if ((mask >> first.dealt_card) & 1ULL) {
        CHECK(seat.reach[i] == 0.0f);
      }
      combos += seat.reach[i];
    }
    CHECK(combos > 0.0);
    CHECK(report[static_cast<std::size_t>(s)].at("num_combos").get<double>() ==
          doctest::Approx(combos));
  }
  CHECK(report[0].at("ev").get<double>() + report[1].at("ev").get<double>() ==
        doctest::Approx(1.0).epsilon(1e-4));

  // And no hand that is listed holds it.
  options.response = SpotResponse::Solution;
  options.limit = 1000;
  const json strategy = spot_json(store, plo_turn_artifact(), options);
  std::size_t rows = 0;
  for (const json& action : strategy.at("action_solutions")) {
    for (const json& hand : action.at("hands")) {
      ++rows;
      CHECK(hand.at("hand").get<std::string>().find(card) == std::string::npos);
    }
  }
  CHECK(rows > 0);

  // A bet and a call on the turn carry into the river's pot.
  options.response = SpotResponse::NextActions;
  options.turn_actions = codes(root)[1] + "-C";
  const json called = spot_json(store, plo_turn_artifact(), options);
  CHECK(called.at("next_actions").at("game").at("pot") == "3.000");
  CHECK(called.at("next_actions").at("game").at("current_street").at("start_pot") == "3.000");
}

TEST_CASE("spot refuses a line it cannot follow, and says where it stopped") {
  SpotOptions options;
  options.river_actions = "X-R0.75";
  CHECK(contains(error_of(plo_artifact(), options), "no action 'R0.75' after 'X' (available: X, R0.5)"));

  options.river_actions = "X-X";
  CHECK(contains(error_of(plo_artifact(), options), "the hand is over"));

  options.river_actions = "X-X-X";
  CHECK(contains(error_of(plo_artifact(), options), "betting is not open there"));

  options.river_actions = "";
  options.turn_actions = "X";
  CHECK(contains(error_of(plo_artifact(), options), "--turn-actions addresses nothing"));

  options.turn_actions = "";
  options.board = "Ah Kd 7c 4s 3d";
  CHECK(contains(error_of(plo_artifact(), options), "--board must begin with the artifact's own board"));

  // Across a deal: the card has to be named, and has to be one the tree deals.
  SpotOptions flop;
  flop.flop_actions = "X-X";
  CHECK(contains(error_of(flop_artifact(), flop), "a card is dealt next"));
  flop.turn_actions = "X";
  CHECK(contains(error_of(flop_artifact(), flop), "--board must name the card"));
  flop.board = "Qs Jh 2h Qs";
  CHECK(contains(error_of(flop_artifact(), flop), "has no Qs dealt"));
  flop.board = "";
  flop.turn_actions = "";
  flop.flop_actions = "X";
  flop.river_actions = "X";
  CHECK(contains(error_of(flop_artifact(), flop), "betting is not closed after 'X'"));

  // Not a card game, not a spot.
  toy::KuhnGame kuhn;
  CfrSolver solver(kuhn, UpdateConfig{});
  solver.run(10);
  SolveConfig config;
  config.game = "kuhn";
  config.rollups_169 = false;
  config.raw = json{{"game", "kuhn"}};
  SolveStats stats;
  stats.iterations = solver.iteration();
  const std::string path = (std::filesystem::temp_directory_path() / "engine_spot_kuhn.hta").string();
  LocalStore store;
  write_artifact(store, path, kuhn, solver, config, stats);
  CHECK(contains(error_of(path, SpotOptions{}), "spot needs an artifact of two to nine seats with real cards"));
}

// The whole-range document against the two it has to agree with: every
// number is the strategy response's for the same hand, and the hands a word
// of its table selects are the hands of the range report's row of that name.
void check_range(const std::string& artifact, const SpotOptions& where, bool drawing) {
  LocalStore store;
  SpotOptions ask = where;
  ask.response = SpotResponse::Range;
  const json out = spot_json(store, artifact, ask);
  const json& r = out.at("range");
  const std::size_t n = r.at("num_hands").get<std::size_t>();
  REQUIRE(n > 0);
  CHECK(r.at("hand_chars") == 8);
  const std::string hands = r.at("hands").get<std::string>();
  REQUIRE(hands.size() == n * 8);
  const double weight_unit = r.at("weight_unit").get<double>();
  const double frequency_unit = r.at("frequency_unit").get<double>();
  REQUIRE(r.at("weight").size() == n);

  // The strategy response with every row: the same hands, the same numbers.
  SpotOptions all = where;
  all.response = SpotResponse::Solution;
  all.limit = 1000000;
  all.weight_from = 0.0;
  all.show_zero_action_combos = true;
  const json strategy = spot_json(store, artifact, all);
  CHECK(out.at("game") == strategy.at("game"));
  const json& actions = strategy.at("action_solutions");
  REQUIRE(r.at("actions").size() == actions.size());
  REQUIRE(r.at("frequency").size() == actions.size());
  REQUIRE(r.at("ev").size() == actions.size());
  double total = 0.0;
  for (std::size_t i = 0; i < n; ++i) total += r.at("weight")[i].get<double>() * weight_unit;
  CHECK(total == doctest::Approx(strategy.at("combo_stats").at("total_combos").get<double>()).epsilon(1e-5));
  for (std::size_t k = 0; k < actions.size(); ++k) {
    CHECK(r.at("actions")[k] == actions[k].at("action").at("code"));
    std::map<std::string, std::size_t> row_of;
    for (std::size_t i = 0; i < n; ++i) row_of[hands.substr(i * 8, 8)] = i;
    REQUIRE(row_of.size() == n);  // no hand twice
    std::size_t seen = 0;
    for (const json& row : actions[k].at("hands")) {
      if (std::llround(row.at("weight").get<double>() / weight_unit) <= 0) continue;  // too light to list
      const auto at = row_of.find(row.at("hand").get<std::string>());
      REQUIRE(at != row_of.end());
      const std::size_t i = at->second;
      ++seen;
      CHECK(std::abs(r.at("weight")[i].get<double>() * weight_unit - row.at("weight").get<double>()) <=
            weight_unit);
      CHECK(std::abs(r.at("frequency")[k][i].get<double>() * frequency_unit - row.at("frequency").get<double>()) <=
            frequency_unit);
      if (row.at("ev").is_null()) {
        CHECK(r.at("ev")[k][i].is_null());
      } else {
        CHECK(std::abs(r.at("ev")[k][i].get<double>() - row.at("ev").get<double>()) <= 1e-3);
      }
    }
    CHECK(seen == n);
  }

  // What each hand is: one packed number, read by the table beside it.
  const json& classes = r.at("classes");
  REQUIRE(classes.at("values").size() == n);
  const int made_bits = classes.at("made_bits").get<int>();
  const int draw_shift = classes.at("draw_shift").get<int>();
  const int draw_bits = classes.at("draw_bits").get<int>();
  const int flag_shift = classes.at("flag_shift").get<int>();
  const int no_draw = classes.at("no_draw").get<int>();
  const json& macros = classes.at("macros");
  const auto in = [](const json& leaves, int leaf) {
    for (const json& l : leaves) if (l.get<int>() == leaf) return true;
    return false;
  };
  // Whether hand `i` is what a row's `filter_syntax` says: the few forms the
  // rows are written in (a word, `=WORD`, `A!B`, `A:B`, `!(A,B)`).
  const std::function<bool(const std::string&, std::uint32_t)> is = [&](const std::string& syntax,
                                                                        std::uint32_t cls) -> bool {
    if (syntax.rfind("!(", 0) == 0) {
      const std::size_t comma = syntax.find(',');
      return !is(syntax.substr(2, comma - 2), cls) &&
             !is(syntax.substr(comma + 1, syntax.size() - comma - 2), cls);
    }
    const std::size_t op = syntax.find_first_of("!:", 1);
    if (op != std::string::npos) {
      const bool right = is(syntax.substr(op + 1), cls);
      return is(syntax.substr(0, op), cls) && (syntax[op] == ':' ? right : !right);
    }
    const bool own = syntax[0] == '=';
    const json& word = macros.at(own ? syntax.substr(1) : syntax);
    const bool made = word.at("on") == "made";
    const int leaf = made ? static_cast<int>(cls & ((1u << made_bits) - 1))
                          : static_cast<int>((cls >> draw_shift) & ((1u << draw_bits) - 1));
    if (own) return in(word.at("own"), leaf);
    if (!made) return ((cls >> flag_shift) >> word.at("flag").get<int>()) & 1u;
    return in(word.at("leaves"), leaf);
  };
  SpotOptions report = where;
  report.response = SpotResponse::Players;
  const json players = spot_json(store, artifact, report);
  const std::string active = players.at("game").at("active_position").get<std::string>();
  const json* actor = nullptr;
  for (const json& p : players.at("players_report")) {
    if (p.at("player").at("position") == active) actor = &p;
  }
  REQUIRE(actor != nullptr);
  int rows_checked = 0;
  const std::function<void(const json&)> check_rows = [&](const json& rows) {
    for (const json& row : rows) {
      const std::string syntax = row.at("filter_syntax").get<std::string>();
      CAPTURE(syntax);
      double mass = 0.0;
      for (std::size_t i = 0; i < n; ++i) {
        if (is(syntax, classes.at("values")[i].get<std::uint32_t>())) {
          mass += r.at("weight")[i].get<double>() * weight_unit;
        }
      }
      CHECK(mass == doctest::Approx(row.at("num_combos").get<double>()).epsilon(1e-5));
      ++rows_checked;
      check_rows(row.at("subcategories"));
    }
  };
  check_rows(actor->at("hand_categories"));
  CHECK(actor->contains("draw_categories") == drawing);
  if (drawing) check_rows(actor->at("draw_categories"));
  CHECK(rows_checked >= 3);

  // A hand with no draw says so, and on the river that is every hand.
  bool any_draw = false;
  for (std::size_t i = 0; i < n; ++i) {
    const std::uint32_t cls = classes.at("values")[i].get<std::uint32_t>();
    const int draw = static_cast<int>((cls >> draw_shift) & ((1u << draw_bits) - 1));
    const std::uint32_t flags = cls >> flag_shift;
    any_draw = any_draw || draw != no_draw;
    if (draw == no_draw) {
      // Only a word with no place in the order may be held without a draw.
      CHECK((flags & ~(1u << macros.at("DFD").at("flag").get<int>())) == 0);
    }
  }
  CHECK(any_draw == drawing);
  // Every word is there on every street, so a search reads on all of them.
  CHECK(macros.contains("SETT"));
  CHECK(macros.contains("FD"));
  CHECK(macros.at("SET").at("own").empty());
}

TEST_CASE("spot range: the acting seat's whole range, held to the other two documents") {
  check_range(plo_artifact(), SpotOptions{}, false);
  SpotOptions later;
  later.river_actions = "X";
  check_range(plo_artifact(), later, false);
  // A turn: the hands are drawing, and the draw rows are read by flags.
  check_range(plo_turn_artifact(), SpotOptions{}, true);
  SpotOptions river;
  river.turn_actions = "X-X";
  river.board = "Qs Jh 2h 8d 3c";
  check_range(plo_turn_artifact(), river, false);
}

TEST_CASE("spot batch: a session answers every request exactly as the single form does") {
  // The worker publishes the bytes it is handed, so a batch that drifted
  // from the single form - a board left over from a dealt river, a cached
  // node - would change a published solve. Each request is asked both ways,
  // in an order that crosses a deal and comes back, with refusals between.
  const std::string turn_board = "Qs Jh 2h 8d";
  std::vector<SpotOptions> asks;
  for (SpotResponse response : {SpotResponse::NextActions, SpotResponse::Solution, SpotResponse::Players,
                                SpotResponse::Range}) {
    for (const char* turn : {"", "X", "X-X"}) {
      for (const char* river : {"", "X"}) {
        for (const char* card : {"", "3c", "Ad"}) {
          SpotOptions o;
          o.response = response;
          o.turn_actions = turn;
          o.river_actions = river;
          if (*card) o.board = turn_board + " " + card;
          o.limit = 7;
          o.weight_from = response == SpotResponse::Solution ? 0.01 : 0.0;
          asks.push_back(o);
        }
      }
    }
  }
  LocalStore store;
  SpotSession session(store, plo_turn_artifact());
  int answered = 0, refused = 0;
  for (const SpotOptions& o : asks) {
    std::string single, batched;
    bool single_threw = false, batch_threw = false;
    try {
      single = spot_json(store, plo_turn_artifact(), o).dump();
    } catch (const std::runtime_error& e) {
      single_threw = true;
      single = e.what();
    }
    try {
      batched = session.answer(o).dump();
    } catch (const std::runtime_error& e) {
      batch_threw = true;
      batched = e.what();
    }
    CAPTURE(o.turn_actions);
    CAPTURE(o.river_actions);
    CAPTURE(o.board);
    CHECK(single_threw == batch_threw);
    CHECK(single == batched);
    (single_threw ? refused : answered) += 1;
  }
  // Both kinds were exercised: decisions on both streets, and refusals.
  CHECK(answered >= 9);
  CHECK(refused >= 9);
}

TEST_CASE("spot batch: the request file is held to the CLI's values and to plain file names") {
  const json ok = json::parse(R"({"requests": [
      {"response": "plo", "turn_actions": "X", "board": "Qs Jh 2h 8d 3c", "limit": 200,
       "weight_from": 0.01, "out": "a-1.json"},
      {"response": "next-actions", "out": "b_2.json"},
      {"response": "players", "show_zero_action_combos": true, "out": "c.json"}]})");
  const std::vector<SpotBatchRequest> parsed = parse_spot_batch(ok);
  REQUIRE(parsed.size() == 3);
  CHECK(parsed[0].options.response == SpotResponse::Solution);
  CHECK(parsed[0].options.turn_actions == "X");
  CHECK(parsed[0].options.limit == 200);
  CHECK(parsed[0].options.weight_from == doctest::Approx(0.01));
  CHECK(parsed[1].options.response == SpotResponse::NextActions);
  CHECK(parsed[1].options.limit == SpotOptions{}.limit);
  CHECK(parsed[2].options.show_zero_action_combos);
  CHECK(parsed[2].out == "c.json");

  const auto refused = [](const std::string& text) {
    try {
      parse_spot_batch(json::parse(text));
    } catch (const std::runtime_error& e) {
      return std::string(e.what());
    }
    return std::string();
  };
  CHECK(contains(refused(R"([])"), "requests"));
  CHECK(contains(refused(R"({"requests": [{"response": "ev", "out": "x.json"}]})"), "response must be"));
  CHECK(parse_spot_batch(json::parse(R"({"requests": [{"response": "range", "out": "r.json"}]})"))[0]
            .options.response == SpotResponse::Range);
  CHECK(contains(refused(R"({"requests": [{"response": "plo"}]})"), "out must be a plain file name"));
  for (const char* name : {"../x.json", "a/b.json", "a\\b.json", ".hidden", "C:x.json", ""}) {
    CAPTURE(name);
    CHECK(contains(refused(std::string(R"({"requests": [{"response": "plo", "out": ")") + name + "\"}]}"),
                   "out must be a plain file name"));
  }
  CHECK(contains(refused(R"({"requests": [{"response": "plo", "out": "x.json", "limit": -1}]})"),
                 "limit"));
  CHECK(contains(refused(R"({"requests": [{"response": "plo", "out": "x.json", "line": "X"}]})"),
                 "unknown key 'line'"));
  CHECK(contains(refused(R"({"requests": [{"response": "plo", "out": "x.json"}, 7]})"),
                 "request 1"));
}

// ---- spot --street -------------------------------------------------------

TEST_CASE("spot street: every document is the batch's, byte for byte, at one thread and at eight") {
  // The three artifacts above, a street at a time: a PLO river (one street),
  // a hold'em flop (the flop, a turn for each of two cards, and under each
  // turn the river of the other card) and a PLO turn (the turn and two
  // rivers).
  LocalStore store;
  const street_check::Totals river = street_check::check_streets(store, plo_artifact(), "plo_river");
  CHECK(river.streets == 1);
  // A river tree is one street: every decision the artifact holds.
  CHECK(river.decisions == ArtifactReader(store, plo_artifact()).decision_node_ids().size());
  const street_check::Totals flop = street_check::check_streets(store, flop_artifact(), "nlhe_flop");
  CHECK(flop.streets == 5);
  CHECK(flop.decisions >= 10);
  const street_check::Totals turn = street_check::check_streets(store, plo_turn_artifact(), "plo_turn");
  CHECK(turn.streets == 3);
  CHECK(turn.decisions >= 9);
  MESSAGE("streets held to --batch: " << river.documents + flop.documents + turn.documents
                                      << " documents of " << river.decisions + flop.decisions + turn.decisions
                                      << " decisions");
}

namespace {

std::filesystem::path street_dir(const char* name) {
  const std::filesystem::path dir = std::filesystem::temp_directory_path() / name;
  std::filesystem::remove_all(dir);
  return dir;
}

std::vector<SpotStreetDocument> tree_and_range(std::size_t ranges) {
  return parse_spot_street_documents(json{
      {"documents",
       {{{"name", "next-actions"}, {"response", "next-actions"}},
        {{"name", "range"}, {"response", "range"}, {"first", ranges}}}}});
}

std::string street_error(const SpotStreetRequest& request, const std::filesystem::path& dir) {
  LocalStore store;
  try {
    write_spot_street(store, plo_turn_artifact(), request, dir.string(), true, 2);
  } catch (const std::runtime_error& e) {
    return e.what();
  }
  return "";
}

}  // namespace

TEST_CASE("spot street: the index lists the street's decisions, each with its line and its files") {
  const std::filesystem::path dir = street_dir("engine_street_index");
  SpotStreetRequest request;
  request.documents = tree_and_range(1);
  LocalStore store;
  SpotStreetStats stats;
  const json index = write_spot_street(store, plo_turn_artifact(), request, dir.string(), true, 4, &stats);
  CHECK(index.at("street") == "TURN");
  CHECK(index.at("board") == "QsJh2h8d");
  CHECK(index.at("start").at("turn_actions") == "");
  const json& decisions = index.at("decisions");
  REQUIRE(decisions.size() >= 3);
  CHECK(stats.decisions == decisions.size());
  // The first decision is the street's own, and it alone gets the range.
  CHECK(decisions[0].at("line") == "");
  REQUIRE(decisions[0].at("files").size() == 2);
  CHECK(decisions[0].at("files")[0] == json{{"document", "next-actions"}, {"file", "000000.next-actions.json"}});
  CHECK(decisions[0].at("files")[1] == json{{"document", "range"}, {"file", "000000.range.json"}});
  CHECK(std::filesystem::exists(dir / "000000.range.json"));
  CHECK(stats.documents == decisions.size() + 1);
  for (std::size_t d = 1; d < decisions.size(); ++d) {
    REQUIRE(decisions[d].at("files").size() == 1);
    CHECK_FALSE(std::filesystem::exists(dir / spot_street_file(d, "range")));
    // A decision's document says it is the decision its line names.
    SpotOptions at;
    at.turn_actions = decisions[d].at("turn_actions").get<std::string>();
    CHECK(at.turn_actions == decisions[d].at("line").get<std::string>());
    const std::string written = street_check::file_bytes(dir / spot_street_file(d, "next-actions"));
    CHECK(json::parse(written) == spot_json(store, plo_turn_artifact(), at));
  }
  // Breadth first: the root's own actions come before anything under them.
  CHECK(decisions[1].at("line").get<std::string>().find('-') == std::string::npos);
  CHECK(decisions.back().at("line").get<std::string>().find('-') != std::string::npos);

  // A river of the same tree, named by the line that closes the turn and its
  // card: the street's own line starts empty again.
  const std::filesystem::path river_dir = street_dir("engine_street_index_river");
  request.start.turn_actions = "X-X";
  request.start.board = "Qs Jh 2h 8d 3c";
  const json river = write_spot_street(store, plo_turn_artifact(), request, river_dir.string(), true, 4);
  CHECK(river.at("street") == "RIVER");
  CHECK(river.at("board") == "QsJh2h8d3c");
  CHECK(river.at("decisions")[0].at("line") == "");
  CHECK(river.at("decisions")[0].at("turn_actions") == "X-X");
  CHECK(river.at("decisions")[1].at("river_actions") == river.at("decisions")[1].at("line"));
  std::filesystem::remove_all(dir);
  std::filesystem::remove_all(river_dir);
}

TEST_CASE("spot street: a street it cannot read whole is refused, and nothing is written") {
  const std::filesystem::path dir = street_dir("engine_street_refused");
  SpotStreetRequest request;
  request.documents = tree_and_range(60);

  // Not a street's first decision.
  request.start.turn_actions = "X";
  CHECK(contains(street_error(request, dir), "starts at a street's first decision"));
  CHECK(contains(street_error(request, dir), "--turn-actions"));
  // A line the tree does not have, in the single form's own words.
  request.start.turn_actions = "R9";
  SpotOptions single = request.start;
  CHECK(street_error(request, dir) == error_of(plo_turn_artifact(), single));
  CHECK(contains(street_error(request, dir), "no action 'R9'"));
  // A deal with no card named.
  request.start.turn_actions = "X-X";
  CHECK(contains(street_error(request, dir), "a card is dealt next"));
  // More decisions than the caller will take.
  request.start = SpotOptions{};
  request.max_decisions = 2;
  CHECK(contains(street_error(request, dir), "the turn has more than 2 decisions"));
  CHECK_FALSE(std::filesystem::exists(dir));
  // At the cap it is read.
  LocalStore store;
  SpotStreetRequest whole;
  whole.documents = tree_and_range(0);
  const std::size_t decisions =
      write_spot_street(store, plo_turn_artifact(), whole, dir.string(), true, 2).at("decisions").size();
  std::filesystem::remove_all(dir);
  whole.max_decisions = decisions;
  CHECK(street_error(whole, dir).empty());
  CHECK(std::filesystem::exists(dir / kSpotStreetIndex));
  whole.max_decisions = decisions - 1;
  CHECK(contains(street_error(whole, dir), "more than " + std::to_string(decisions - 1) + " decisions"));
  std::filesystem::remove_all(dir);
}

TEST_CASE("spot street: the documents file is held to the CLI's values and to plain names") {
  const std::vector<SpotStreetDocument> parsed = parse_spot_street_documents(json::parse(R"({"documents": [
      {"name": "next-actions", "response": "next-actions"},
      {"name": "solutions-200", "response": "plo", "limit": 200, "weight_from": 0.01},
      {"name": "players", "response": "players", "show_zero_action_combos": true},
      {"name": "range", "response": "range", "first": 60}]})"));
  REQUIRE(parsed.size() == 4);
  CHECK(parsed[0].options.response == SpotResponse::NextActions);
  CHECK(parsed[0].first == static_cast<std::size_t>(-1));
  CHECK(parsed[1].options.response == SpotResponse::Solution);
  CHECK(parsed[1].options.limit == 200);
  CHECK(parsed[1].options.weight_from == doctest::Approx(0.01));
  CHECK(parsed[2].options.show_zero_action_combos);
  CHECK(parsed[2].options.limit == SpotOptions{}.limit);
  CHECK(parsed[3].options.response == SpotResponse::Range);
  CHECK(parsed[3].first == 60);
  CHECK(spot_street_file(7, "solutions-200") == "000007.solutions-200.json");

  const auto refused = [](const std::string& text) {
    try {
      parse_spot_street_documents(json::parse(text));
    } catch (const std::runtime_error& e) {
      return std::string(e.what());
    }
    return std::string();
  };
  CHECK(contains(refused(R"([])"), "documents"));
  CHECK(contains(refused(R"({"documents": []})"), "at least one"));
  CHECK(contains(refused(R"({"documents": [{"name": "x", "response": "ev"}]})"), "response must be"));
  CHECK(contains(refused(R"({"documents": [{"response": "plo"}]})"), "name must be a plain word"));
  for (const char* name : {"../x", "a/b", "a\\b", ".hidden", "a.b", "C:x", ""}) {
    CAPTURE(name);
    CHECK(contains(refused(std::string(R"({"documents": [{"response": "plo", "name": ")") + name + "\"}]}"),
                   "name must be a plain word"));
  }
  CHECK(contains(refused(R"({"documents": [{"name": "a", "response": "plo"}, {"name": "a", "response": "range"}]})"),
                 "used twice"));
  CHECK(contains(refused(R"({"documents": [{"name": "a", "response": "plo", "first": -1}]})"), "first"));
  CHECK(contains(refused(R"({"documents": [{"name": "a", "response": "plo", "limit": 1.5}]})"), "limit"));
  CHECK(contains(refused(R"({"documents": [{"name": "a", "response": "plo", "turn_actions": "X"}]})"),
                 "unknown key 'turn_actions'"));
  CHECK(contains(refused(R"({"documents": [{"name": "a", "response": "plo"}, 7]})"), "document 1"));
}

TEST_CASE("spot street: the flag takes the street's line and a file, and nothing that shapes one request") {
  const auto parse = [](std::vector<const char*> argv) {
    argv.insert(argv.begin(), {"engine", "spot", "x.hta"});
    return parse_args(static_cast<int>(argv.size()), argv.data());
  };
  const CliArgs ok = parse({"--street", "docs.json", "--out-dir", "out", "--flop-actions", "X-X", "--board",
                            "Kh 9h 4c 2d", "--max-decisions", "400", "--threads", "8", "--compact"});
  REQUIRE(ok.valid);
  CHECK(ok.spot_street == "docs.json");
  CHECK(ok.out_dir == "out");
  CHECK(ok.spot.flop_actions == "X-X");
  CHECK(ok.spot.board == "Kh 9h 4c 2d");
  CHECK(ok.spot_max_decisions == 400);
  CHECK(ok.threads == 8);
  CHECK(ok.compact);
  CHECK(parse({"--street", "docs.json", "--out-dir", "out"}).valid);

  CHECK(contains(parse({"--street", "docs.json"}).error, "needs --out-dir"));
  const std::vector<std::vector<const char*>> one_request = {
      {"--response", "plo"}, {"--limit", "5"},        {"--weight-from", "0.01"},
      {"--show-zero-action-combos"}, {"--out", "x.json"}, {"--batch", "b.json"}};
  for (const std::vector<const char*>& extra : one_request) {
    std::vector<const char*> argv{"--street", "docs.json", "--out-dir", "out"};
    argv.insert(argv.end(), extra.begin(), extra.end());
    CAPTURE(extra[0]);
    CHECK(contains(parse(argv).error, "takes its documents from the file"));
  }
  CHECK(contains(parse({"--street", "docs.json", "--out-dir", "out", "--max-decisions", "x"}).error,
                 "--max-decisions takes a count"));
  // The two flags are the street's alone.
  CHECK(contains(parse({"--response", "plo", "--threads", "4"}).error, "go with --street"));
  CHECK(contains(parse({"--batch", "b.json", "--out-dir", "out", "--max-decisions", "4"}).error,
                 "go with --street"));
  // The other two forms are what they were.
  CHECK(parse({"--response", "plo", "--limit", "5"}).valid);
  CHECK(parse({"--batch", "b.json", "--out-dir", "out", "--compact"}).valid);
  CHECK(contains(parse({"--response", "plo", "--out-dir", "out"}).error, "--batch or --street"));
}
