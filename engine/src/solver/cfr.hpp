#pragma once
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <mutex>
#include <vector>

#include "game/game.hpp"
#include "solver/fork_plan.hpp"
#include "solver/updates.hpp"
#include "util/parallel.hpp"

namespace engine {

struct InfosetIndexer;

// Flat storage layout for cumulative regrets and cumulative strategy.
// For decision node d (dense decision_index) with H actor hands and A
// actions, values live at node_offset[d] + action * H + hand. Both arrays
// share this layout. This is the hot data; keep it flat f32 - CFR is
// memory-latency-bound and pointer-chasing here would dominate runtime.
//
// ACTION-MAJOR, not hand-major, and that is load-bearing. Every hot loop in
// the traversal walks hands for a FIXED action - accumulate a child's values
// into one action's regrets, weight one action's reach, fold one action's
// strategy into the average. Hand-major made all of those a stride-A scatter
// across the hand universe, which is both cache-hostile and unvectorizable.
// Action-major makes them contiguous runs of H floats. The only loop that
// wants the other order is the per-hand normalization in regret matching,
// and that is A elements wide (2-5), so it loses far less than the hot
// loops gain.
//
// average_strategy() and current_strategy() still EMIT hand-major rows -
// that is the public contract every consumer (artifact writer, best
// response) reads - so this layout stays internal to the solver.
struct InfosetLayout {
  std::vector<std::size_t> node_offset;  // by decision_index
  std::vector<std::uint32_t> node_hands;
  std::vector<std::uint16_t> node_actions;
  std::size_t total = 0;

  // Decision nodes inside suit-isomorphic MEMBER subtrees own no storage:
  // their data is the representative's, read through Game::iso_rep(). They
  // carry node_hands == 0 and this sentinel offset; nothing may form a
  // pointer from it.
  static constexpr std::size_t kNoOffset = static_cast<std::size_t>(-1);

  static InfosetLayout build(const Game& game);
};

// Upper bound on scratch arenas checked out at once: every worker can be
// nested one level per fork a path takes (ForkPlan::max_levels for the tree
// being solved), plus the traversal the caller itself started. This is what
// the memory estimator budgets for.
int max_live_arenas(int threads, int fork_levels);

class CfrSolver {
 public:
  // `threads` follows the config convention (0 = one per hardware thread,
  // negative = leave that many cores free). Traversal parallelism is
  // arithmetically identical to the single-threaded path: sibling subtrees
  // touch disjoint regret ranges, and every cross-child accumulation still
  // happens serially in child order after the join. Same config, same
  // thread count or not, same numbers.
  CfrSolver(const Game& game, UpdateConfig update, int threads = 1,
            RecalcConfig recalc = {}, SamplingConfig sampling = {}, QreConfig qre = {});

  // Run `iterations` full iterations (one traversal per seat each) and leave
  // the solver readable: any deferred DCFR discount is settled before this
  // returns, so callers see exactly the state an eager per-iteration sweep
  // would have left.
  void run(std::uint64_t iterations);
  std::uint64_t iteration() const { return t_; }

  // Average strategy at a decision node: row-major [hand][action] - the
  // transpose of the internal storage, kept because that is what the
  // artifact writer and the best-response pass consume. Rows sum to 1
  // (uniform when the strategy sum is all zero). A suit-isomorphic member
  // node transparently returns its representative's rows with the hands
  // relabeled - callers cannot tell the difference, which is the whole
  // compatibility story for isomorphism.
  void average_strategy(NodeId node, std::vector<float>& out) const;

  // Current (regret-matched) strategy, same shape.
  void current_strategy(NodeId node, std::vector<float>& out) const;

  const InfosetLayout& layout() const { return layout_; }
  const Game& game() const { return game_; }
  // The regularization in force. Read by the best-response pass, which needs
  // the same lambda schedule to measure the QRE gap the solve is minimizing.
  const QreConfig& qre() const { return qre_; }

  // Has lambda finished annealing? A caller stopping on plain (unregularized)
  // exploitability must not fire while this is false - the strategy being
  // rated is still on its way to a different lambda. Mirrors sampling_exact().
  bool qre_annealed() const { return qre_.annealed(t_); }
  // Shared with the best-response pass so one solve owns one set of threads.
  ThreadPool& pool() const { return *pool_; }

  // Subtree traversals the recalc schedule skipped (0 when disabled).
  // Observability, and what keeps the recalc tests non-vacuous.
  std::uint64_t recalc_skips() const {
    return recalc_skips_.load(std::memory_order_relaxed);
  }

