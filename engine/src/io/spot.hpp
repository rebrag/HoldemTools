#pragma once
#include <string>

#include <nlohmann/json.hpp>

#include "io/artifact_store.hpp"

namespace engine {

// `engine spot`: ONE decision point of a heads-up artifact, as JSON in the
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
// Refuses (std::runtime_error) anything but a two-seat, per-hand export with
// real cards and per-hand EVs.
enum class SpotResponse {
  NextActions,  // GET  /v4/game-points/next-actions/   - the tree, no strategy
  Solution,     // POST /v4/solutions/plo/              - strategy and the top hands per action
  Players,      // POST /v4/solutions/plo/players/      - the range report per seat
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

}  // namespace engine
