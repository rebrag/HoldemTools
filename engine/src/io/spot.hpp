#pragma once
#include <cstddef>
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

// One document as a batch or a street writes it to a file: `text` and a
// newline, in text mode, which is byte for byte what the single form prints
// to stdout (on Windows that newline is CRLF either way).
void write_spot_document(const std::string& path, const std::string& text);

struct SpotWriteStats {
  std::size_t documents = 0;
  std::size_t bytes = 0;
};

// `engine spot --batch`: every request against one open artifact, each
// document written to `<out_dir>/<out>`. The first request that does not
// resolve throws, naming it, and nothing after it is written - the caller
// publishes all of a tree or none of it.
SpotWriteStats write_spot_batch(ArtifactStore& store, const std::string& artifact,
                                const std::vector<SpotBatchRequest>& requests,
                                const std::string& out_dir, bool compact);

// `engine spot --street`: ONE STREET of an artifact in one process and one
// opening of the file. A street is the decisions between two deals: from its
// first decision (the root, or the decision a dealt card leads to) through
// every action that neither ends the hand nor deals a card.
//
// The caller names the street by the line and board of its first decision,
// exactly as a single spot is addressed, and says which documents a decision
// gets. The engine walks the street itself, breadth first - a level's
// decisions in the order of their parents, each parent's in the order of its
// actions - and writes, for the decision at place N of that order,
// `<out_dir>/<N, six digits>.<document name>.json`, and last of all
// `<out_dir>/street.json`, the index: which decisions the street has, in that
// order, each with its line and its files.
//
// EVERY DOCUMENT IS BYTE FOR BYTE WHAT `--batch` WRITES FOR THE SAME REQUEST
// (tests/spot_street_check.hpp holds the two directories to each other), and
// neither a document's bytes nor the index's depend on the thread count:
// documents are answered across a pool, a task a document, each on its own
// copy of the view.
//
// It is what a worker reads a street through when its card is first dealt:
// the walk it replaces asked for a street one tree level at a time, a fresh
// process and a fresh opening of the artifact for each.

// One document every decision of the street gets (or only the first `first`
// of them, in the walk's order - the whole range is megabytes for Pot-Limit
// Omaha, and a street's first decisions are the ones opened most).
struct SpotStreetDocument {
  std::string name;     // the document's name in a file name: letters, digits, '_' and '-'
  SpotOptions options;  // response, limit, weight_from, show_zero_action_combos; no line
  std::size_t first = static_cast<std::size_t>(-1);
};

struct SpotStreetRequest {
  SpotOptions start;  // the lines and board of the street's first decision
  std::vector<SpotStreetDocument> documents;
  std::size_t max_decisions = 0;  // refuse a street of more (0 = any number)
};

struct SpotStreetStats {
  std::size_t decisions = 0;
  std::size_t documents = 0;
  std::size_t bytes = 0;
  double open_seconds = 0.0;       // opening the artifact, resolving the line, numbering a bucketed tree's decisions
  double walk_seconds = 0.0;       // finding the street's decisions
  double documents_seconds = 0.0;  // answering and writing them
  int threads = 0;
};

inline constexpr const char* kSpotStreetIndex = "street.json";

// The file a street writes a decision's document to.
std::string spot_street_file(std::size_t decision, const std::string& document);

// Parse a street file's JSON: {"documents": [{"name", "response": "next-actions"
// | "plo" | "players" | "range", "limit", "weight_from",
// "show_zero_action_combos", "first"}]}. `name` and `response` are required,
// names are distinct, and an unknown key is refused. Throws
// std::runtime_error naming the document.
std::vector<SpotStreetDocument> parse_spot_street_documents(const nlohmann::json& doc);

// Returns the index it wrote to `<out_dir>/street.json`: {"street": "FLOP" |
// "TURN" | "RIVER", "board", "start": {the lines and board asked}, "decisions":
// [{"line", "flop_actions", "turn_actions", "river_actions", "files":
// [{"document", "file"}]}]}. Throws std::runtime_error, before any file is
// written, for a line the tree does not have, one that does not stop at a
// street's first decision, and a street of more than `max_decisions`.
// `threads` is resolve_thread_count's (0 = one a hardware thread).
nlohmann::json write_spot_street(ArtifactStore& store, const std::string& artifact,
                                 const SpotStreetRequest& request, const std::string& out_dir,
                                 bool compact, int threads, SpotStreetStats* stats = nullptr);

// Parse a batch file's JSON: {"requests": [{"response": "next-actions" |
// "plo" | "players" | "range", "flop_actions", "turn_actions", "river_actions",
// "board", "limit", "weight_from", "show_zero_action_combos", "out"}]}, every
// key but `response` and `out` optional with the CLI's defaults. `out` is a
// plain file name - letters, digits, '.', '_' and '-', not starting with '.'
// - so a batch can write nowhere but its own directory. Throws
// std::runtime_error naming the request on anything else.
std::vector<SpotBatchRequest> parse_spot_batch(const nlohmann::json& doc);

}  // namespace engine
