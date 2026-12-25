#include "cli/args.hpp"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstdlib>
#include <string>

namespace engine {

const char* usage() {
  return "usage:\n"
         "  engine solve <config.json>      solve and write the artifact from output.path\n"
         "  engine dry-run <config.json>    print the memory estimate and exit\n"
         "  engine plan <config.json> [--time-budget-seconds N] [--target-pct X] [--threads T]\n"
         "                                  JSON on stdout: tree size, per-core memory and predicted\n"
         "                                  rate, and the recommended core/abstraction/batch for the\n"
         "                                  budget (no solving, no clustering)\n"
         "  engine rate <config.json> [--checkpoint <file.htck>] [--deals N[,N...]] [--max-seconds S]\n"
         "                   [--ev-deals N] [--seed S] [--batch B] [--lanes L] [--responder <config.json>]\n"
         "                   [--cold] [--exact] [--threads T] [--memory-limit-gb G] [--out <path>]\n"
         "                                  a TRAINED best response against a checkpointed sampled solve:\n"
         "                                  every seat trains alone against the others' average strategy,\n"
         "                                  and the summed gain, measured on fresh deals, is a LOWER BOUND\n"
         "                                  on the solve's nashconv within the responder's row layout -\n"
         "                                  the rating for trees with no exact best response. --deals are\n"
         "                                  the responder deal counts to rate at (a curve, never a point).\n"
         "                                  The responder starts as the solve itself and trains on from\n"
         "                                  there; --cold starts it from nothing, and so does --responder,\n"
         "                                  which takes another config's algorithm.sampled as its row\n"
         "                                  layout. --exact prints the exact figure where the game has\n"
         "                                  one. JSON on stdout or --out, progress on stderr\n"
         "  engine dump-json <file.hta> [--node <id>] [--runouts <n>] [--meta-only]\n"
         "                   [--compact] [--fields full|detail|gate|rollup] [--out <path>]\n"
         "                                  dump an artifact as JSON (stdout, or --out file);\n"
         "                                  --compact skips pretty-printing; --fields trims\n"
         "                                  per-hand data: detail = actor hands with EVs,\n"
         "                                  gate = actor strategies only, both dropping\n"
         "                                  hand_dicts, rollups, and non-actor seats\n"
         "  engine dump-streets <file.hta> --out-dir <dir> (--through flop|turn | --seed <id>...)\n"
         "                   [--equity] [--threads N]\n"
         "                                  one JSON document per street (a seed node and everything\n"
         "                                  below it before the next deal) plus streets.json; seeds are\n"
         "                                  Pio colon ids (r:0:c:b30:c:Th); --equity adds per-hand\n"
         "                                  equity and matchups for both seats at every decision\n"
         "  engine spot <file.hta> --response next-actions|plo|players|range\n"
         "                   [--flop-actions L] [--turn-actions L] [--river-actions L] [--board CARDS]\n"
         "                   [--limit N] [--weight-from W] [--show-zero-action-combos]\n"
         "                   [--compact] [--out <path>]\n"
         "                                  one decision of an artifact (2-9 seats) in GTO Wizard's response\n"
         "                                  shapes: next-actions = the tree there, plo = strategy and the\n"
         "                                  top --limit hands per action, players = the range report;\n"
         "                                  range (ours) = the acting seat's whole range in columns, with\n"
         "                                  what each hand is on the board, for a page's hand search. A\n"
         "                                  line is dash-joined codes per street: F fold, X check, C call,\n"
         "                                  R<size> bet or raise to that street total (X-R0.5-C); --board\n"
         "                                  names the cards when the line crosses a deal\n"
         "  engine spot <file.hta> --batch <requests.json> --out-dir <dir> [--compact]\n"
         "                                  many decisions of one artifact in one process: each request\n"
         "                                  ({\"requests\": [{\"response\", the lines, \"board\", \"limit\",\n"
         "                                  \"weight_from\", \"out\"}]}) writes <dir>/<out> with exactly\n"
         "                                  the bytes the single form prints\n"
         "  engine spot <file.hta> --street <documents.json> --out-dir <dir>\n"
         "                   [--flop-actions L] [--turn-actions L] [--river-actions L] [--board CARDS]\n"
         "                   [--max-decisions N] [--threads N] [--compact]\n"
         "                                  one STREET of an artifact in one process: the lines and board\n"
         "                                  name the street's first decision (the root, or the decision a\n"
         "                                  dealt card leads to), the engine walks the street's decisions\n"
         "                                  itself, and each gets the documents the file lists\n"
         "                                  ({\"documents\": [{\"name\", \"response\", \"limit\",\n"
         "                                  \"weight_from\", \"first\"}]}), written to\n"
         "                                  <dir>/<decision>.<name>.json with exactly the bytes --batch\n"
         "                                  writes, whatever --threads is; <dir>/street.json lists the\n"
         "                                  decisions and their files\n"
         "  engine capabilities             JSON on stdout: what this build can solve - per game, the\n"
         "                                  seat counts each core takes, the streets a tree may start\n"
         "                                  on and the tree options it reads\n"
         "  engine version                  print engine and artifact format versions\n";
}

CliArgs parse_args(int argc, const char* const* argv) {
  CliArgs args;
  if (argc < 2) {
    args.error = "missing subcommand";
    return args;
  }
  args.subcommand = argv[1];
  if (args.subcommand == "version" || args.subcommand == "capabilities") {
    if (argc > 2) {
      args.error = args.subcommand + " takes no arguments";
      return args;
    }
    args.valid = true;
    return args;
  }
  if (args.subcommand != "solve" && args.subcommand != "dry-run" &&
      args.subcommand != "dump-json" && args.subcommand != "plan" &&
      args.subcommand != "dump-streets" && args.subcommand != "spot" &&
      args.subcommand != "rate") {
    args.error = "unknown subcommand '" + args.subcommand + "'";
    return args;
  }
  if (argc < 3) {
    args.error = args.subcommand + " needs an input path";
    return args;
  }
  args.input_path = argv[2];
  const bool spot = args.subcommand == "spot";
  const bool rate = args.subcommand == "rate";
  bool spot_max_decisions_given = false, spot_threads_given = false;
  for (int i = 3; i < argc; ++i) {
    const std::string flag = argv[i];
    if (flag == "--node" && i + 1 < argc && args.subcommand == "dump-json") {
      args.node = static_cast<std::uint32_t>(std::strtoul(argv[++i], nullptr, 10));
    } else if (flag == "--runouts" && i + 1 < argc && args.subcommand == "dump-json") {
      args.runouts = static_cast<int>(std::strtol(argv[++i], nullptr, 10));
    } else if (flag == "--meta-only" && args.subcommand == "dump-json") {
      args.meta_only = true;
    } else if (flag == "--compact" && (args.subcommand == "dump-json" || spot)) {
      args.compact = true;
    } else if (flag == "--fields" && i + 1 < argc && args.subcommand == "dump-json") {
      const std::string value = argv[++i];
      if (value == "full") args.fields = DumpFields::kFull;
      else if (value == "detail") args.fields = DumpFields::kDetail;
      else if (value == "gate") args.fields = DumpFields::kGate;
      else if (value == "rollup") args.fields = DumpFields::kRollup;
      else {
        args.error = "--fields must be full, detail, gate, or rollup (got '" + value + "')";
        return args;
      }
    } else if (flag == "--out" && i + 1 < argc &&
               (args.subcommand == "dump-json" || spot || rate)) {
      args.out_path = argv[++i];
    } else if (flag == "--response" && i + 1 < argc && spot) {
      const std::string value = argv[++i];
      if (value == "next-actions") args.spot.response = SpotResponse::NextActions;
      else if (value == "plo") args.spot.response = SpotResponse::Solution;
      else if (value == "players") args.spot.response = SpotResponse::Players;
      else if (value == "range") args.spot.response = SpotResponse::Range;
      else {
        args.error = "--response must be next-actions, plo, players, or range (got '" + value + "')";
        return args;
      }
      args.spot_response_given = true;
    } else if (flag == "--flop-actions" && i + 1 < argc && spot) {
      args.spot.flop_actions = argv[++i];
    } else if (flag == "--turn-actions" && i + 1 < argc && spot) {
      args.spot.turn_actions = argv[++i];
    } else if (flag == "--river-actions" && i + 1 < argc && spot) {
      args.spot.river_actions = argv[++i];
    } else if (flag == "--board" && i + 1 < argc && spot) {
      args.spot.board = argv[++i];
    } else if (flag == "--limit" && i + 1 < argc && spot) {
      args.spot.limit = static_cast<int>(std::strtol(argv[++i], nullptr, 10));
      if (args.spot.limit < 0) {
        args.error = "--limit must not be negative";
        return args;
      }
    } else if (flag == "--weight-from" && i + 1 < argc && spot) {
      args.spot.weight_from = std::strtod(argv[++i], nullptr);
    } else if (flag == "--show-zero-action-combos" && spot) {
      args.spot.show_zero_action_combos = true;
    } else if (flag == "--time-budget-seconds" && i + 1 < argc && args.subcommand == "plan") {
      args.time_budget_s = std::strtod(argv[++i], nullptr);
    } else if (flag == "--target-pct" && i + 1 < argc && args.subcommand == "plan") {
      args.target_pct = std::strtod(argv[++i], nullptr);
    } else if (flag == "--out-dir" && i + 1 < argc && (args.subcommand == "dump-streets" || spot)) {
      args.out_dir = argv[++i];
    } else if (flag == "--batch" && i + 1 < argc && spot) {
      args.spot_batch = argv[++i];
    } else if (flag == "--street" && i + 1 < argc && spot) {
      args.spot_street = argv[++i];
    } else if (flag == "--max-decisions" && i + 1 < argc && spot) {
      const std::string value = argv[++i];
      char* end = nullptr;
      const unsigned long long count = std::strtoull(value.c_str(), &end, 10);
      if (value.empty() || end == nullptr || *end != '\0' || value[0] == '-' || count > 100000000ull) {
        args.error = "--max-decisions takes a count (got '" + value + "')";
        return args;
      }
      args.spot_max_decisions = static_cast<std::size_t>(count);
      spot_max_decisions_given = true;
    } else if (flag == "--through" && i + 1 < argc && args.subcommand == "dump-streets") {
      args.through = argv[++i];
      if (*args.through != "flop" && *args.through != "turn") {
        args.error = "--through must be flop or turn (got '" + *args.through + "')";
        return args;
      }
    } else if (flag == "--seed" && i + 1 < argc && args.subcommand == "dump-streets") {
      args.seeds.push_back(argv[++i]);
    } else if (flag == "--equity" && args.subcommand == "dump-streets") {
      args.equity = true;
    } else if (flag == "--threads" && i + 1 < argc &&
               (args.subcommand == "plan" || args.subcommand == "dump-streets" || rate || spot)) {
      args.threads = static_cast<int>(std::strtol(argv[++i], nullptr, 10));
      spot_threads_given = spot;
    } else if (flag == "--checkpoint" && i + 1 < argc && rate) {
      args.rate_checkpoint = argv[++i];
    } else if (flag == "--responder" && i + 1 < argc && rate) {
      args.rate_responder = argv[++i];
    } else if (flag == "--deals" && i + 1 < argc && rate) {
      // Ascending totals, comma-separated: the responder is rated at each.
      const std::string list = argv[++i];
      std::size_t pos = 0;
      while (pos <= list.size()) {
        const std::size_t comma = std::min(list.find(',', pos), list.size());
        const std::string item = list.substr(pos, comma - pos);
        char* end = nullptr;
        const unsigned long long value = std::strtoull(item.c_str(), &end, 10);
        if (item.empty() || end == nullptr || *end != '\0' || value == 0 ||
            (!args.rate_deals.empty() && value <= args.rate_deals.back())) {
          args.error = "--deals takes ascending positive deal counts, comma-separated (got '" +
                       list + "')";
          return args;
        }
        args.rate_deals.push_back(value);
        pos = comma + 1;
      }
    } else if (flag == "--ev-deals" && i + 1 < argc && rate) {
      args.rate_ev_deals = std::strtoull(argv[++i], nullptr, 10);
    } else if (flag == "--seed" && i + 1 < argc && rate) {
      args.rate_seed = std::strtoull(argv[++i], nullptr, 10);
    } else if (flag == "--batch" && i + 1 < argc && rate) {
      args.rate_batch = static_cast<std::uint32_t>(std::strtoul(argv[++i], nullptr, 10));
    } else if (flag == "--lanes" && i + 1 < argc && rate) {
      args.rate_lanes = static_cast<std::uint32_t>(std::strtoul(argv[++i], nullptr, 10));
    } else if (flag == "--max-seconds" && i + 1 < argc && rate) {
      args.rate_max_seconds = std::strtod(argv[++i], nullptr);
    } else if (flag == "--memory-limit-gb" && i + 1 < argc && rate) {
      args.rate_memory_limit_gb = std::strtod(argv[++i], nullptr);
    } else if (flag == "--exact" && rate) {
      args.rate_exact = true;
    } else if (flag == "--cold" && rate) {
      args.rate_cold = true;
    } else {
      args.error = "unexpected argument '" + flag + "'";
      return args;
    }
  }
  if (spot && args.spot_street.empty() && (spot_max_decisions_given || spot_threads_given)) {
    args.error = "spot --max-decisions and --threads go with --street";
    return args;
  }
  if (spot && !args.spot_street.empty()) {
    // A street takes the line and board of its first decision from the flags
    // one spot takes them from, and what each decision is asked from its
    // file: a flag that shapes ONE request beside it would apply to none.
    const SpotOptions defaults;
    if (!args.spot_batch.empty() || args.spot_response_given || args.out_path ||
        args.spot.limit != defaults.limit || args.spot.weight_from != defaults.weight_from ||
        args.spot.show_zero_action_combos) {
      args.error = "spot --street takes its documents from the file: only the line (--flop-actions, "
                   "--turn-actions, --river-actions, --board), --out-dir, --max-decisions, --threads "
                   "and --compact go beside it";
      return args;
    }
    if (args.out_dir.empty()) {
      args.error = "spot --street needs --out-dir";
      return args;
    }
  } else if (spot && !args.spot_batch.empty()) {
    // A batch names every request in its file; a flag that shapes ONE
    // request beside it would silently apply to none.
    const SpotOptions defaults;
    if (args.spot_response_given || args.out_path || !args.spot.flop_actions.empty() ||
        !args.spot.turn_actions.empty() || !args.spot.river_actions.empty() ||
        !args.spot.board.empty() || args.spot.limit != defaults.limit ||
        args.spot.weight_from != defaults.weight_from || args.spot.show_zero_action_combos) {
      args.error = "spot --batch takes its requests from the file: only --out-dir and --compact go beside it";
      return args;
    }
    if (args.out_dir.empty()) {
      args.error = "spot --batch needs --out-dir";
      return args;
    }
  } else if (spot && !args.out_dir.empty()) {
    args.error = "spot --out-dir goes with --batch or --street; one request writes to --out";
    return args;
  } else if (spot && !args.spot_response_given) {
    args.error = "spot needs --response next-actions, plo, players, or range";
    return args;
  }
  if (args.subcommand == "dump-streets") {
    if (args.out_dir.empty()) {
      args.error = "dump-streets needs --out-dir";
      return args;
    }
    if (args.through.has_value() == !args.seeds.empty()) {
      args.error = "dump-streets takes exactly one of --through or --seed";
      return args;
    }
  }
  args.valid = true;
  return args;
}

}  // namespace engine
