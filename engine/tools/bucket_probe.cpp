// bucket_probe: how much does a hand abstraction cost, by itself?
//
// Takes an exact vectorized solve of a spot the vectorized core can hold (a
// 3-way turn root, say, or a PLO turn) and, for a grid of bucket counts and
// feature methods, projects it onto the bucket map
// (solver/bucket_projection.hpp) and rates the projection with the exact best
// response. That is the abstraction's representational error in chips with no
// sampling noise in it, cheap enough to sweep before any bucketed sampled
// solve is run.
//
// A PLO config ("game": "plo", a turn or a river) takes the PLO methods:
// "levels" (`--preset monker_plo` is Monker's 30 x 4 / 30) and "moments", and
// a street count of `c` is Monker's hand classes on that street. The
// features are the flop solve's own (PloPostflopGame), so a PLO turn measures
// the part of a flop's abstraction that lies below the flop.
//
// The exact strategy comes either from an artifact written with f32
// strategy (--artifact, the cheap way: the solve happens once) or from an
// in-process vectorized solve to the config's own budget.
//
//   bucket_probe <config.json> [--artifact solve.hta] [--turn 50,100,200]
//                [--river 50,100,200] [--flop 0] [--methods equity,histogram]
//                [--bins 16] [--tiers 4] [--preset monker|monker_plo]
//                [--no-board-iso] [--tied N] [--tied-every K] [--resolve M]
//                [--resolve-from tied|exact] [--json out.json]
//
// Read the caveats in bucket_projection.hpp before quoting a number: the
// projection weights by range where the solve weights by reach, and CFR on
// the abstract game can land above or below it. It ranks candidates; the
// bucketed solve's own best response is the gate.
//
// `--tied N` measures that gate without sampling: for every grid point it
// also solves the ABSTRACT game on the vectorized core (CfrSolver::tie_rows:
// the hands of one bucket share one regret row, every chance outcome
// enumerated) for N iterations, rating it with the exact best response every
// `--tied-every` iterations (25). Where that curve flattens is the
// abstraction's floor. The schedule is the config's own, so the curve reads
// against the exact solve's checkpoints iteration for iteration.
//
// `--resolve M` then keeps the tied solve's strategy on the root street,
// frozen (CfrSolver::freeze_rows), and solves everything below it exactly
// for M iterations against the ranges that strategy sends there: every
// later street of a bucketed solve re-solved exactly, ranges taken as given.
// On a PLO turn that is the measurement one street down of a bucketed flop
// whose turns are re-solved exactly. `--resolve-from exact` freezes the
// exact solve's root street instead: the control, what re-solving with the
// ranges taken as given costs when the strategy above is already right.

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <exception>
#include <memory>
#include <fstream>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#include "config/schema.hpp"
#include "game/nlhe_river.hpp"
#include "game/plo_river.hpp"
#include "io/artifact_format.hpp"
#include "io/artifact_reader.hpp"
#include "io/artifact_store.hpp"
#include "solver/artifact_source.hpp"
#include "solver/best_response.hpp"
#include "solver/bucket_projection.hpp"
#include "solver/cfr.hpp"
#include "solver/infoset_indexer.hpp"
#include "util/parallel.hpp"

using namespace engine;

namespace {

// Bucket counts; `c` is the game's hand classes on the street (PLO).
std::vector<int> parse_ints(const std::string& text) {
  std::vector<int> out;
  std::stringstream ss(text);
  std::string item;
  while (std::getline(ss, item, ',')) {
    if (item.empty()) continue;
    out.push_back(item == "c" ? AbstractionConfig::kClasses : std::stoi(item));
  }
  return out;
}

std::string street_label(int count) {
  return count == AbstractionConfig::kClasses ? "c" : std::to_string(count);
}

std::vector<std::string> parse_words(const std::string& text) {
  std::vector<std::string> out;
  std::stringstream ss(text);
  std::string item;
  while (std::getline(ss, item, ',')) {
    if (!item.empty()) out.push_back(item);
  }
  return out;
}

}  // namespace

