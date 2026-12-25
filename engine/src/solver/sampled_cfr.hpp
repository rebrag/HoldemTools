#pragma once
#include <cstddef>
#include <cstdint>
#include <memory>
#include <vector>

#include "game/deal_game.hpp"
#include "game/game.hpp"
#include "solver/agents.hpp"
#include "solver/infoset_indexer.hpp"
#include "solver/strategy_source.hpp"
#include "solver/updates.hpp"
#include "util/parallel.hpp"

#include <nlohmann/json.hpp>

namespace engine {

// The sampled-deal solver core (M8c): chance-sampled CFR with the hero
// vectorized. Each iteration draws ONE concrete deal - a hand per seat plus
// a board, without replacement - and runs one traversal per seat against it.
// The traversing seat stays vectorized over its whole compact universe (its
// hands colliding with the deal zeroed, so hero blockers are exact); every
// other seat is pinned to its dealt hand and walks as a scalar reach.
//
// What this buys over the vectorized core it complements:
//   - Bunching is exact in expectation at ANY seat count, by construction:
//     two seats cannot hold the same card, and a concrete deal's terminal
//     payoffs sum to the pot deal by deal. Chip conservation is a property
//     of every sample instead of a correction that provably cannot close at
//     4+ seats (see nlhe_preflop.cpp's factorized estimator).
//   - The combo universe never appears squared: PLO's 270,725 combos are
//     reachable here and dead on arrival in a product-of-ranges terminal.
// What it costs: stochastic convergence (~1/sqrt(T)) instead of the
// vectorized core's exact gradient, which is why heads-up postflop's PRODUCT
// path stays on CfrSolver, byte-identical and untouched. This core can run
// the same heads-up postflop tree (NlhePostflopGame wears DealGame too) so
// the two can be raced to one accuracy target on /compare.

//
// Determinism contract, matching the repo invariant: the result is a pure
// function of (seed, iterations, batch, lanes) and the run() call
// segmentation - a checkpoint truncates the batch in flight, which moves a
// freeze boundary - and NEVER of the thread count. Iteration t's deal is a counter-based function of (seed, t);
// batches of `batch` iterations run against regrets frozen at batch start
// (lanes only read the master and write private delta buffers, so freezing
// costs nothing); iteration t belongs to lane t % lanes, each lane
// accumulates its deltas in ascending t, and lanes fold into the master
// SERIALLY in lane order after the join. Any assignment of lanes to threads
// produces identical bits.
//
// Discounting is linear in the ITERATION count (LCFR at batch
// granularity): a batch ending at iteration b carries weight b/T at the
// end, the standard cure for MCCFR's early-noise hangover. It is applied at
// FOLD time and never to the master: batch [b0, b1)'s deltas fold in
// multiplied by float(b1), so the master holds R = sum_b b1 * delta_b and
// the discounted r_T = R / T is never materialized. Every consumer is
// homogeneous of degree 0 in the store (regret matching, the average
// strategy, the EV walk, the team rollups all normalize per row or take
// ratios within a cell pair - tests/test_sampled_store.cpp pins it), so
// the scale is invisible, and R is a pure function of the batch
// boundaries, so slicing and checkpoint invariance hold unchanged. What it
// replaces was a whole-master multiply per batch: 0.6 s on a 6 GB flop
// store, which forbade the small batches the sampled core wants.
class SampledCfrSolver final : public StrategySource {
 public:
  // `game` and `deals` must be the same object wearing both interfaces.
  // A non-identity AgentMap (one 2-seat hand-sharing team) switches the
  // team seats to JOINT infosets - their storage rows are indexed by the
  // suit orbit of (own hand, partner hand) - and to SUMMED payoffs: a team
  // hero's terminal value is its own chips plus the pinned partner's chips
  // on the same deal. Everything else is the plain solver.
  SampledCfrSolver(const Game& game, const DealGame& deals, const SampledConfig& config,
                   int threads = 1, AgentMap agents = {});

  void run(std::uint64_t iterations);

  // Unaware mode: pin `frozen[seat]` seats to `source`'s average strategy.
  // They stop training (their hero traversals are skipped) and every read
  // of their policy uses the frozen hand-major rows instead of regret
  // matching - which makes the remaining training a genuine JOINT BEST
  // RESPONSE for the team: one optimizer, one payoff, so CFR's convergence
  // guarantee actually applies here, unlike the general 3+ agent case.
  void freeze_seats_from(const StrategySource& source, const std::vector<bool>& frozen);

