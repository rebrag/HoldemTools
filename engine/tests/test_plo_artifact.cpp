#include <doctest/doctest.h>

#include <cmath>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "cards/plo_hands.hpp"
#include "config/schema.hpp"
#include "game/plo_river.hpp"
#include "io/artifact_format.hpp"
#include "io/artifact_reader.hpp"
#include "io/artifact_store.hpp"
#include "io/artifact_writer.hpp"
#include "io/dump_json.hpp"
#include "solver/best_response.hpp"
#include "solver/cfr.hpp"

// A PLO solve from a config, through the artifact and back. PLO is the one
// game written as format 2 (32-bit hand-dictionary ids), so this is the
// writer and the C++ reader agreeing on that format; the C# reader is held to
// the same file shape by backend/Tests/EnginePloArtifactReaderTests.cs.

using namespace engine;
using nlohmann::json;

namespace {

// Small on purpose (a few dozen hands a side), and with low-card hands in it:
// their canonical indices are far past 65,535, which is the whole reason for
// the wider ids.
const char* kConfig = R"({
  "schema": 1,
  "game": "plo",
  "board": "Ah Kd 7c 4s 2d",
  "pot": 100,
  "chip_scale": 100,
  "players": [
    {"seat": "OOP", "stack": 300, "range": "AAQQ, 7766:xxyy, 5533:xxyy"},
    {"seat": "IP", "stack": 300, "range": "KKJJ:xxyy, QJT9:xxyy, A553:xxyy"}
  ],
  "bet_sizing": {"river": {"bets": [50], "raises": [100], "allin_threshold": 0.9, "max_raises": 1}},
  "budget": {"iterations": 300, "checkpoint_every": 100}
})";

}  // namespace

TEST_CASE("a PLO artifact is format 2 and reads back hand for hand") {
  const SolveConfig config = parse_config(json::parse(kConfig));
  REQUIRE(config.game == "plo");
  const PloPostflopGame game(config);
  // Built the way `engine solve` builds it, recalc schedule and all.
  CfrSolver solver(game, config.update, 1, config.recalc, config.sampling, config.qre);
  solver.run(300);
  const BrResult br = compute_best_response(game, solver);
  double sum = 0.0;
  for (double ev : br.ev) sum += ev;
  CHECK(std::abs(sum - static_cast<double>(config.pot)) < 1e-3);

  SolveStats stats;
  stats.iterations = solver.iteration();
  stats.nashconv = br.nashconv();
  stats.ev_chips = br.ev;

  const std::string path =
      (std::filesystem::temp_directory_path() / "engine_plo_artifact.hta").string();
  LocalStore store;
  write_artifact(store, path, game, solver, config, stats);

  ArtifactReader reader(store, path);
  CHECK(reader.format_version() == artifact::kFormatVersion);
  CHECK(reader.format_version() == 2u);
  const json& meta = reader.metadata();
  CHECK(meta.at("format_version") == 2);
  CHECK(meta.at("game") == "plo");
  CHECK(meta.at("hand_universe") == "plo_hands_270725");
  CHECK(meta.at("per_hand_ev") == true);
  // No 169-class rollup: there is no such grid for four cards.
  CHECK((reader.flags() & artifact::kFlagRollups) == 0u);

  // The dictionaries are the game's, id for id, at four bytes an id.
  REQUIRE(reader.hand_dicts().size() == 2);
  bool wide = false;
  for (int s = 0; s < 2; ++s) {
    const std::vector<std::uint32_t>& dict = reader.hand_dicts()[static_cast<std::size_t>(s)];
    CHECK(dict == game.hand_dictionary(s));
    for (std::uint32_t id : dict) wide = wide || id > 0xFFFFu;
    const json& section = meta.at("sections").at("hand_dicts")[static_cast<std::size_t>(s)];
    CHECK(section.at("count").get<std::size_t>() == dict.size());
    CHECK(section.at("length").get<std::size_t>() == 4 + 4 * dict.size());
  }
  // Otherwise this file would not have needed the new format at all.
  CHECK(wide);

  // Strategies survive the u8 quantization; a dictionary position is a
  // solver hand index.
  std::vector<float> sigma;
  int rows = 0;
  for (std::uint32_t id : reader.decision_node_ids()) {
    const ArtifactNodeData data = reader.read_node(id);
    CHECK_FALSE(data.has_rollup);
    solver.average_strategy(id, sigma);
    const std::size_t actions = data.num_actions;
    const ArtifactSeatData& actor = data.seats[data.actor];
    for (std::size_t i = 0; i < actor.idx.size(); ++i) {
      for (std::size_t k = 0; k < actions; ++k) {
        CHECK(std::abs(data.strategy[i * actions + k] - sigma[actor.idx[i] * actions + k]) < 0.02f);
      }
      CHECK(std::isfinite(actor.ev[i]));
      ++rows;
    }
  }
  CHECK(rows > 0);

  // dump-json names a hand by its four cards.
  const json dump = dump_artifact_json(store, path, std::nullopt);
  const json& names = dump.at("hand_dicts")[0];
  const std::vector<std::uint32_t>& dict = reader.hand_dicts()[0];
  REQUIRE(names.size() == dict.size());
  for (std::size_t i = 0; i < dict.size(); ++i) {
    CHECK(names[i].get<std::string>() == plo_hand_to_string(static_cast<int>(dict[i])));
  }
  const json& root = dump.at("nodes").at("0").at("data");
  CHECK_FALSE(root.contains("rollup_169"));
  const json& hands = root.at("seats")[0].at("hands");
  REQUIRE(!hands.empty());
  CHECK(hands[0].at("hand").get<std::string>().size() == 8);
  CHECK(hands[0].contains("ev"));
}