  // Chance-node children NOT traversed because sampling left them out (0
  // when sampling is off). Keeps the sampling tests non-vacuous, the same
  // way recalc_skips() does for the schedule.
  std::uint64_t sampling_skips() const {
    return sampling_skips_.load(std::memory_order_relaxed);
  }

  // Is the solver enumerating exactly right now? The caller's accuracy stop
  // must not fire while this is false.
  bool sampling_exact() const { return sampling_.exact_at(t_); }

  // Feed the schedule the measured per-player exploitability (chips) from
  // the caller's latest best-response checkpoint. Until the first call the
  // budget is zero and nothing is ever skipped, so a caller that never
  // checkpoints gets plain CFR. Deterministic: best response itself is
  // bit-identical at any thread count.
  void set_recalc_budget(double exploitable_chips);

  // Scratch arenas this solver has allocated so far: the peak number of
  // traversals that were in flight at once. What the memory estimator's
  // workspace ceiling has to stay above (tests/test_memory.cpp). Call it
  // between runs, not during one.
  std::size_t arenas_created() const { return arenas_.size(); }

  // Solve the ABSTRACT game: at every decision node where `ties` has fewer
  // rows than hands, the hands of one row play one strategy. Regret matching
  // reads the sum of the row's members' regrets and both strategy accessors
  // the sum of their strategy sums, which is CFR on the abstraction with
  // every chance outcome enumerated (no sampling noise): what the
  // abstraction can reach, rated by the exact best response. A measuring
  // instrument for tools/bucket_probe.cpp, never on a product path.
  //
  // A bucket's regret is the sum of its members' per-hand regrets, which the
  // per-cell updates keep true as long as nothing acts on a cell's own sign:
  // DCFR's discount picks its factor by the sign of the bucket's SUM on a
  // tied node (pay_discount), and CFR+, whose clamp is per cell, is refused.
  // Set before the first run(); the indexer must outlive the solver, and its
  // maps must be keyed by this game's hands. Null (the default) is the
  // solver bit for bit.
  void tie_rows(const InfosetIndexer* ties);

  // Hold decision nodes at a fixed strategy: `rows` is by decision_index,
  // each entry empty (the node is solved as usual) or that node's strategy
  // hand-major [hand][action], node hands x actions. A frozen node plays its
  // rows on every iteration, accumulates neither regret nor strategy, and
  // both accessors return the rows as given. Freeze every decision of the
  // root street and CFR below it solves each subgame against the reach the
  // frozen strategy sends it: every subgame re-solved at once, with the
  // ranges taken as given (the unsafe re-solve). A measuring instrument for
  // tools/bucket_probe.cpp's --resolve, never on a product path.
  // Set before the first run(); no frozen node may be a suit-isomorphic
  // member (they own no rows), and QRE is refused (its reward charge reads a
  // strategy the node is not learning). Empty (the default) is the solver
  // bit for bit.
  void freeze_rows(std::vector<std::vector<float>> rows);

  // Estimated bytes for regrets + strategy sums under this layout.
  static std::size_t state_bytes(const Game& game, Precision precision = Precision::F32);

  // Estimated bytes for the chance-child recalc schedule: the per-node base
  // index, the slot array, and the value/reach caches the slots fill in.
  // Lives here rather than in the estimator because RecalcSlot is private -
  // the sizing has to sit next to the struct it sizes or it drifts from it.
  static std::size_t recalc_state_bytes(const Game& game, bool enabled);

 private:
  // Scratch buffers for one in-flight traversal, keyed by (depth, slot).
  // A forked subtree gets its own arena: the parent holds references into
  // its own slots across the recursive call, so arenas are never shared.
  struct Arena {
    std::vector<std::vector<float>> slots;
  };
  // Checks an arena out for the lifetime of a forked subtree.
  class ArenaLease {
   public:
    explicit ArenaLease(CfrSolver& solver) : solver_(solver), arena_(solver.acquire_arena()) {}
    ~ArenaLease() { solver_.release_arena(arena_); }
    ArenaLease(const ArenaLease&) = delete;
    ArenaLease& operator=(const ArenaLease&) = delete;
    Arena& operator*() const { return *arena_; }

   private:
    CfrSolver& solver_;
    Arena* arena_;
  };