  // Per-seat EVs under the CURRENT average profile, by dealing `num_deals`
  // fresh seeded deals (a stream independent of training) and walking the
  // betting tree with every seat pinned - joint rows for the team, frozen
  // rows for frozen seats. Each deal's payoffs sum to the pot, so these
  // EVs conserve EXACTLY at any seat count; marginal per-seat strategies
  // cannot reproduce a team's correlated behavior, which is why the
  // factorized evaluator must not be used for team EVs.
  // Deals are drawn uniformly and weighted by the product of the seats'
  // range weights for their dealt hands (the universe is the UNION of the
  // ranges, so a combo one seat holds at weight 0.3 must count 0.3 for it,
  // not 1). Full unweighted ranges multiply by exactly 1.0, so every
  // preflop number is bit-for-bit what the unweighted pass produced.

  std::vector<double> sampled_ev(std::uint64_t num_deals, std::uint64_t seed) const;

  // ---- The trained best response (docs/roadmap.md, "A trained best
  // response") ----
  // A rating for solves that have no exact best response (four or more
  // hold'em seats, three or more PLO seats). Make THIS solver a responder to
  // `source`, a finished solve of the same game object: every seat here then
  // trains ALONE against the other seats held at the source's average
  // strategy. Seat i's walk reads the other seats' rows from the source's
  // strategy sums and its own from this solver's regrets, so the N seats'
  // rows in this store are N independent single-agent problems trained on the
  // same deals - one optimizer against a fixed environment each, which is the
  // case regret minimization has a guarantee for at any seat count.
  //
  // What differs from a solve's walk, and why:
  //   - Another seat's action comes from the SOURCE's average row, never from
  //     this store, and this store accumulates nothing at that node.
  //   - A responder's average strategy accumulates at its OWN nodes, weighted
  //     by the walk's weight times its own reach. A solve cannot do that (its
  //     opponents move, and a node below an action they stopped taking would
  //     keep a stale average); here the opponents never move, so the nodes a
  //     walk cannot reach are nodes the responder never plays.
  //
  // `warm` starts the responder as the solve itself: this store is a copy of
  // the source's and the iteration counter continues from the source's, so
  // training is the solve carried on with every other seat frozen. The
  // solve's regrets were accumulated against those seats' iterates, whose
  // time average is the strategy they are frozen at, so they are already most
  // of a best response's worth of evidence; a cold responder has to deal the
  // solve's own deal count again before it knows what the solve knew, and on
  // the three-seat river gate it was still BELOW zero gain at half the
  // solve's deals where a warm one had found half the exact figure with none.
  // It needs the source's own row layout and a pinned-hero source (the
  // vectorized hero's strategy sums are in other units). A cold responder
  // may use any layout: the source's rows are read through its own indexer.
  //
  // Pinned hero only; teams and frozen seats are refused on either side.
  // `source` must outlive this solver and must not train while it is read.
  void respond_to(const SampledCfrSolver& source, bool warm = false);
  bool responding() const { return respond_source_ != nullptr; }
  // Deals this responder has trained on: its iterations, less the solve's
  // that a warm start began from.
  std::uint64_t response_deals() const { return t_ - response_base_; }

