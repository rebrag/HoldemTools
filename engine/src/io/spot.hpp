#pragma once
#include <memory>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "io/artifact_store.hpp"

namespace engine {

// `engine spot`: ONE decision point of an artifact of two to nine seats, as JSON in the
// shape GTO Wizard's API serves a spot in (docs/reference/gtowizard-api/ in
// the monorepo holds captured samples; engine/README.md lists field by field
// what is the same, what is ours and what is left out).
//
// It exists because a PLO node cannot be shipped whole: a full-range river
// holds up to 178,365 hands a seat, so whatever serves a browser has to
// select and aggregate first. This is that selection, done where the
// artifact is. It is also the shape a client written against their API
// already reads.
//
// A spot is addressed the way they address one: by its LINE, one dash-joined
// string of action codes per street (`X-R0.5-C`), never by a node id. The
// line resolves against the node table alone, so the bootstrap is the
// ArtifactReader's and a strategy response then costs exactly one blob read.
// `next_actions` reads no blob at all.
//
// Action codes: `F` fold, `X` check, `C` call, `R<size>` a bet or raise TO
// that street total, in display units (chips / metadata.chip_scale, which is
// big blinds for a tree built in big blinds). `RAI` is accepted on input for
// the all-in size.
//
// Refuses (std::runtime_error) an artifact without real cards, seat labels
// and per-seat stacks. Past two seats the documents carry a player per seat
// (OOP, MP, IP by acting order); what a third seat changes is in
// engine/README.md.
enum class SpotResponse {
  NextActions,  // GET  /v4/game-points/next-actions/   - the tree, no strategy
  Solution,     // POST /v4/solutions/plo/              - strategy and the top hands per action
  Players,      // POST /v4/solutions/plo/players/      - the range report per seat
  // OURS, no counterpart of theirs: the acting seat's whole range in columns
  // (every hand, its weight, each action's frequency and EV, and what the hand
  // is on the board), which is what a page evaluates a hand search over. Their
  // server evaluates `filter_query` per request; a published solve of ours has
  // no artifact left to ask, so the page is sent the range once and filters it.
  Range,
};

struct SpotOptions {
  SpotResponse response = SpotResponse::NextActions;
  // One line per street. A street before the artifact's root street must be
  // empty: nothing in the file is addressed by it.
  std::string flop_actions;
  std::string turn_actions;
  std::string river_actions;
  // The whole board at the spot. Only needed to cross a deal, where it names
  // the card; the root board is the artifact's own.
  std::string board;
  // Solution only, named as their request names them.
  int limit = 200;                       // hand rows per action
  double weight_from = 0.0;              // drop hands whose weight at the node is below this
  bool show_zero_action_combos = false;  // also list hands that never take the action
};

nlohmann::json spot_json(ArtifactStore& store, const std::string& path, const SpotOptions& options);

// Many spots of ONE artifact in one process (`engine spot --batch`): the
// file is opened and its metadata and node table read once, and every answer
// is exactly what spot_json returns for the same options - the worker
// publishes these bytes as they are, so the two may never differ. A request
// that does not resolve throws as spot_json does and leaves the session
// usable.
class SpotSession {
 public:
  SpotSession(ArtifactStore& store, const std::string& path);
  ~SpotSession();
  SpotSession(const SpotSession&) = delete;
  SpotSession& operator=(const SpotSession&) = delete;
  nlohmann::json answer(const SpotOptions& options);

 private:
  struct Impl;
  std::unique_ptr<Impl> impl_;
};

// One request of a batch file: the options, and the file name (inside the
// batch's output directory) its document is written to.
struct SpotBatchRequest {
  SpotOptions options;
  std::string out;
};

// Parse a batch file's JSON: {"requests": [{"response": "next-actions" |
// "plo" | "players" | "range", "flop_actions", "turn_actions", "river_actions",
// "board", "limit", "weight_from", "show_zero_action_combos", "out"}]}, every
// key but `response` and `out` optional with the CLI's defaults. `out` is a
// plain file name - letters, digits, '.', '_' and '-', not starting with '.'
// - so a batch can write nowhere but its own directory. Throws
// std::runtime_error naming the request on anything else.
std::vector<SpotBatchRequest> parse_spot_batch(const nlohmann::json& doc);

}  // namespace engine