  // What a forking node hands each child: its own copy of every seat's reach
  // and its own output buffer, so sibling subtrees never touch each other.
  // They come from a pool and go back to it when the parent has folded the
  // children in, because a fresh pair of vectors per child per visit is a
  // heap block of hands-wide floats each time: nothing at hold'em's thousand
  // hands, megabytes at Omaha's hundred thousand, taken and returned from
  // every thread at once (the same cost the PLO terminals paid until they
  // kept one buffer per thread). Which buffer a child gets changes no result:
  // the reach is copied over whole and every branch of traverse_impl sizes
  // and writes `out` before anything reads it, exactly as it must for the
  // serial walk's reused arena slot.
  struct ForkChild {
    std::vector<std::vector<float>> reach;
    std::vector<float> out;
  };
  // The children of one forking node, checked out for that visit.
  class ForkLease {
   public:
    ForkLease(CfrSolver& solver, int children) : solver_(solver) {
      if (children > 0) solver_.acquire_fork_children(children, children_);
    }
    ~ForkLease() {
      if (!children_.empty()) solver_.release_fork_children(children_);
    }
    ForkLease(const ForkLease&) = delete;
    ForkLease& operator=(const ForkLease&) = delete;
    ForkChild& operator[](std::size_t c) const { return *children_[c]; }

   private:
    CfrSolver& solver_;
    std::vector<ForkChild*> children_;
  };

  void iterate();
  // Apply every discount owed for iterations (stamp, upto] to one decision
  // node's regrets and strategy sums, and stamp it paid through `upto`.
  void pay_discount(std::uint32_t decision_index, std::uint32_t upto);
  // Settle discounts everywhere they have not already been paid.
  void flush_discounts();
  Arena* acquire_arena();
  void release_arena(Arena* arena);
  void acquire_fork_children(int count, std::vector<ForkChild*>& into);
  void release_fork_children(const std::vector<ForkChild*>& from);

  // The abstract game's rows, per decision node (tie_rows): the probability
  // rows of `values` (action-major, hands wide) summed over each row's
  // members, normalized, positive part of the SUM first when `positive_part`.
  // Out is rows x actions, row-major.
  void tied_rows(std::uint32_t decision_index, const float* values, std::uint32_t hands,
                 std::uint16_t actions, bool positive_part, std::vector<float>& out) const;
  bool tied(std::uint32_t decision_index, std::uint32_t hands) const;

  const Game& game_;
  UpdateConfig update_;
  QreConfig qre_;
  const InfosetIndexer* ties_ = nullptr;
  InfosetLayout layout_;
  std::vector<float> regrets_;
  // Strategy sums, in exactly one of two representations (see Precision).
  // F32: strat_sum_ holds true values, strat_q_ is empty.
  // I16: strat_q_ holds true/strat_scale_[node], strat_sum_ is empty.
  std::vector<float> strat_sum_;
  std::vector<std::uint16_t> strat_q_;
  // Per decision node. `strat_scale_` is chosen only to keep the accumulator
  // in range - it never has to be accurate, because every consumer goes
  // through row_from_action_major, which normalizes each row by its own sum
  // and cancels it. `strat_bound_` is an upper bound on the node's largest
  // true cell, maintained in O(1) per visit, and is what lets the hot loop
  // add without any per-cell overflow check.
  std::vector<float> strat_scale_;
  std::vector<float> strat_bound_;
  // Halve every stored cell and double the scale until this iteration's
  // largest possible addition cannot overflow. Amortized O(1): each call
  // doubles the headroom, and the discounted sum it tracks is bounded.
  void strat_reserve_headroom(std::uint32_t decision_index, float max_add);
  std::uint64_t t_ = 0;
  std::unique_ptr<ThreadPool> pool_;
  // Where a traversal splits across the pool. Placement never changes a
  // result, only how the same arithmetic is scheduled.
  ForkPlan fork_plan_;

  // Deferred DCFR discount.
  //
  // Applying it as its own sweep over every regret and strategy entry costs
  // 13% of an iteration on a turn tree and 18% on a flop tree - pure memory
  // traffic over data nothing else is touching at that moment. Instead the
  // factors owed for each iteration are recorded here, and a decision node
  // pays everything it owes on its next visit, when its rows are already in
  // cache for regret matching.
  //
  // The recalc schedule means a node can miss SEVERAL iterations' discounts,
  // so the history is per iteration (entry t = factors owed after iteration
  // t; (1,1,1) when the rule has none - multiplying by exactly 1.0f is a
  // bit-exact no-op). Catch-up compounds the missed factors into one product
  // per sign before the memory pass; that is valid because a node's regret
  // signs cannot change while it is not being visited, and it keeps the pass
  // O(row) regardless of how many iterations were missed. With recalc off a
  // node never misses more than one, the product is a single factor, and the
  // result is bit-for-bit the old eager sweep.
  struct DiscountFactors {
    float pos = 1.0f;
    float neg = 1.0f;
    float strat = 1.0f;
  };
  std::vector<DiscountFactors> discount_history_;  // index = iteration, entry 0 unused
  std::vector<std::uint32_t> discount_stamp_;      // by decision_index: paid through