  // What the responders are worth, on `num_deals` fresh deals shared by every
  // profile: per seat, its value under the source's average profile (`ev`,
  // what sampled_ev returns) and its value when it alone switches to its
  // responder (`response_ev`). `gain` is the difference and `lower_bound`
  // the sum of the gains.
  //
  // THAT SUM IS A LOWER BOUND ON THE SOURCE'S NASHCONV, never an estimate of
  // it: any strategy a seat could switch to earns at most what its best
  // response earns, and a responder is one such strategy - restricted to the
  // rows of the layout it was trained in, and only as good as its training.
  // It is unbiased as a measurement of that bound (the deals are independent
  // of both training streams) and its noise is `lower_bound_se`: the gains are
  // paired differences on the same deals, so the deal-to-deal variance of the
  // values themselves cancels. A gain may come out negative for an
  // undertrained responder; it is reported as measured, not clamped.
  //
  // The responder is read out PURE: each row plays the action its average
  // strategy weights most. A best response against fixed opponents is a pure
  // strategy (the value is linear in each row's distribution), so nothing a
  // trained responder has is lost, and what regret matching leaves mixed
  // between near-equal actions - sampling noise - is not carried into the
  // number. Measured on the river gate it is the tighter bound at every mark
  // (docs/roadmap.md). The `mixed_*` fields are the same responder read as
  // its average strategy, beside it as a check: both are valid lower bounds,
  // and the pure one is the rating. A row nothing accumulated in plays
  // uniformly in both.
  //
  // Bitwise the same at any thread count: the deals are split into a fixed
  // number of chunks, each summed serially, and the chunks added in order.
  struct ResponseRating {
    std::uint64_t deals = 0;    // deals drawn
    std::uint64_t counted = 0;  // of which carried weight
    std::vector<double> ev;
    std::vector<double> response_ev;
    std::vector<double> gain;
    std::vector<double> gain_se;
    double lower_bound = 0.0;
    double lower_bound_se = 0.0;
    std::vector<double> mixed_gain;
    double mixed_lower_bound = 0.0;
    double mixed_lower_bound_se = 0.0;
  };
  ResponseRating rate_response(std::uint64_t num_deals, std::uint64_t seed) const;

  // The conditioned chart for a hand-sharing team: for every team decision
  // node, reach-weighted action frequencies per (partner class, own class)
  // cell, aggregated from the joint rows. Empty json when there is no team.
  nlohmann::json team_rollup_json() const;

  // The EXACT joint strategy for a hand-sharing team, per team decision node:
  // one row per suit orbit of the ORDERED (own hand, partner hand) pair - the
  // solver's actual infoset, 93,769 rows on a full range - as quantized
  // little-endian arrays in base64, plus one representative card pair per
  // orbit so a consumer can key the rows by real cards without replicating
  // the quotient. The 169x169 rollup is this table marginalized over suits;
  // this is what shows how the partner blocking your suits moves the
  // strategy. Empty json when there is no team. Layout: docs/artifact-format.md.
  nlohmann::json team_joint_json() const;

  // StrategySource: the artifact writer and best-response pass plug in here.
  std::uint64_t iteration() const override { return t_; }
  void average_strategy(NodeId node, std::vector<float>& out) const override;
  ThreadPool& pool() const override { return *pool_; }
  // This core's own iterations parallelize across lanes, but its CONSUMERS -
  // the best-response pass and the artifact export pass - fork sibling
  // subtrees onto this pool, each under a ForkPlan it builds for the tree.
  const QreConfig& qre() const override { return qre_; }
  const InfosetIndexer* bucket_indexer() const override { return &indexer_; }
  void bucket_strategy(std::uint32_t group, std::vector<float>& out) const override;
  bool bucket_action_ev(std::uint32_t group, std::vector<float>& ev,
                        std::vector<float>& weight) const override;
  // Whether this solve keeps row EVs (SampledConfig::row_ev, pinned hero).
  bool row_ev() const { return row_ev_; }

  const InfosetLayout& layout() const { return layout_; }
  std::size_t max_log_entries() const { return max_log_entries_; }
  std::size_t max_ev_log_entries() const { return max_ev_log_entries_; }
  // The weight of every deal a seat was dealt, in the row EVs' own units (the
  // root group's summed row weights); 0 without row EVs.
  double row_ev_total() const;
  // What this core holds beside its store and its lanes, from the counts the
  // constructor sizes it with: the fitted indexer, the per-decision arrays
  // and the layout, the frozen-row slots, the fold shards' map, the pinned
  // walk's tree and a team's joint quotient (`joint_class_entries`, 0
  // without one). The memory estimator's index term. On the page's default
  // PLO flop it is 0.80 GB, 0.73 GB of it the indexer's maps - more than
  // three times the regrets and strategy sums it indexes.
  static std::size_t index_bytes(const Game& game, const InfosetIndexer& indexer,
                                 const SampledConfig& config, std::size_t joint_class_entries);
  const InfosetIndexer& indexer() const { return indexer_; }
  const Game& game() const { return game_; }
  // Read seams for the determinism tests and the checkpoint: bitwise
  // equality across thread counts is asserted on these, never on derived
  // quantities. They are CANONICAL COPIES, not references: the store itself
  // is row-major with regret and strategy sum interleaved per cell (see
  // store()), while these emit the action-major-per-group order the solver
  // had before that layout landed, so the absolute digests in
  // tests/test_sampled_digest.cpp read the same bits through any layout.
  std::vector<float> regrets() const { return canonical(store_, 0); }
  std::vector<float> strategy_sums() const { return canonical(store_, 1); }

