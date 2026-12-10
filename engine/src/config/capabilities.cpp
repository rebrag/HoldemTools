#include "config/capabilities.hpp"

#include <algorithm>
#include <cstddef>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "game/types.hpp"
#include "io/artifact_format.hpp"
#include "util/build_info.hpp"

namespace engine {

namespace {

using nlohmann::json;

json seat_range(int lo, int hi) {
  json seats = json::array();
  for (int n = lo; n <= hi; ++n) seats.push_back(n);
  return seats;
}

json string_array(const std::vector<std::string>& values) {
  json out = json::array();
  for (const std::string& v : values) out.push_back(v);
  return out;
}

}  // namespace

const std::vector<std::string>& known_games() {
  static const std::vector<std::string> games = {"nlhe", "nlhe_preflop", "plo", "kuhn",
                                                 "leduc"};
  return games;
}

const std::vector<std::string>& street_sizing_keys() {
  // `bets` / `raises` / `add_allin` at the street level are the legacy shape
  // (one list for both seats); `ip` / `oop` are the split one.
  static const std::vector<std::string> keys = {
      "ip",          "oop",        "bets",                    "raises",
      "add_allin",   "allin_threshold", "max_raises", "add_allin_max_pot_ratio",
      "merge_similar_pct"};
  return keys;
}

const std::vector<std::string>& oop_sizing_keys() {
  static const std::vector<std::string> keys = {"bets", "donks", "raises", "no_3bet",
                                                "add_allin"};
  return keys;
}

const std::vector<std::string>& ip_sizing_keys() {
  static const std::vector<std::string> keys = {"bets", "raises", "no_3bet", "add_allin"};
  return keys;
}

const std::vector<std::string>& preflop_aggressors() {
  static const std::vector<std::string> values = {"none", "ip", "oop"};
  return values;
}

bool contains(const std::vector<std::string>& set, std::string_view value) {
  return std::find(set.begin(), set.end(), value) != set.end();
}

std::string starting_street_for(std::size_t cards) {
  if (cards == 3) return "flop";
  if (cards == 4) return "turn";
  if (cards == 5) return "river";
  return "";
}

std::vector<std::string> core_starting_streets(const json& game, const std::string& core) {
  const json& entry = game.at("cores").at(core);
  const json& list = entry.contains("starting_streets") ? entry.at("starting_streets")
                                                         : game.at("starting_streets");
  std::vector<std::string> out;
  for (const json& v : list) out.push_back(v.get<std::string>());
  return out;
}

json capabilities() {
  json doc;
  doc["schema"] = kCapabilitiesSchema;
  doc["engine"] = {{"version", kSolverVersion},
                   {"build", engine_build_id()},
                   {"artifact_format", artifact::kFormatVersion}};

  json games = json::object();

  // Postflop NLHE. The seat count picks the core: the vectorized showdown is
  // exact at two and three seats and has no form past that, while the sampled
  // core deals concrete cards and runs at any count.
  games["nlhe"] = {
      {"cores",
       {{"vectorized", {{"seats", seat_range(2, 3)}}},
        {"sampled", {{"seats", seat_range(2, kMaxSeats)}}}}},
      {"starting_streets", json::array({"flop", "turn", "river"})},
      {"tree_options",
       {{"street", string_array(street_sizing_keys())},
        {"oop", string_array(oop_sizing_keys())},
        {"ip", string_array(ip_sizing_keys())},
        {"preflop_aggressor", string_array(preflop_aggressors())}}},
  };

  // Multiway preflop: a jam-or-fold tree with the board averaged inside the
  // showdown, so there is no street to start on but preflop.
  games["nlhe_preflop"] = {
      {"cores",
       {{"vectorized", {{"seats", seat_range(2, kMaxSeats)}}},
        {"sampled", {{"seats", seat_range(2, kMaxSeats)}}}}},
      {"starting_streets", json::array({"preflop"})},
      {"tree_options", {{"action_set", json::array({"jam_fold"})}}},
  };

  // Pot-Limit Omaha. Heads-up everywhere, and two to kMaxPloSeats players on
  // a flop, which is the sampled core's. A turn or a river on the vectorized core,
  // exact (every four-card hand its own row, under every river card); a flop
  // on the sampled core only, over hand classes or buckets with the pinned
  // hero, since 1,176 runouts of the same per-hand state is terabytes on the
  // exact one. The two cores start on different streets, so the sampled core
  // names its own `starting_streets` (see capabilities.hpp): a reader that
  // does not know that key reads the game's list, which stays true of the
  // core that does not name one - the vectorized core, the one the solve
  // queue runs. The tree is the hold'em postflop builder with a pot-limit
  // cap, so it reads the same sizing keys.
  games["plo"] = {
      {"cores",
       {{"vectorized", {{"seats", seat_range(2, 2)}}},
        {"sampled",
         {{"seats", seat_range(2, kMaxPloSeats)}, {"starting_streets", json::array({"flop"})}}}}},
      {"starting_streets", json::array({"turn", "river"})},
      {"tree_options",
       {{"street", string_array(street_sizing_keys())},
        {"oop", string_array(oop_sizing_keys())},
        {"ip", string_array(ip_sizing_keys())},
        {"preflop_aggressor", string_array(preflop_aggressors())}}},
  };

  // The toy games the convergence tests run on: fixed two-seat trees with
  // nothing to configure.
  for (const char* toy : {"kuhn", "leduc"}) {
    games[toy] = {
        {"cores",
         {{"vectorized", {{"seats", seat_range(2, 2)}}},
          {"sampled", {{"seats", seat_range(2, 2)}}}}},
        {"starting_streets", json::array()},
        {"tree_options", json::object()},
    };
  }

  doc["games"] = std::move(games);

  // `engine spot` reads a decision of an artifact with this many seats
  // (io/spot.cpp). It is the reader's limit, not a core's: a worker that
  // publishes a solve as spot documents needs both to hold the seat count.
  doc["spot"] = {{"seats", seat_range(2, kMaxSeats)}};
  return doc;
}

}  // namespace engine
