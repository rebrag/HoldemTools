#pragma once
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "config/schema.hpp"
#include "game/game.hpp"
#include "io/artifact_store.hpp"
#include "solver/cfr.hpp"
#include "solver/strategy_source.hpp"

namespace engine {

// One exploitability checkpoint of a solve loop, for the convergence trace.
// `elapsed_s` is the loop clock (iterating AND measuring, the same clock as
// SolveStats::wall_time_s); `solve_s` is the time spent inside solver.run()
// alone. The second is what makes two cores comparable: the measurement
// cadence is the caller's choice, and a full vectorized best-response pass
// per checkpoint is a large share of the sampled core's wall clock.
struct ConvergencePoint {
  std::uint64_t iteration = 0;
  double elapsed_s = 0.0;
  double solve_s = 0.0;
  double nashconv = 0.0;
  double exploitable_chips = 0.0;
};

struct SolveStats {

  // The solve LINEAGE this run advanced (config.solve_id): stable across
  // resumes, so an artifact can be tied back to the checkpoint that produced
  // it and to every earlier artifact of the same solve.
  std::string solve_id;
  std::uint64_t iterations = 0;
  double nashconv = 0.0;
  std::vector<double> ev_chips;  // per-seat root EVs in chips; they sum to the root pot
  // Team solves (M9). Empty/default on everything else.
  std::vector<int> team_seats;             // the hand-sharing pair
  std::string awareness;                   // "aware" | "unaware" | ""
  std::vector<double> baseline_ev_chips;   // unaware: the frozen no-team reference EVs
  // Iterations phase 1 ACTUALLY ran. Reported separately from `iterations`
  // (which is the team phase) because the two are independent budgets and
  // phase 1 can stop early on the time budget - the requested number in
  // config.agents.baseline_iterations would then be a lie.
  std::uint64_t baseline_iterations = 0;
  // The spot's no-team solve id (config.baseline_solve_id) the opponents were
  // frozen at - unaware teams only. Solving the spot with no team resumes
  // that lineage, which is how a viewer gets to look at the baseline.
  std::string baseline_solve_id;
  bool nashconv_valid = true;              // false when nashconv is not a meaningful measure
  // Why the loop ended, when it was not "ran the whole budget": currently
  // only "time_budget" (budget.max_seconds expired). Stamped into metadata
  // so a consumer can tell a short solve from a converged one - `iterations`
  // alone looks like the user simply asked for fewer.
  std::string stopped_reason;
  // What the solve was asked to reach (budget.target_exploitable_pct, 0 =
  // nothing) - stamped with the last measurement as metadata.solved, so a
  // consumer can tell "converged" from "ran out of budget" without reading
  // the trace.
  double target_exploitable_pct = 0.0;
  nlohmann::json team_rollup;              // conditioned 169x169 chart per team node
  nlohmann::json team_joint;               // exact per-orbit joint strategy per team node
  // Wall clock for the whole solve loop (CFR + every checkpoint's
  // best-response), and the worker count it ran on. Both are reported so a
  // timing comparison against another solver is interpretable.
  double wall_time_s = 0.0;
  double setup_time_s = 0.0;  // tree build + showdown tables, before iterating
  // Filled in BY write_artifact, not by the caller: seconds spent in the
  // export pass and the file write. Kept separate from wall_time_s rather
  // than folded into it, because wall_time_s is what the Pio harness compares
  // against Pio's own solve time and redefining it would silently move every
  // ratio ever recorded. It exists because it was hidden: on a real flop tree
  // the export is ~24% of the process and ran on one core, so a solve that
  // reported 56 s took 74 s. See docs/roadmap.md.
  double export_time_s = 0.0;
  int threads = 1;
  // Subtree traversals the recalc schedule skipped. Observability: a solve
  // where this stays 0 on a multistreet tree means the schedule never
  // engaged (bad epsilons, or a spot that never settles).
  std::uint64_t recalc_skips = 0;
  // Peak resident bytes at the END OF THE SOLVE LOOP, before the artifact is
  // written. Deliberately not the whole-run peak: the export pass inside
  // write_artifact is usually larger, and this is the number that is
  // comparable against the memory estimate's solver terms (and against
  // another solver's reported footprint). write_artifact samples the
  // whole-run peak itself and writes both into the metadata.
  std::size_t peak_rss_bytes = 0;
  // QRE only: exploitability in the entropy-augmented game, the quantity a
  // QRE solve actually drives to zero. `nashconv` above stays the PLAIN
  // (unregularized) number for the same solve, which plateaus by design -
  // both are recorded so the plateau is visible rather than mistaken for a
  // stall. Zero when qre.mode is "nash".
  double qre_gap = 0.0;
  // Every exploitability checkpoint THIS run measured, in order. Empty on a
  // team solve (no best response to measure). A resumed lineage's earlier
  // points live in the earlier artifact. Written as metadata.convergence.
  std::vector<ConvergencePoint> convergence;
  // Sampled family: deals the root-EV pass actually walked (bounded by a
  // node-visit budget on big trees, so not always the 200k ceiling).
  std::uint64_t ev_deals = 0;
  // Hand abstraction (sampled core, algorithm.sampled.abstraction): the
  // config echoed back plus the storage it produced and the assignment's
  // fingerprint. Empty when the solve was per hand.
  nlohmann::json abstraction;
};


// Bytes the export pass inside write_artifact holds live at its peak. It
// keeps one per-node export record for EVERY decision node alive at once, so
// on a flop tree it is the largest allocation of the whole run - the memory
// estimator counts it (see MemoryEstimate::export_bytes) and the fail-fast
// limit check depends on it. Pure sizing: allocates nothing, solves nothing.
std::size_t export_pass_bytes(const Game& game);

// What output.export "bucketed" holds beside the solver, from the counts
// write_artifact sizes it with: the hand dictionaries, the blob index, the
// decision -> node table, one storage group's rows and blob, and the buffer
// every other section is streamed through. No per-node export records - the
// reason that export exists - so on a PLO flop it is tens of megabytes.
// `row_ev`: the blobs also carry each row's action EVs and weight (a solve
// with algorithm.sampled.row_ev), an f32 a cell and one a row more.
std::size_t bucketed_export_bytes(const Game& game, const InfosetIndexer& indexer,
                                  bool row_ev = false);

// Write a version-1 .hta artifact for a solved 2-seat game. Layout per
// engine/docs/artifact-format.md: header, metadata JSON, node table, hand
// dictionaries, per-decision-node blobs (sparse per-hand reach/EV/strategy,
// optional trailing 169-class rollup), node index at EOF.
// Returns seconds spent in the export pass and file write - the phase that
// wall_time_s deliberately excludes. Callers that ignore it lose nothing;
// main prints it so the number stops being invisible.
double write_artifact(ArtifactStore& store, const std::string& path, const Game& game,
                    const StrategySource& source, const SolveConfig& config,
                    const SolveStats& stats);

// The vectorized core's convenience overload, mirroring best_response.hpp.
inline double write_artifact(ArtifactStore& store, const std::string& path, const Game& game,
                    const CfrSolver& solver, const SolveConfig& config,
                    const SolveStats& stats) {
  return write_artifact(store, path, game, CfrStrategySource(solver), config, stats);
}

}  // namespace engine