  // ---- Checkpoint seam (io/checkpoint.cpp) ----
  // The solver's ENTIRE mutable state is these arrays plus the iteration
  // counter, which is what makes resume exact: the deal stream is
  // sample_deal(seed, t) and the discount scales by absolute iteration, so
  // continuing at t reproduces the bits an uninterrupted run would have had.
  std::vector<float> ev_sums() const { return canonical(ev_store_, 0); }
  std::vector<float> ev_weights() const { return canonical(ev_store_, 1); }
  // The store as laid out in memory, for the checkpoint: per group, per
  // storage row, per action, the pair {regret, strategy sum}; ev_store()
  // holds {conditioned EV numerator, reach denominator} the same way and is
  // empty without a team. Row-major because a pinned actor's regret matching
  // reads one row's actions, and interleaved because the lane fold writes
  // both halves of a cell at once - one cache line per row for either.
  const std::vector<float>& store() const { return store_; }
  const std::vector<float>& ev_store() const { return ev_store_; }
  const std::vector<bool>& frozen_seats() const { return frozen_seat_; }
  const std::vector<std::vector<float>>& frozen_rows() const { return frozen_rows_; }
  // Layout fingerprint: a checkpoint written against a different tree,
  // universe, or team must be refused rather than silently reinterpreted.
  std::size_t store_total() const { return store_total_; }
  // The bucket assignment, for the checkpoint trailer: two abstractions with
  // equal bucket counts have equal store_total, so the layout check alone
  // cannot tell them apart. 0 outside abstraction mode.
  std::uint64_t bucket_map_hash() const {
    return indexer_.mode == InfosetIndexer::Mode::Abstraction ? indexer_.fingerprint() : 0;
  }
  int joint_classes() const { return joint_classes_; }
  int universe_hands() const { return universe_hands_; }
  // Restore state read from a checkpoint. Throws on any size mismatch -
  // there is no partial restore, because a half-restored solver would keep
  // running and produce a plausible wrong answer.
  void restore(std::uint64_t iteration, std::vector<float> store,
               std::vector<float> ev_store, std::vector<bool> frozen_seat,
               std::vector<std::vector<float>> frozen_rows);
  // The same restore from the four CANONICAL arrays (the order regrets() and
  // friends emit, and the order a version-1 checkpoint holds).
  void restore_canonical(std::uint64_t iteration, const std::vector<float>& regrets,
                         const std::vector<float>& strat_sum,
                         const std::vector<float>& ev_sum, const std::vector<float>& ev_w,
                         std::vector<bool> frozen_seat,
                         std::vector<std::vector<float>> frozen_rows);
  // Back to a freshly constructed solver, keeping the frozen rows (which
  // belong to the environment, not to this solver's training). Used when a
  // team's regrets are invalidated because the baseline underneath them
  // moved - see the rebase path in main.cpp.
  void reset();

