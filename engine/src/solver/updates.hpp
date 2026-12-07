#pragma once
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace engine {

enum class UpdateRule : std::uint8_t { RegretMatching, CfrPlus, Dcfr };

// Storage width for the two big per-(node, hand, action) arrays.
//
// CFR is memory-latency-bound with poor locality, so bytes per cell buys
// speed directly - this is the single biggest structural difference between
// this engine and jesolver, whose compression mode is on by DEFAULT and is
// sometimes faster than storing uncompressed. F32 is the reference and the
// Pio-gated path; I16 is opt-in.
//
// I16 applies to the STRATEGY SUMS only so far. That half is the safe half,
// and the reasons are worth stating because they do not carry over to
// regrets: strategy sums are accumulate-only from non-negative terms (so
// unsigned, and monotone between discounts), their DCFR discount is a single
// sign-independent factor, they are never read inside the traversal, and
// `row_from_action_major` normalizes every row by its own sum - which means
// a per-node scale CANCELS on read and no dequantization step exists at all.
// Regrets have none of those properties and are a separate pass.
enum class Precision : std::uint8_t { F32, I16 };

// The chance-child recalc schedule: stop re-traversing runout subtrees whose
// values have stopped moving, revisiting them on a doubling period instead.
// This is what makes solve cost sublinear in iterations on multistreet trees
// (Pio's set_recalc_accuracy plays the same role). It is an approximation -
// the accuracy stop stays honest because best response always walks the full
// tree - and it is DETERMINISTIC: every trigger is a function of traversal
// values that are themselves bit-identical at any thread count.
//
// The skip threshold is NOT a fixed epsilon. Freezing a subtree biases the
// values it feeds upward by roughly its own residual movement, so a fixed
// tolerance puts a floor under exploitability at that tolerance - measured:
// a loose fixed threshold stalled a 0.02%-target solve at 0.03-0.2% of pot
// and burned the whole iteration cap. Instead the caller feeds the solver
// its measured per-player exploitability at every checkpoint
// (set_recalc_budget), and a subtree may be skipped only while its last
// movement is small against THAT: frozen error stays a fraction of current
// exploitability, so the target is always reachable and skipping tightens
// itself exactly as the solve converges.
struct RecalcConfig {
  bool enabled = true;
  // Maximum aggressiveness of the skip threshold. The effective threshold is
  // aggressiveness * exploitable * Z / num_subtrees, and aggressiveness is
  // CONTROLLED, not fixed: it starts at `margin`, is cut hard whenever a
  // checkpoint shows convergence stalling, and relaxes back toward `margin`
  // while progress is healthy. Stalls therefore self-correct toward plain
  // CFR instead of wasting the iteration cap, which is exactly what a fixed
  // threshold was measured to do.
  float margin = 64.0f;
  float eps_reach = 1e-2f;  // relative opponent-reach drift forcing a revisit
  int max_period = 32;      // revisit at least this often (iterations)
  int warmup = 32;          // full traversals before any skipping
};

// Chance-node sampling. Traverse only `runouts` of a chance node's children
// per iteration and scale what comes back by n/m (Horvitz-Thompson), instead
// of enumerating all 48 or 49.
//
// The one theoretical argument for this over the recalc schedule: freezing a
// subtree is BIASED - it feeds stale values upward, which is why a fixed skip
// threshold was measured to put a floor under exploitability at exactly that
// threshold - whereas importance-weighted sampling is UNBIASED. The error is
// variance, which averages out, rather than bias, which does not.
//
// It is off by default and expected to LOSE on flop and turn trees, and that
// is not a bug in the implementation. This solver is vectorized over all
// hands with an exact gradient, and DCFR converges empirically like 1/T here
// (measured slope 0.99 on turns); sampling moves that into MCCFR's 1/sqrt(T)
// regime, which at a 0.02%-of-pot target loses badly. It exists for PREFLOP,
// where a tree has three chance levels and enumeration is not expensive but
// impossible.
//
// Mutually exclusive with the recalc schedule: the recalc cache stores
// full-enumeration values while a sampled iteration produces n/m-scaled ones,
// and recalc_store's movement metric would be measuring sampling noise, so
// the feedback controller would quarter its aggressiveness on pure noise.
struct SamplingConfig {
  bool enabled = false;
  int runouts = 12;  // m, per chance node, before annealing
  // Anneal m linearly up to full enumeration by this iteration. Annealing all
  // the way to EXACT is what guarantees the accuracy target stays reachable -
  // the same lesson the recalc fixed-threshold result taught, in a different
  // costume. 0 means never anneal (m stays put), which is a research setting
  // rather than a way to run a solve.
  std::uint64_t anneal_full_at = 2000;

  // Children to traverse at a chance node with `units` sampleable children
  // (representatives only - suit-isomorphic members ride on their rep) at
  // iteration t. A pure function of t, so it cannot introduce thread-order
  // dependence. Returns `units` when sampling is off or has annealed out,
  // which is the signal to take the plain enumeration path.
  int runouts_at(std::uint64_t t, int units) const {
    if (!enabled || units <= 0) return units;
    if (anneal_full_at == 0) return runouts < units ? runouts : units;
    if (t >= anneal_full_at) return units;
    const double frac = static_cast<double>(t) / static_cast<double>(anneal_full_at);
    const double m = static_cast<double>(runouts) +
                     (static_cast<double>(units) - static_cast<double>(runouts)) * frac;
    const int mi = static_cast<int>(m);
    if (mi >= units) return units;
    return mi < 1 ? 1 : mi;
  }

  // Has sampling annealed to exact enumeration? The accuracy stop must not
  // fire before this: exploitability is measured honestly (best response
  // always enumerates), but the average strategy being measured is still
  // noisy, so a lucky checkpoint could stop the solve at a strategy that is
  // not actually there.
  bool exact_at(std::uint64_t t) const {
    return !enabled || (anneal_full_at != 0 && t >= anneal_full_at);
  }
};

// Entropy-regularized CFR: the logit quantal response equilibrium (M7).
//
// A QRE is what you get when a player is only boundedly rational: instead of
// always taking the best action, they take action a with probability
// proportional to exp(lambda * Q(a)), where Q is the action's value in CHIPS.
// lambda = 0 is uniform random, lambda -> infinity recovers Nash. Per-seat
// lambda is the point of the feature - solving a good player against a weak
// one is the case Nash cannot express.
//
// It is implemented as a REWARD TRANSFORMATION rather than by replacing regret
// matching. The logit QRE is the saddle point of the entropy-regularized game
//
//     u(s0, s1) + (1/lambda0) H(s0) - (1/lambda1) H(s1)
//
// which is convex-concave over the sequence-form polytopes, so ordinary
// CFR/DCFR machinery applies unchanged and the AVERAGE strategy is still the
// answer. Concretely: each action's counterfactual value gets the regularizer
// added before regrets are accumulated, and nothing else in the solver moves.
// The alternative - deriving the strategy as a softmax over cumulative regrets
// - would have had to change both regret-matching implementations and every
// consumer of average_strategy()/current_strategy(); this does not.
//
// The regularizer is DILATED, i.e. scaled by the actor's compatible opponent
// reach pi(h) (Game::compat_weights). Counterfactual values carry pi(h) and
// softmax is not scale-invariant, so regularizing the raw counterfactual value
// would make effective rationality vary with opponent reach - hands the
// opponent rarely holds would drift toward uniform for no reason. Scaling by
// pi(h) is what makes one lambda mean the same thing at every infoset.
// The sampled-deal solver core's knobs. Distinct from SamplingConfig above,
// which subsamples chance children INSIDE CfrSolver's vectorized traversal;
// this one selects a different solver entirely (SampledCfrSolver), whose
// every iteration deals one concrete hand per seat plus a board and updates
// against that deal. `batch` iterations run against regrets frozen at batch
// start, partitioned over `lanes` fixed accumulation lanes; the result is a
// pure function of (seed, iterations, batch, lanes) at any thread count.
// Hand abstraction for the sampled core (solver/infoset_indexer.hpp): the
// storage rows at a decision node are BUCKETS of strategically similar hands
// rather than hands. Regrets and strategy sums pool across a bucket, which is
// what lets a sampler converge on hands it rarely deals (a 6-seat tight-range
// spot deals every opponent in range about never) and what makes a 3-way
// flop tree fit in memory at all. Buckets are per public board: a strength
// bucket on the river, an equity bucket on earlier streets. Deals, showdowns
// and chip conservation stay on real cards; only the storage is quotiented.
//
// Out of the vectorized core permanently - that core's whole value is the
// exact per-combo gradient - and never consulted by it.
struct AbstractionConfig {
  bool enabled = false;
  // "equity": quantiles of mean equity against a uniform opponent over every
  // completion of the board (deterministic, seedless). "histogram": seeded
  // k-means over a `bins`-bin histogram of those equities, which can tell a
  // draw from a made hand of the same mean equity. "moments": MonkerSolver's
  // pair - E[HS] (the same mean equity) in `flop`/`turn` strength quantiles,
  // crossed with `tiers` global quantiles of the second moment's spread
  // E[HS^2] - E[HS]^2 (a draw against a made hand of equal mean), bucket =
  // tiers * strength + tier. The river is strength quantiles under every
  // method (no runout left to have a spread over).
  // "levels": MonkerSolver's PLO layout (plo-bucketing.md 4.2-4.3) - EQUAL-
  // WIDTH strength levels of E[HS] (between the board's lowest and highest
  // hand on the flop, on the fixed 0..1 scale on the turn and river), and
  // inside each level `tiers` equal-count cuts of E[HS^2] on this board.
  // Monker's own tier cut points are fixed per level across boards and are
  // not known, so the tiers are an approximation of his; the levels are his
  // rule. PLO only.
  std::string method = "equity";
  // Buckets per street (strength quantiles under "moments", strength levels
  // under "levels"); 0 keeps per-hand rows on that street, and kClasses
  // stores one row per HAND CLASS of the game's own class scheme (PLO:
  // Monker's flush-only suit classes, plo-bucketing.md 4.1).
  static constexpr int kClasses = -1;
  int flop = 0;
  int turn = 0;
  int river = 0;
  int bins = 16;
  // "moments" only: second-feature tiers per strength bucket on flop and
  // turn. Rows on those streets are buckets x tiers.
  int tiers = 1;
  // A named bundle of the above: "monker_plo" = levels, 30 x 4 on flop and
  // turn and 30 on the river (Monker's omahaflop_30_4 / omahaturn_30_4 /
  // omahariver_30 layout). "monker" = moments, 30 strength quantiles on
  // every street, 4 tiers (30 x 4 on flop and turn, 30 on the river - the
  // decoded holdem*_30_4.ser / holdemriver_30.ser layout, see
  // tools/monker_ser.py). Explicit keys beside it override. Recorded so the
  // metadata says which preset a solve ran.
  std::string preset;
  std::uint64_t seed = 1;
  // Share one set of storage rows between runouts that are suit
  // permutations of each other under a permutation that fixes the root
  // board and every seat's range. An exact relabeling; off for the A/B.
  bool board_isomorphism = true;
};

// How the traversing seat walks the tree on the sampled core.
//   Vectorized  the hero carries a value per hand of its whole compact
//               universe (its dealt cards ignored, hands colliding with the
//               deal zeroed): one deal trains every hero hand at once, at
//               the cost of a per-hand vector at every node and a universe-
//               wide showdown at every terminal.
//   Pinned      the hero is dealt a hand like every other seat and the walk
//               is SCALAR: at each node it reads and writes the storage row
//               of its dealt hand (a bucket under hand abstraction). This is
//               MonkerSolver's shape - single-sample MCCFR in the abstract
//               game - and the reason it exists: a deal costs microseconds
//               instead of milliseconds, so bucket rows pool samples from
//               hundreds of thousands of deals a second.
enum class HeroMode : std::uint8_t { Vectorized, Pinned };

// What the OTHER seats do at their decision nodes during a hero's walk.
//   Chance    every action is enumerated, weighted by the actor's current
//             strategy (chance-sampled CFR: only the cards are sampled).
//   External  one action is sampled from the actor's current strategy
//             (external-sampling MCCFR); the hero still enumerates its own.
//             The sampled action's probability cancels against its own
//             sampling weight, so the walk carries no opponent reach.
enum class UpdateScheme : std::uint8_t { Chance, External };

struct SampledConfig {
  bool enabled = false;
  std::uint64_t seed = 20260830;
  HeroMode hero = HeroMode::Vectorized;
  UpdateScheme update = UpdateScheme::Chance;
  std::uint32_t batch = 512;
  std::uint32_t lanes = 16;
  // Contiguous group ranges the lane fold is split into, each folded by one
  // pool thread with the lanes applied in lane order. Any value produces the
  // same bits (cells never straddle a shard, and per cell the addition order
  // is still lane order), so this is a throughput knob only: 0 = one per
  // pool thread times four. Excluded from the solve key like `threads`.
  std::uint32_t fold_shards = 0;
  AbstractionConfig abstraction;
  // Deal the OPPONENTS of each hero traversal in proportion to their ranges
  // (DealGame::sample_hero_deal), one deal per hero per iteration, weighted
  // by the range masses the conditioning divided out. Off here so the
  // in-test solver stays the pinned original; the config parser turns it on
  // for postflop nlhe, where a tight range otherwise wastes almost every
  // deal. Games without the seam fall back to the shared uniform deal.
  bool range_deal = false;
  bool range_deal_explicit = false;
  // Solve one row per suit-symmetry class when the game reports a quotient
  // (169 preflop). Lossless there and a direct variance reduction - every
  // member combo's sample lands in the shared row. Identity when the game
  // reports none; `symmetry_explicit` records whether the config SET the
  // flag, so asking for symmetry on a game without one can refuse instead
  // of silently no-opping.
  bool symmetry = true;
  bool symmetry_explicit = false;
  // Negative-regret pruning on the PINNED hero's walk (algorithm.sampled.prune,
  // Pluribus's idea with a noise-relative cut and an unbiased weighting). On
  // a pruning iteration - drawn per iteration with `prune_probability` - the
  // hero does not walk an action whose regret is below -prune_ratio times
  // its row's summed positive regret: a regret that far below the actions
  // the row is playing is a dominated action, not one a regret matcher's
  // noise will bring back. (A cut in pots, independent of the row's own
  // regret scale, was measured first and cut equilibrium-mixed actions on
  // rows visited millions of times, whose regrets wander by far more than
  // any fixed number of pots: docs/plo-plan.md.) On a full iteration the cut
  // action is walked and every update below it is lifted by
  // 1 / (1 - prune_probability), so each update's expectation is the
  // unpruned walk's (SampledCfrSolver's hero branch says why that matters).
  // Such an action has probability zero, so the node's value is unchanged;
  // what is skipped is its subtree. Actions into a terminal are always
  // walked (they cost one read). 0 = off, and off is bitwise the solver
  // without this field.
  double prune_ratio = 0.0;
  double prune_probability = 0.95;
  // The hand-sharing pair from agents.partition, copied here at parse time
  // purely so the memory estimator can size the joint rows without a
  // SolveConfig dependency. Empty = no team.
  std::vector<int> partition_team;
};

struct QreConfig {
  bool enabled = false;
  // Per-seat rationality in units of 1/chips. Empty when disabled; the parser
  // requires a strictly positive entry per seat when it is not.
  std::vector<double> lambda;

  // Annealing turns QRE into a candidate Nash accelerator: lambda grows
  // geometrically from its configured value to lambda * anneal_factor by
  // iteration anneal_full_at, then holds. 0 = never anneal (the fixed-lambda
  // bounded-rationality product), which is the default.
  //
  // Same shape, and the same reason, as SamplingConfig::runouts_at: a pure
  // function of t, so it cannot introduce thread-order dependence.
  double anneal_factor = 1.0;
  std::uint64_t anneal_full_at = 0;

  // Floor applied to a strategy probability before log(). The regularizer's
  // gradient is -(1/lambda) log s, which diverges at the simplex boundary;
  // the convergence argument needs it finite. The consequence, stated rather
  // than hidden: the solve targets the QRE of a problem truncated at this
  // probability. At 1e-6 that is far below anything the artifact can even
  // represent (strategies quantize to u8), but it is an approximation.
  float min_prob = 1e-6f;

  double lambda_at(std::uint64_t t, int seat) const {
    const double base = lambda[static_cast<std::size_t>(seat)];
    if (anneal_full_at == 0 || anneal_factor <= 1.0) return base;
    if (t >= anneal_full_at) return base * anneal_factor;
    const double frac = static_cast<double>(t) / static_cast<double>(anneal_full_at);
    return base * std::pow(anneal_factor, frac);
  }

  // Has lambda stopped moving? The caller's NASH accuracy stop must not fire
  // while this is false - the same guarantee SamplingConfig::exact_at gives,
  // for the same reason: the strategy being rated is still on its way
  // somewhere else.
  bool annealed(std::uint64_t t) const {
    return !enabled || anneal_full_at == 0 || anneal_factor <= 1.0 || t >= anneal_full_at;
  }
};

struct UpdateConfig {
  UpdateRule rule = UpdateRule::Dcfr;
  // Storage width for regrets and strategy sums. Lives here rather than in a
  // constructor parameter so it threads through every existing call site
  // unchanged; it is an algorithm-level knob like the exponents below.
  Precision precision = Precision::F32;
  // DCFR discount exponents. alpha 1.5 / beta 0 (negative regrets decay
  // immediately) are the paper's values.
  //
  // gamma is the exponent on the STRATEGY-sum discount (t/(t+1))^gamma, and 3
  // is measured rather than inherited. It used to be 1.0 - plain linear
  // averaging - which was costing roughly HALF of every solve: the running
  // average kept early, badly-wrong iterations at a weight the equilibrium
  // never justifies, so exploitability spent hundreds of iterations grinding
  // them back out. Iterations to the same accuracy target, medians over the
  // standard board sets at tight ranges (`bench_boards.py --dcfr-gamma`):
  //
  //   family              gamma 1   gamma 3   gamma 4
  //   river,    0.02%         675       425       425
  //   turn,     0.02%        1225       585       590
  //   flop SPR 4, 0.3%        260       135       125
  //   flop SPR 7, 0.3%        565       255       235
  //   flop SPR 10, 0.3%       900       405       395
  //
  // Two properties decided the value. The saving does NOT decay with stack
  // depth the way the QRE homotopy's did - it is 2.1x at SPR 4 and 2.2x at
  // SPR 10 - and the curve is flat from 3 to 5 before degrading by 8, so 3
  // sits at the knee with margin on both sides. 4 is a few checkpoints better
  // on flop trees and slightly worse on rivers; 3 is also the value
  // postflop-solver independently ships, which is the tie-breaker.
  //
  // gamma is a pure iteration-count lever: the discount is one multiply per
  // cell either way, so per-iteration cost does not move and the wall-clock
  // win is exactly the iteration win. That is why the numbers above are
  // quoted as iterations - they are deterministic, and no A/B noise argument
  // applies to them.
  double alpha = 1.5;
  double beta = 0.0;
  double gamma = 3.0;

  // Weight applied to this iteration's strategy-sum contribution.
  // CFR+ uses linear weighting; DCFR handles averaging via discounting.
  double strategy_weight(std::uint64_t t) const {
    return rule == UpdateRule::CfrPlus ? static_cast<double>(t) : 1.0;
  }

  bool clamp_regrets() const { return rule == UpdateRule::CfrPlus; }

  // Post-iteration multiplicative discounts (DCFR only).
  bool discounts(std::uint64_t t, float& pos, float& neg, float& strat) const {
    if (rule != UpdateRule::Dcfr) return false;
    const double td = static_cast<double>(t);
    const double ta = std::pow(td, alpha);
    const double tb = std::pow(td, beta);
    pos = static_cast<float>(ta / (ta + 1.0));
    neg = static_cast<float>(tb / (tb + 1.0));
    strat = static_cast<float>(std::pow(td / (td + 1.0), gamma));
    return true;
  }
};

}  // namespace engine
