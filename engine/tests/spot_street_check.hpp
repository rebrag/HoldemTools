#pragma once
// `engine spot --street` held to `engine spot --batch`, byte for byte.
//
// A worker publishes the bytes the engine writes, and it used to get a
// street's documents by asking `--batch` for them a tree level at a time. A
// street read in one process has to hand over exactly those files, or a
// solve published through one path would differ from the same solve
// published through the other.
//
// So this walks an artifact the way that worker does - from the tree
// documents alone: an action that neither ends the hand nor deals a card
// leads to the next decision of the street, breadth first - asks `--batch`
// for every document of every decision it finds, and then asks `--street`
// for the same street at one thread and at eight. The three directories must
// hold the same files with the same bytes, the two indexes must be the same
// bytes, and the index must list the decisions the walk found, in its order.
// Then it deals a card after a line that closes the street and does it again
// on the street below.
//
// Included by the test files that already build a spot artifact, so every
// kind there is - per-hand and bucketed, two seats and three, both games -
// is held to it.

#include <doctest/doctest.h>

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <string>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#include "io/artifact_store.hpp"
#include "io/spot.hpp"

namespace engine::street_check {

inline std::string file_bytes(const std::filesystem::path& path) {
  std::ifstream in(path, std::ios::binary);
  REQUIRE_MESSAGE(in.good(), "cannot read " << path.string());
  return std::string(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
}

inline std::size_t files_in(const std::filesystem::path& dir) {
  std::size_t n = 0;
  for (const auto& entry : std::filesystem::directory_iterator(dir)) n += entry.is_regular_file() ? 1 : 0;
  return n;
}

// The documents a worker asks a decision for, both games' at once: the tree,
// two strategy listings with a weight floor, the range report, and the whole
// range for the street's first two decisions only.
inline std::vector<SpotStreetDocument> documents() {
  std::vector<SpotStreetDocument> out(5);
  out[0].name = "next-actions";
  out[0].options.response = SpotResponse::NextActions;
  out[1].name = "solutions-200";
  out[1].options.response = SpotResponse::Solution;
  out[1].options.limit = 200;
  out[1].options.weight_from = 0.01;
  out[2].name = "solutions-7";
  out[2].options.response = SpotResponse::Solution;
  out[2].options.limit = 7;
  out[2].options.weight_from = 0.01;
  out[3].name = "players";
  out[3].options.response = SpotResponse::Players;
  out[4].name = "range";
  out[4].options.response = SpotResponse::Range;
  out[4].first = 2;
  return out;
}

struct Totals {
  std::size_t streets = 0;
  std::size_t decisions = 0;
  std::size_t documents = 0;
};

// One street from `start`, its first decision. Returns the lines that close
// it with a deal, as the options of the decision before the card.
inline std::vector<SpotOptions> check_street(ArtifactStore& store, const std::string& artifact,
                                             const SpotOptions& start, const std::filesystem::path& dir,
                                             bool compact, Totals& totals) {
  using nlohmann::json;
  SpotSession session(store, artifact);
  const auto tree = [&](SpotOptions at) {
    at.response = SpotResponse::NextActions;
    return session.answer(at);
  };
  const std::string street =
      tree(start).at("next_actions").at("game").at("current_street").at("type").get<std::string>();
  std::string SpotOptions::* const line = street == "FLOP"   ? &SpotOptions::flop_actions
                                          : street == "TURN" ? &SpotOptions::turn_actions
                                                             : &SpotOptions::river_actions;
  REQUIRE((start.*line).empty());

  // The worker's walk: a level at a time, from the tree documents.
  std::vector<SpotOptions> decisions, deals;
  std::vector<SpotOptions> level{start};
  while (!level.empty()) {
    std::vector<SpotOptions> next;
    for (const SpotOptions& where : level) {
      decisions.push_back(where);
      const json document = tree(where);  // kept: the loop below reads inside it
      for (const json& entry : document.at("next_actions").at("available_actions")) {
        const json& action = entry.at("action");
        if (action.at("is_hand_end").get<bool>()) continue;
        SpotOptions child = where;
        const std::string code = action.at("code").get<std::string>();
        child.*line = (where.*line).empty() ? code : where.*line + "-" + code;
        (action.at("next_street").get<bool>() ? deals : next).push_back(child);
      }
    }
    level = std::move(next);
  }

  const std::vector<SpotStreetDocument> asked = documents();
  std::vector<SpotBatchRequest> requests;
  for (std::size_t d = 0; d < decisions.size(); ++d) {
    for (const SpotStreetDocument& document : asked) {
      if (d >= document.first) continue;
      SpotBatchRequest request;
      request.options = decisions[d];
      request.options.response = document.options.response;
      request.options.limit = document.options.limit;
      request.options.weight_from = document.options.weight_from;
      request.out = spot_street_file(d, document.name);
      requests.push_back(std::move(request));
    }
  }
  std::filesystem::remove_all(dir);
  const std::filesystem::path batch_dir = dir / "batch";
  write_spot_batch(store, artifact, requests, batch_dir.string(), compact);

  SpotStreetRequest request;
  request.start = start;
  request.documents = asked;
  std::string first_index;
  for (int threads : {1, 8}) {
    CAPTURE(threads);
    const std::filesystem::path street_dir = dir / ("street-" + std::to_string(threads));
    SpotStreetStats stats;
    const json index =
        write_spot_street(store, artifact, request, street_dir.string(), compact, threads, &stats);
    CHECK(stats.decisions == decisions.size());
    CHECK(stats.documents == requests.size());
    CHECK(stats.threads == threads);

    // The index: the street, and the walk's decisions in the walk's order.
    CHECK(index.at("street") == street);
    REQUIRE(index.at("decisions").size() == decisions.size());
    for (std::size_t d = 0; d < decisions.size(); ++d) {
      const json& listed = index.at("decisions")[d];
      CHECK(listed.at("line") == decisions[d].*line);
      CHECK(listed.at("flop_actions") == decisions[d].flop_actions);
      CHECK(listed.at("turn_actions") == decisions[d].turn_actions);
      CHECK(listed.at("river_actions") == decisions[d].river_actions);
      std::size_t at = 0;
      for (const SpotStreetDocument& document : asked) {
        if (d >= document.first) continue;
        REQUIRE(at < listed.at("files").size());
        CHECK(listed.at("files")[at].at("document") == document.name);
        CHECK(listed.at("files")[at].at("file") == spot_street_file(d, document.name));
        ++at;
      }
      CHECK(listed.at("files").size() == at);
    }

    // The documents: the batch's files, and nothing else but the index.
    CHECK(files_in(street_dir) == requests.size() + 1);
    std::size_t bytes = 0;
    for (const SpotBatchRequest& r : requests) {
      const std::string batched = file_bytes(batch_dir / r.out);
      const std::string streeted = file_bytes(street_dir / r.out);
      REQUIRE_FALSE(batched.empty());
      CHECK_MESSAGE(batched == streeted, r.out << " differs between --batch and --street");
      bytes += streeted.size();
    }
    CHECK(bytes > 0);
    const std::string index_bytes = file_bytes(street_dir / kSpotStreetIndex);
    CHECK(json::parse(index_bytes) == index);
    if (threads == 1) first_index = index_bytes;
    else CHECK(index_bytes == first_index);
  }
  totals.streets += 1;
  totals.decisions += decisions.size();
  totals.documents += requests.size();
  std::filesystem::remove_all(dir);
  return deals;
}

// Every street from the root down, dealing after the first line that closes
// each: the first `per_deal` of `cards` that are not on the board yet (all
// of them by default, so the root street and one street per card on each
// street below; with 1, a single line of streets down to the river). `name`
// keeps this artifact's scratch directory apart.
inline Totals check_streets(ArtifactStore& store, const std::string& artifact, const std::string& name,
                            const std::vector<std::string>& cards = {"3c", "Ad"},
                            std::size_t per_deal = static_cast<std::size_t>(-1)) {
  const std::filesystem::path dir = std::filesystem::temp_directory_path() / ("engine_street_" + name);
  Totals totals;
  std::vector<SpotOptions> starts{SpotOptions{}};
  bool compact = true;
  for (std::size_t at = 0; at < starts.size(); ++at) {
    const SpotOptions start = starts[at];
    CAPTURE(start.flop_actions);
    CAPTURE(start.turn_actions);
    CAPTURE(start.board);
    const std::vector<SpotOptions> deals = check_street(store, artifact, start, dir, compact, totals);
    compact = !compact;  // both ways of writing a document get held
    if (deals.empty()) continue;
    // The board at the deal, from the tree document of the street just read.
    SpotSession session(store, artifact);
    SpotOptions ask = start;
    ask.response = SpotResponse::NextActions;
    const std::string board =
        session.answer(ask).at("next_actions").at("game").at("board").get<std::string>();
    std::size_t dealt = 0;
    for (const std::string& card : cards) {
      if (dealt >= per_deal || board.find(card) != std::string::npos) continue;
      SpotOptions below = deals.front();
      below.board = board + card;
      starts.push_back(below);
      ++dealt;
    }
  }
  return totals;
}

}  // namespace engine::street_check
