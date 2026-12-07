#pragma once
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

#include "io/dump_fields.hpp"
#include "io/spot.hpp"

namespace engine {

struct CliArgs {
  std::string subcommand;                 // solve | dry-run | plan | dump-json | dump-streets | spot | version
  std::string input_path;                 // config (solve/dry-run/plan) or artifact (dump-json, spot)
  double time_budget_s = 0.0;             // plan --time-budget-seconds
  double target_pct = 0.0;                // plan --target-pct
  int threads = 0;                        // plan / dump-streets --threads (0 = the config's / all)
  std::optional<std::uint32_t> node;      // dump-json --node
  std::optional<int> runouts;             // dump-json --runouts (sampled chance fan-out)
  bool meta_only = false;                 // dump-json --meta-only
  bool compact = false;                   // dump-json / spot --compact (no pretty-print)
  DumpFields fields = DumpFields::kFull;  // dump-json --fields
  std::optional<std::string> out_path;    // dump-json / spot --out (write to file, not stdout)
  std::string out_dir;                    // dump-streets / spot --batch --out-dir
  std::optional<std::string> through;     // dump-streets --through flop|turn
  std::vector<std::string> seeds;         // dump-streets --seed (repeatable)
  bool equity = false;                    // dump-streets --equity
  SpotOptions spot;                       // spot: the line, the response and its limits
  bool spot_response_given = false;       // spot --response is required (one request)
  std::string spot_batch;                 // spot --batch <requests.json> (with --out-dir)
  bool valid = false;
  std::string error;
};

CliArgs parse_args(int argc, const char* const* argv);
const char* usage();

}  // namespace engine