 private:
  // One of the root street's rows a batch touched (fold_hot, below).
  struct HotRow {
    std::uint32_t hot;      // the row's first hot cell
    std::uint32_t actions;
  };
  struct LogEntry {
    std::uint32_t cell;  // store cell (offset + row*actions + a)
    float regret;
    float strat;
  };
  // Everything one lane touches while its iterations run: private delta
  // buffers plus per-depth scratch so the recursion allocates nothing.
  struct Lane {
    // SPARSE deltas. A deal walks one runout, so a lane touches a small
    // fraction of the store per batch; a dense copy per lane would cost
    // (lanes + 1) x the store, which on a flop tree is the whole box. Each
    // storage group touched this batch gets one zeroed block of
    // actions x rows floats in every arena below, at the same block offset,
    // allocated on first touch (touch()) and released by the reset that
    // starts the next batch. Bitwise neutral against a dense copy: an
    // untouched cell held +0.0f, and the master never holds -0.0f (nothing
    // multiplies it and a sum from +0.0f cannot round to -0.0f), so skipping
    // the add of that +0.0f changes no bit.
    // Same interleaved row-major layout as the master: a block holds
    // 2 x actions x rows floats, {regret, strategy sum} per cell.
    std::vector<float> delta;
    // Conditioned-EV accumulators, allocated only for team solves: value
    // numerators per cell and, in the cell's second half at action 0, the
    // row's reach denominator.
    std::vector<float> ev_delta;
    // PINNED hero: no blocks at all. A traversal touches a few hundred
    // cells scattered over the whole store, so a lane keeps one sequential
    // log of {cell, regret delta, strategy delta} entries in append order
    // (a zero-miss store per entry), and the fold partitions it by cell
    // range once, stably, so shard s reads this lane's entries for its
    // range in append order.
    std::vector<LogEntry> log;
    std::vector<LogEntry> sorted;           // the log partitioned by shard
    std::vector<std::size_t> shard_begin;   // S + 1 offsets into `sorted`
    // Row EVs (SampledConfig::row_ev): a second log of the same shape, one
    // entry per visit to one of the hero's own nodes - {the row's first cell,
    // the node's sampled value, the visit's weight} - folded into ev_store_
    // exactly as `log` is folded into the master.
    std::vector<LogEntry> ev_log;
    std::vector<LogEntry> ev_sorted;
    std::vector<std::size_t> ev_shard_begin;
    // The root street's rows (fold_hot): this batch's sums per hot cell,
    // {regret, strategy weight} and, on a row's first cell with row EVs,
    // {value, weight}; which rows the batch touched, and the list of them.
    // Every untouched row is zero.
    std::vector<double> hot;
    std::vector<double> hot_ev;
    std::vector<std::uint8_t> hot_seen;
    std::vector<HotRow> hot_rows;
    std::vector<std::uint32_t> block_of;  // per storage group: arena offset, kNoBlock if untouched
    std::vector<std::uint32_t> touched;   // groups touched this batch, in first-touch order
    // `touched` split by fold shard after the join, so shard s can walk this
    // lane's groups without scanning the whole list. Order within a shard is
    // first-touch order; it does not matter for the bits (cells of different
    // groups are independent) and is kept only so the walk is reproducible.
    std::vector<std::vector<std::uint32_t>> shard_touched;
    Deal deal;
    std::vector<std::uint32_t> strengths;
    std::vector<float> hero_root;                  // masked root reach
    std::vector<std::uint32_t> blocked;            // hero hands colliding with the deal
    std::vector<std::vector<float>> class_sigma;   // per depth: A*rows action-major
    std::vector<std::uint32_t> team_rows;          // per-hand joint row scratch
    std::vector<std::vector<float>> mate_stack;    // per depth: H mate reach
    std::vector<std::vector<float>> sigma_stack;   // per depth: A*H action-major
    std::vector<std::vector<float>> child_stack;   // per depth: A*H child values
    std::vector<std::vector<float>> reach_stack;   // per depth: H hero reach
    std::vector<std::vector<float>> value_stack;   // per depth: H out values
  };