  // Returns counterfactual values for `seat`'s hands at `node`. Whether the
  // children run on the pool is fork_plan_'s call, per node.
  void traverse_impl(NodeId node, int seat, int depth,
                     std::vector<std::vector<float>>& reach,
                     std::vector<float>& out, Arena& arena);

  std::vector<float>& scratch(Arena& arena, int depth, int slot);

  std::size_t arena_slots_ = 0;
  std::mutex arena_mu_;
  std::vector<std::unique_ptr<Arena>> arenas_;
  std::vector<Arena*> free_arenas_;
  std::mutex fork_mu_;
  std::vector<std::unique_ptr<ForkChild>> fork_children_;
  std::vector<ForkChild*> free_fork_children_;

  // ---- chance-child recalc schedule (see RecalcConfig) -------------------
  // One slot per chance-node child, per traversing seat: the child's cached
  // value vector (post blocked-hand zeroing, so a skip folds it in with a
  // single unconditional accumulate), a snapshot of the opponent reach that
  // produced it (the returned values depend on nothing else above the node),
  // and the doubling revisit period. Slots for one chance node are
  // contiguous at recalc_base_[node] + child.
  struct RecalcSlot {
    std::vector<float> value[2];
    std::vector<float> reach_snap[2];
    float movement[2] = {0.0f, 0.0f};  // value drift measured at the last revisit
    float snap_l1[2] = {0.0f, 0.0f};
    std::uint32_t next_due[2] = {0, 0};
    std::uint16_t period[2] = {1, 1};
    bool valid[2] = {false, false};
  };
  // Revisit the child now, or fold in its cache? Deterministic: every input
  // is a traversal value that is itself bit-identical at any thread count.
  bool recalc_should_skip(const RecalcSlot& slot, int seat,
                          const std::vector<float>& opp_reach) const;
  // After a full traversal of the child: update period from value movement,
  // then cache the (already blocked-hand-zeroed) values and the reach.
  void recalc_store(RecalcSlot& slot, int seat, const std::vector<float>& child_vals,
                    const std::vector<float>& opp_reach);

  // Suit-isomorphism fold lists: for each chance node (by NodeId, kNoIndex
  // when it has none), for each of its children, the hand-gather maps of the
  // member children collapsed into it. A rep child's values are folded once
  // for itself and once per member through the gather.
  std::vector<std::uint32_t> iso_base_;
  std::vector<std::vector<const std::vector<std::uint16_t>*>> iso_members_;

  void strategy_rows(NodeId node, bool current, std::vector<float>& out) const;

  RecalcConfig recalc_config_;
  bool recalc_on_ = false;                    // enabled AND a 2-seat game
  std::vector<std::uint32_t> recalc_base_;    // by NodeId: first child's slot, or kNoIndex
  std::vector<RecalcSlot> recalc_;
  // aggressiveness * exploitable * Z / num_subtrees, refreshed by
  // set_recalc_budget. Z (the profile normalizer) converts the caller's
  // chips into the raw counterfactual-value scale the movements live in.
  // The controller state below is what makes stalls self-correcting.
  float recalc_threshold_ = 0.0f;
  double recalc_aggress_ = 0.0;      // set to margin at construction
  double recalc_last_e_ = 0.0;       // exploitability at the previous budget call
  std::uint64_t recalc_last_t_ = 0;  // iteration of the previous budget call
  std::atomic<std::uint64_t> recalc_skips_{0};

  // ---- chance sampling --------------------------------------------------
  // Declared last so adding them does not shift the offsets of the hot
  // members above. (Tested as a suspect for a regression that turned out to
  // be measurement noise; kept because appending is the right default for a
  // cold, optional field either way.)
  SamplingConfig sampling_;
  std::atomic<std::uint64_t> sampling_skips_{0};

  // ---- paired terminals -------------------------------------------------
  // By decision_index: the child positions of a fold and a showdown the game
  // values in one call (Game::fold_and_showdown_values), or -1 where the node
  // has no such pair or the game pairs nothing. Empty unless it does.
  struct TerminalPair {
    std::int8_t fold = -1;
    std::int8_t showdown = -1;
  };
  std::vector<TerminalPair> term_pair_;

  // ---- frozen rows (freeze_rows) ------------------------------------------
  // By decision_index; empty unless something is frozen, and an empty entry
  // is a node solved as usual. Last, like the other cold optional fields.
  std::vector<std::vector<float>> frozen_;
  bool frozen(std::uint32_t decision_index) const {
    return !frozen_.empty() && !frozen_[decision_index].empty();
  }
};

}  // namespace engine
