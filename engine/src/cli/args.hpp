#pragma once
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

#include "io/dump_fields.hpp"
#include "io/spot.hpp"

namespace engine {

struct CliArgs {
  std::string subcommand;                 // solve | dry-run | plan | rate | dump-json | dump-streets | spot | version
  std::string input_path;                 // config (solve/dry-run/plan/rate) or artifact (dump-json, spot)
  double time_budget_s = 0.0;             // plan --time-budget-seconds
  double target_pct = 0.0;                // plan --target-pct
  int threads = 0;                        // plan / dump-streets / spot --street --threads (0 = the config's / all)
  std::optional<std::uint32_t> node;      // dump-json --node
  std::optional<int> runouts;             // dump-json --runouts (sampled chance fan-out)
  bool meta_only = false;                 // dump-json --meta-only
  bool compact = false;                   // dump-json / spot --compact (no pretty-print)
  DumpFields fields = DumpFields::kFull;  // dump-json --fields
  std::optional<std::string> out_path;    // dump-json / spot --out (write to file, not stdout)
  std::string out_dir;                    // dump-streets / spot --batch / spot --street --out-dir
  std::optional<std::string> through;     // dump-streets --through flop|turn
  std::vector<std::string> seeds;         // dump-streets --seed (repeatable)
  bool equity = false;                    // dump-streets --equity
  SpotOptions spot;                       // spot: the line, the response and its limits
  bool spot_response_given = false;       // spot --response is required (one request)
  std::string spot_batch;                 // spot --batch <requests.json> (with --out-dir)
  std::string spot_street;                // spot --street <documents.json> (with --out-dir)
  std::size_t spot_max_decisions = 0;     // spot --street --max-decisions (0 = any number)
  // rate: a trained best response against a checkpointed sampled solve.
  std::string rate_checkpoint;            // --checkpoint (default: the config's own)
  std::string rate_responder;             // --responder <config.json>: its algorithm.sampled
  std::vector<std::uint64_t> rate_deals;  // --deals N[,N...]: responder deals at each rating
  std::uint64_t rate_ev_deals = 0;        // --ev-deals (0 = sized from the tree)
  std::optional<std::uint64_t> rate_seed; // --seed: the responder's training stream
  std::uint32_t rate_batch = 0;           // --batch (0 = the responder config's)
  std::uint32_t rate_lanes = 0;           // --lanes (0 = the responder config's)
  double rate_max_seconds = 0.0;          // --max-seconds of responder training (0 = none)
  double rate_memory_limit_gb = 0.0;      // --memory-limit-gb (0 = twice the config's)
  bool rate_exact = false;                // --exact: the exact best response beside it
  bool rate_cold = false;                 // --cold: start the responder from nothing
  bool valid = false;
  std::string error;
};

CliArgs parse_args(int argc, const char* const* argv);
const char* usage();

}  // namespace engine