  void run_iteration(std::uint64_t t, Lane& lane);
  // The pinned-hero iteration: one deal for every seat (in proportion to
  // their ranges under range dealing), then one scalar walk per training
  // seat. Returns the deal's importance weight through the log entries.
  void run_iteration_pinned(std::uint64_t t, Lane& lane);
  // The scalar walk. `opp_w` is the weight the values carry: the deal's
  // importance weight times, under chance sampling, the other seats'
  // strategy along the path (under external sampling their actions are
  // sampled and the weight stays the deal's). Regrets accumulate at the
  // hero's nodes; the AVERAGE STRATEGY accumulates at the other seats'
  // nodes, weighted by opp_w times their strategy - standard external-
  // sampling MCCFR, and the same rule under chance sampling so that both
  // schemes share one estimator. That weight is the actor's own reach
  // times, at three or more seats, the remaining seats' reach (Pluribus's
  // approximation; exact heads-up). Accumulating at the hero's own nodes
  // instead was measured to freeze the average below any opponent action
  // whose probability reached zero (Leduc stuck at 5% of pot). Returns the
  // hero's value.
  double traverse_pinned(NodeId id, int hero, Lane& lane, std::uint64_t t, double opp_w,
                         int chance_depth);
  // The responder's walk (respond_to): traverse_pinned with the other seats
  // read from the source's average rows and the hero's own average
  // accumulated at its own nodes, weighted by `opp_w * own` - `own` being the
  // product of the hero's strategy along the path. Same log, same fold, same
  // root-street sums.
  double traverse_response(NodeId id, int hero, Lane& lane, std::uint64_t t, double opp_w,
                           double own, int chance_depth);
  // The source's average row for `hand` at decision node `id`, as
  // pinned_sigma reads its own: strategy sums over their total, uniform
  // where nothing accumulated.
  void source_sigma(NodeId id, std::uint16_t actions, std::uint32_t hand, float* out) const;
  // One deal of rate_response: every profile at once. `w[0]` is the weight of
  // the path under the source's profile, `w[1 + i]` under the profile where
  // seat i alone plays its responder's pure readout and `w[1 + N + i]` its
  // average strategy; `out[q]`, `out[N + q]` and `out[2N + q]` take seat q's
  // payoff under the source's profile and under its own two.
  void rate_walk(NodeId id, const double* w, const Deal& deal,
                 const std::vector<std::uint32_t>& strengths, int chance_depth,
                 std::vector<double>& pinned_scratch, double* out) const;
  // Fold the lanes' logs into the master, parallel over cell-range shards,
  // lanes in lane order and entries in append order inside each; with row
  // EVs on, the EV logs into ev_store_ the same way. Then the root street's
  // rows (fold_hot).
  void fold_logs(float weight);
  // One kind of log into one store: `weight` multiplies both of an entry's
  // values (a regret and a strategy weight, or a row's value and its weight).
  void fold_one(float weight, std::vector<LogEntry> Lane::*log,
                std::vector<LogEntry> Lane::*sorted, std::vector<std::size_t> Lane::*begin,
                std::vector<float>& target);
  // THE ROOT STREET'S ROWS ARE SUMMED BEFORE THE MASTER SEES THEM (pinned
  // hero). The master's sums are floats that grow with the square of the deal
  // count (the linear weight), so after N visits one more visit is 2/N of a
  // row's sum, and past about 2^24 visits that is under half an ulp: folded
  // one log entry at a time, such a row stops moving. The rows above the
  // first deal are the ones that get there, because every deal of the solve
  // walks them - measured on a three-way flop at 1.43 billion deals, where a
  // narrow range's root rows had taken over a hundred million visits each:
  // the row weights came out 46% short, the row EVs 1.85 times too big, and
  // the strategy sums had stopped following the solve.
  //
  // So those rows never enter a lane's log. A lane keeps their sums for the
  // batch in double (`Lane::hot`), fold_hot adds the lanes' sums in lane
  // order, and the master takes ONE float addition a cell a batch - deals /
  // batch additions over a solve, each thousands of visits wide. Bitwise the
  // same at any thread count for the reason the log is: a lane's order is its
  // own, and the lanes are added in lane order. Rows below a deal still go
  // through the log; a row there takes at most a deal's share of the visits
  // (a 49th on a hold'em turn), a few million at the worker's deal cap.
  //
  // `hot_cells` is how many cells that is - the root street's distinct
  // storage groups - or 0 when it is more than kMaxHotCells, where the rows
  // are too many for any of them to be visited that often and the dense
  // sums would cost more than they save. `hot_bytes` is what the solver
  // holds for them (the memory estimator's index term counts it).
  static constexpr std::size_t kMaxHotCells = std::size_t{1} << 20;
  void fold_hot(float weight);

 public:
  static std::size_t hot_cells(const Game& game, const InfosetIndexer& indexer);
  static std::size_t hot_bytes(std::size_t cells, std::size_t lanes, bool row_ev);