int run(int argc, char** argv) {
  if (argc < 2) {
    std::cerr << "usage: bucket_probe <config.json> [--artifact solve.hta] [--turn a,b] "
                 "[--river a,b] [--flop a,b] [--methods equity,histogram,moments] [--bins N] "
                 "[--tiers N] [--preset monker|monker_plo] [--no-board-iso] [--tied N] "
                 "[--tied-every K] [--json out.json]\n";
    return 2;
  }
  std::string config_path = argv[1];
  std::string artifact_path;
  std::vector<int> turn_counts = {50, 100, 200, 400};
  std::vector<int> river_counts = {50, 100, 200};
  std::vector<int> flop_counts = {0};
  std::vector<std::string> methods = {"equity", "histogram"};
  bool methods_given = false;
  int bins = 16;
  int tiers = 4;  // "moments" only
  std::uint64_t tied_iters = 0;
  std::uint64_t tied_every = 25;
  std::uint64_t resolve_iters = 0;
  std::string resolve_from = "tied";
  bool board_iso = true;
  std::string json_out;
  for (int i = 2; i < argc; ++i) {
    const std::string arg = argv[i];
    auto next = [&]() -> std::string {
      if (i + 1 >= argc) throw std::runtime_error("missing value after " + arg);
      return argv[++i];
    };
    if (arg == "--artifact") artifact_path = next();
    else if (arg == "--turn") turn_counts = parse_ints(next());
    else if (arg == "--river") river_counts = parse_ints(next());
    else if (arg == "--flop") flop_counts = parse_ints(next());
    else if (arg == "--methods") {
      methods = parse_words(next());
      methods_given = true;
    }
    else if (arg == "--bins") bins = std::stoi(next());
    else if (arg == "--tiers") tiers = std::stoi(next());
    else if (arg == "--preset") {
      // The monker preset as one grid point: moments, 30 x 4 on flop and
      // turn, 30 on the river.
      // monker_plo is the same grid point on Monker's PLO rule ("levels").
      const std::string preset = next();
      if (preset != "monker" && preset != "monker_plo") {
        throw std::runtime_error("unknown preset " + preset);
      }
      methods = {preset == "monker" ? "moments" : "levels"};
      methods_given = true;
      flop_counts = {30};
      turn_counts = {30};
      river_counts = {30};
      tiers = 4;
    }
    else if (arg == "--no-board-iso") board_iso = false;
    else if (arg == "--tied") tied_iters = std::stoull(next());
    else if (arg == "--tied-every") tied_every = std::max<std::uint64_t>(1, std::stoull(next()));
    else if (arg == "--resolve") resolve_iters = std::stoull(next());
    else if (arg == "--resolve-from") {
      resolve_from = next();
      if (resolve_from != "tied" && resolve_from != "exact") {
        throw std::runtime_error("--resolve-from takes tied or exact");
      }
    }
    else if (arg == "--json") json_out = next();
    else {
      std::cerr << "unknown argument " << arg << "\n";
      return 2;
    }
  }

  if (resolve_iters > 0 && tied_iters == 0 && resolve_from == "tied") {
    std::cerr << "--resolve re-solves below a tied solve; give --tied too (or --resolve-from exact)\n";
    return 2;
  }
  SolveConfig config = load_config(config_path);
  const bool plo = config.game == "plo";
  if (config.game != "nlhe" && !plo) {
    std::cerr << "bucket_probe needs a postflop nlhe or plo config\n";
    return 2;
  }
  if (config.sampled.enabled) {
    std::cerr << "give bucket_probe the VECTORIZED config of the spot; it builds the "
                 "sampled abstraction itself\n";
    return 2;
  }
  if (plo && !methods_given) methods = {"levels"};
  for (const std::string& method : methods) {
    const bool plo_method = method == "levels" || method == "moments";
    if (plo && !plo_method) {
      std::cerr << "a PLO spot takes the methods levels and moments, not " << method << "\n";
      return 2;
    }
    if (!plo && method == "levels") {
      std::cerr << "\"levels\" is the PLO method; a hold'em spot takes equity, histogram or moments\n";
      return 2;
    }
  }
  const auto setup_start = std::chrono::steady_clock::now();
  std::unique_ptr<NlhePostflopGame> nlhe_game;
  std::unique_ptr<PloPostflopGame> plo_game;
  const Game* game_ptr = nullptr;
  const DealGame* deals_ptr = nullptr;
  if (plo) {
    plo_game = std::make_unique<PloPostflopGame>(config);
    if (plo_game->flop_root()) {
      std::cerr << "a PLO flop has no exact solve to project; give a turn or a river\n";
      return 2;
    }
    plo_game->prepare_abstraction_features(config.threads);
    game_ptr = plo_game.get();
    deals_ptr = plo_game.get();
  } else {
    nlhe_game = std::make_unique<NlhePostflopGame>(config);
    game_ptr = nlhe_game.get();
    deals_ptr = nlhe_game.get();
  }
  const Game& game = *game_ptr;
  const DealGame& deals = *deals_ptr;
  std::cout << "tree " << game.tree().size() << " nodes, " << game.tree().num_decision_nodes
            << " decision, universe " << game.num_hands(0) << " hands, "
            << deals.abstraction_symmetries() << " root symmetries\n";
  if (!game.vectorized_terminals()) {
    std::cerr << "no exact best response past three seats; use a 2 or 3 seat spot\n";
    return 2;
  }

  // The exact strategy.
  std::unique_ptr<CfrSolver> solver;
  std::unique_ptr<ArtifactStrategySource> from_artifact;
  LocalStore store;
  std::unique_ptr<ArtifactReader> reader;
  const StrategySource* exact = nullptr;
  if (!artifact_path.empty()) {
    reader = std::make_unique<ArtifactReader>(store, artifact_path);
    if (reader->flags() & artifact::kFlagStrategyU8) {
      std::cerr << "warning: the artifact stores u8 strategy; the projection reads quantized "
                   "rows (write it with strategy_quantize_u8 false for an exact reference)\n";
    }
    from_artifact = std::make_unique<ArtifactStrategySource>(game, *reader, config.threads);
    exact = from_artifact.get();
    std::cout << "exact strategy from " << artifact_path << " ("
              << reader->metadata().value("iterations", 0) << " iterations)\n";
  } else {
    solver = std::make_unique<CfrSolver>(game, config.update, config.threads, config.recalc,
                                         config.sampling, config.qre);
    const double pot = static_cast<double>(config.pot);
    std::uint64_t done = 0;
    while (done < config.iterations) {
      const std::uint64_t slice = std::min<std::uint64_t>(config.checkpoint_every,
                                                          config.iterations - done);
      solver->run(slice);
      done += slice;
      const BrResult br = compute_best_response(game, *solver);
      const double per_seat = br.nashconv() / game.num_seats();
      std::cout << "  exact iter " << done << " nashconv " << br.nashconv() << " exploitable "
                << per_seat << " (" << per_seat / pot * 100.0 << "% pot)\n";
      if (config.target_exploitable_pct > 0.0 && per_seat / pot * 100.0 <= config.target_exploitable_pct) {
        break;
      }
    }
  }
  // CfrStrategySource above is a temporary; hold a stable one.
  std::unique_ptr<CfrStrategySource> held;
  if (solver) {
    held = std::make_unique<CfrStrategySource>(*solver);
    exact = held.get();
  }
  const double setup_s =
      std::chrono::duration<double>(std::chrono::steady_clock::now() - setup_start).count();

  const BrResult reference = compute_best_response(game, *exact);
  const double pot = static_cast<double>(config.pot);
  std::cout << "reference: nashconv " << reference.nashconv() << ", exploitable "
            << reference.nashconv() / game.num_seats() << " chips/seat ("
            << reference.nashconv() / game.num_seats() / pot * 100.0 << "% pot), ev";
  for (double v : reference.ev) std::cout << " " << v;
  std::cout << "  [setup " << setup_s << " s]\n";

  nlohmann::json results = nlohmann::json::array();
  std::cout << "\nmethod     flop  turn  river   rows        groups   exploitable/seat   % pot   "
               "delta vs exact   ev\n";
  for (const std::string& method : methods) {
    for (int flop : flop_counts) {
      for (int turn : turn_counts) {
        for (int river : river_counts) {
          SampledConfig sc;
          sc.enabled = true;
          sc.abstraction.enabled = true;
          sc.abstraction.method = method;
          sc.abstraction.flop = flop;
          sc.abstraction.turn = turn;
          sc.abstraction.river = river;
          sc.abstraction.bins = bins;
          const bool tiered = method == "moments" || method == "levels";
          sc.abstraction.tiers = tiered ? tiers : 1;
          sc.abstraction.board_isomorphism = board_iso;
          const auto t0 = std::chrono::steady_clock::now();
          InfosetIndexer ix = InfosetIndexer::plan(game, deals, sc, {}, 0);
          ix.fit(deals, sc, exact->pool());
          BucketProjectedSource::ReachFn reach;
          if (from_artifact) {
            reach = [&](NodeId id) { return &from_artifact->actor_reach(id); };
          }
          BucketProjectedSource projected(game, *exact, ix, reach);
          const BrResult br = compute_best_response(game, projected);
          const double per_seat = br.nashconv() / game.num_seats();
          const double secs =
              std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
          const bool turn_tiered = tiered && turn > 0;
          std::cout << method << std::string(11 - method.size(), ' ') << street_label(flop) << "     "
                    << street_label(turn) << (turn_tiered ? "x" + std::to_string(tiers) : "") << "    "
                    << street_label(river)
                    << "     " << ix.store_total << "   " << ix.num_groups
                    << "   " << per_seat << "   " << per_seat / pot * 100.0 << "   "
                    << per_seat - reference.nashconv() / game.num_seats() << "   ";
          for (double v : br.ev) std::cout << v << " ";
          std::cout << "  [" << secs << " s]\n" << std::flush;
          nlohmann::json tied_curve = nlohmann::json::array();
          nlohmann::json resolve_curve = nlohmann::json::array();
          RecalcConfig no_recalc;
          no_recalc.enabled = false;
          // One curve of `iters` iterations, rated by the exact best response
          // every `tied_every`.
          const auto rate = [&](CfrSolver& cfr, std::uint64_t iters, const char* label,
                                nlohmann::json& curve) {
            const auto start = std::chrono::steady_clock::now();
            std::uint64_t done = 0;
            while (done < iters) {
              const std::uint64_t slice = std::min<std::uint64_t>(tied_every, iters - done);
              cfr.run(slice);
              done += slice;
              const BrResult tb = compute_best_response(game, cfr);
              const double tp = tb.nashconv() / game.num_seats();
              const double ts =
                  std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
              std::cout << "    " << label << " iter " << done << "  exploitable " << tp << " ("
                        << tp / pot * 100.0 << "% pot)  ev";
              for (double v : tb.ev) std::cout << " " << v;
              std::cout << "  [" << ts << " s]\n" << std::flush;
              curve.push_back({{"iterations", done},
                               {"exploitable_chips", tp},
                               {"exploitable_pct_pot", tp / pot * 100.0},
                               {"ev_chips", tb.ev},
                               {"seconds", ts}});
            }
          };
          // The root street's strategy, held fixed for --resolve: the tied
          // solve's (the bucketed solve whose later streets are re-solved) or
          // the exact one's (a control: what re-solving costs by itself).
          std::vector<std::vector<float>> root_rows;
          const auto take_root_rows = [&](const auto& source) {
            const PublicTree& tree = game.tree();
            const Street root_street = tree[tree.root()].street;
            root_rows.assign(tree.num_decision_nodes, {});
            for (NodeId id = 0; id < static_cast<NodeId>(tree.size()); ++id) {
              const Node& node = tree[id];
              if (node.kind != NodeKind::Decision || node.street != root_street) continue;
              source.average_strategy(id, root_rows[node.decision_index]);
            }
          };
          if (resolve_iters > 0 && resolve_from == "exact") take_root_rows(*exact);
          if (tied_iters > 0) {
            CfrSolver tied(game, config.update, config.threads, no_recalc);
            tied.tie_rows(&ix);
            rate(tied, tied_iters, "tied", tied_curve);
            if (resolve_iters > 0 && resolve_from == "tied") take_root_rows(tied);
          }
          if (resolve_iters > 0) {
            // Below the root street, solved exactly against the ranges the
            // frozen strategy sends there: every later street re-solved.
            CfrSolver resolved(game, config.update, config.threads, no_recalc);
            resolved.freeze_rows(std::move(root_rows));
            rate(resolved, resolve_iters, "resolve", resolve_curve);
          }
          results.push_back({{"method", method},
                             {"flop", street_label(flop)},
                             {"turn", street_label(turn)},
                             {"river", street_label(river)},
                             {"tiers", tiered ? tiers : 1},
                             {"storage_rows", ix.store_total},
                             {"storage_groups", ix.num_groups},
                             {"nashconv", br.nashconv()},
                             {"exploitable_chips", per_seat},
                             {"exploitable_pct_pot", per_seat / pot * 100.0},
                             {"ev_chips", br.ev},
                             {"seconds", secs},
                             {"tied", tied_curve},
                             {"resolve_from", resolve_iters > 0 ? resolve_from : ""},
                             {"resolve", resolve_curve}});
        }
      }
    }
  }
  if (!json_out.empty()) {
    nlohmann::json out;
    out["config"] = config_path;
    out["artifact"] = artifact_path;
    out["reference"] = {{"nashconv", reference.nashconv()},
                        {"exploitable_chips", reference.nashconv() / game.num_seats()},
                        {"ev_chips", reference.ev}};
    out["results"] = results;
    std::ofstream(json_out) << out.dump(1) << "\n";
    std::cout << "wrote " << json_out << "\n";
  }
  return 0;
}

int main(int argc, char** argv) {
  try {
    return run(argc, argv);
  } catch (const std::exception& e) {
    std::cout.flush();
    std::cerr << "bucket_probe: " << e.what() << "\n";
    return 1;
  }
}