 private:
  // The lane's delta block for decision node d, allocating (zeroed, in every
  // arena) on the batch's first touch. Take pointers from it only AFTER a
  // node's descent into its children: a child's first touch can grow the
  // arenas and move them.
  std::size_t touch(Lane& lane, std::uint32_t decision_index);
  std::size_t group_cells(std::uint32_t group) const;
  // Counterfactual values for `hero`'s hands at `id` under the lane's deal,
  // scaled by the pinned opponents' reach `opp_w`. Writes into out (length =
  // hero hands).
  // A TEAM partner's policy conditions on the hero's hand, and the hero is
  // vectorized here - so a partner node's sigma is a VECTOR over hero
  // hands. It folds into the returned values AFTER that node's descent
  // (values are elementwise-linear in the weights), which keeps the child
  // values counterfactual for the partner and powers the two-sided team
  // update at its node.
  // mate_reach: per-hero-hand product of the partner's sigmas along the
  // path (null = all ones, and always null without a team). Strategy sums
  // at team nodes are weighted by BOTH seats' reach so the stored mass
  // measures how often each (own, partner) conditioning actually reaches
  // the node - that is what makes the exported marginal a real
  // reach-weighted average and the rollup's weight an honest reach signal.
  // Regret updates never use it: counterfactual weights exclude the
  // actor's own side.
  void traverse(NodeId id, int hero, Lane& lane, double opp_w,
                const std::vector<float>& hero_reach, const float* mate_reach,
                int chance_depth, int depth, std::vector<float>& out);

  // Sigma for one pinned actor at `node` holding `hand` (partner-aware for
  // team seats, frozen-aware for frozen seats), written into out[actions].
  void pinned_sigma(NodeId node, int actor, const Deal& deal, float* out) const;
  // chance_depth indexes deal.board exactly as traverse does: a postflop tree
  // has a chance level per remaining street, so the walk must advance it.
  void ev_walk(NodeId id, double weight, const Deal& deal,
               const std::vector<std::uint32_t>& strengths, int chance_depth,
               std::vector<double>& pinned_scratch, std::vector<double>& ev) const;


  const Game& game_;
  const DealGame& deals_;
  SampledConfig config_;
  AgentMap agents_;
  InfosetLayout layout_;
  // The storage quotient (solver/infoset_indexer.hpp): `indexer_.map(d)[hand]`
  // is the storage row a hand reads and writes at decision node d. The two
  // per-node arrays below are copied out of it once, so the hot paths index
  // flat vectors exactly as they did before the seam existed.
  InfosetIndexer indexer_;
  std::vector<std::size_t> store_offset_;    // by decision_index
  std::vector<std::uint32_t> store_hands_;   // by decision_index: rows (buckets, classes or hands)
  std::vector<std::uint32_t> store_cells_;   // by decision_index: actions x rows
  std::size_t store_total_ = 0;
  // Team state. joint_class_[own * H + partner] -> joint storage row
  // (0xFFFFFFFF on overlapping pairs); sized only when a team exists.
  std::vector<std::uint32_t> joint_class_;
  int joint_classes_ = 0;
  int universe_hands_ = 0;
  // Unaware mode: frozen hand-major average-strategy rows per node id for
  // the seats in frozen_seat_; empty vectors elsewhere.
  std::vector<std::vector<float>> frozen_rows_;
  std::vector<bool> frozen_seat_;
  // The master store: store_[2*cell + kRegret] and store_[2*cell + kStrat]
  // with cell = offset + row*actions + a (see cell_index). Conditioned EVs
  // for team nodes live in ev_store_ the same way, allocated only when a
  // team exists: ev_store_[2*cell + kRegret] accumulates reach-weighted
  // TEAM values per action, ev_store_[2*cell(row, 0) + kStrat] the row's
  // reach mass, both under the same linear discount as the strategy sums.
  // Their ratio is the reach-weighted average team EV of taking that action
  // from that (own, partner) infoset - what team_rollup ships.
  //
  // ROW EVs (SampledConfig::row_ev, pinned hero; never with a team, which the
  // pinned hero refuses) use the same array in the same layout, on each
  // row's FIRST cell only: ev_store_[2*cell(row, 0) + kRegret] accumulates,
  // over the hero's own visits to the row, the node's sampled value times
  // the visit's weight, and ev_store_[2*cell(row, 0) + kStrat] the weight.
  // An action's summed value is that value sum plus the action's regret sum
  // in store_ (a visit folds vals[a] - v there at the same weight, and a
  // regret sum is never floored or rescaled), so
  //   EV(row, a) = (ev_store_ value sum + store_ regret of (row, a)) / weight
  // in the utility convention (share of the final pot minus the seat's
  // post-root commitment), averaged over the iterates and over the hands
  // sharing the row. The other cells of the array stay zero: it is sized
  // like the master so the checkpoint, the canonical accessors and the fold
  // are the team accumulators' own, at the price of the memory.
  static constexpr std::size_t kRegret = 0;
  static constexpr std::size_t kStrat = 1;
  std::vector<float> store_;
  std::vector<float> ev_store_;
  std::vector<std::uint16_t> store_actions_;  // by decision_index
  // The pinned walk's own copy of the tree: one 24-byte entry per node id,
  // holding exactly what the walk reads at a decision or chance node - where
  // the node's storage rows start, which hand->row map it reads, and the
  // board for a chance node's child index - so a decision costs one read of
  // this array and one of the store, where the shared tree spends a 136-byte
  // Node plus the per-decision offset and map arrays (2.8M nodes and 1.1M
  // decisions on the PLO proxy flop, none of it cache-resident). A layout,
  // not an algorithm: every value the walk computes is bitwise the same.
  // Terminals still read the full Node (fold payoffs, the showdown).
  struct WalkNode {
    std::uint64_t aux = 0;          // chance: board_mask; decision: 1 + its first hot cell, or 0
    std::uint32_t first_child = 0;
    std::uint32_t row_base = 0;     // decision: the node's first store cell
    std::uint32_t map = 0;          // decision: map index, in units of num_hands
    std::uint16_t num_children = 0;
    std::uint8_t kind = 0;          // a WalkKind
    std::uint8_t actor = 0;         // decision: the seat to act
  };
  enum WalkKind : std::uint8_t {
    kWalkDecision = 0,
    kWalkChance = 1,      // children are one per undealt card, ascending: index by popcount
    kWalkChanceScan = 2,  // any other chance layout: find the child in the shared tree
    kWalkTerminal = 3,
  };
  std::vector<WalkNode> walk_;  // pinned hero only
  // A responder's source (respond_to), and per node id where the SOURCE keeps
  // a decision's rows: its first store cell and its hand->row map, the two
  // WalkNode fields, read from the source's own indexer so the two solvers
  // may be laid out differently.
  struct SourceRows {
    std::uint32_t row_base = 0;
    std::uint32_t map = 0;
  };
  const SampledCfrSolver* respond_source_ = nullptr;
  std::uint64_t response_base_ = 0;  // the source's iterations a warm start began from
  float response_strat_scale_ = 1.0f;  // seats - 1: see traverse_response
  std::vector<SourceRows> source_rows_;
  // One canonical (action-major per group) half of an interleaved array.
  std::vector<float> canonical(const std::vector<float>& interleaved, std::size_t half) const;
  static std::size_t cell_index(std::size_t offset, std::uint16_t actions, std::size_t row,
                                std::size_t a) {
    return offset + row * actions + a;
  }
  std::vector<Lane> lanes_;
  // The root street's rows (fold_hot): how many cells, the store cell each
  // folds into, and the batch's totals over the lanes.
  std::size_t hot_cells_ = 0;
  std::vector<std::uint32_t> hot_cell_;
  std::vector<double> hot_total_;
  std::vector<double> hot_ev_total_;
  std::vector<std::uint8_t> hot_seen_;
  std::vector<HotRow> hot_rows_;
  // The lane's sums for one hot row, marked touched on its first visit of
  // the batch.
  static double* hot_row(Lane& lane, std::size_t hb, std::uint16_t actions) {
    if (!lane.hot_seen[hb]) {
      lane.hot_seen[hb] = 1;
      lane.hot_rows.push_back({static_cast<std::uint32_t>(hb), actions});
    }
    return lane.hot.data() + 2 * hb;
  }
  // The fold runs in parallel over contiguous GROUP ranges (fold shards),
  // balanced on cells. Shard s adds lanes 0..L-1 in lane order for every
  // group in its range, so per cell the addition order is exactly the
  // serial fold's, whatever the shard count or the thread assignment.
  std::vector<std::uint32_t> group_shard_;  // per storage group
  int fold_shards_ = 1;
  std::size_t shard_cells_ = 1;  // pinned mode: cells per fold shard
  bool pinned_ = false;
  bool external_ = false;
  bool row_ev_ = false;
  // The largest log one lane held at a fold, over the run: what the memory
  // estimator's pinned-lane term must bound (tests/test_sampled_pinned.cpp).
  std::size_t max_log_entries_ = 0;
  std::size_t max_ev_log_entries_ = 0;
  std::unique_ptr<ThreadPool> pool_;
  QreConfig qre_{};  // never enabled here; StrategySource contract only
  std::uint64_t t_ = 0;
  int max_depth_ = 0;
};

}  // namespace engine
