# htsolver roadmap

The durable copy of where this project is going, so no session loses the plot.
The full original spec lives in the engine bootstrap prompt (session plan file `~/.claude/plans/c-users-thejo-downloads-engine-bootstra-crispy-pike.md` on Josh's machine); this file is the repo-resident summary and is the one to keep updated.

## The goal product

htsolver replaces PioSolver in the HoldemTools pipeline.

- The watcher picks up a gametree job, solves it with **htsolver**, uploads schema-4 bundles, and frontend users browse the result in `/solutions` - exactly today's flow with Pio swapped out. The plumbing already exists: publish-mode `EngineCompareJob`s do this for river spots now.
- **BOTH delivery models, and this is a product requirement rather than a nice-to-have.** A precomputed library covers the common spots, AND users solve their own trees **on demand**. Do not plan as though precomputing removes the latency constraint - it does not, and a plan that assumes it will reach the wrong conclusion about what to optimize. On-demand means a user is waiting, which puts solve time in the product rather than in the compute budget.
- **The intended direction for that speed is GTO Wizard AI / Ruse-style depth-limited solving, explicitly, and the motivation is MULTIWAY.** Solving one street at a time with an estimated continuation value is the only published approach that makes 3+ player trees tractable at interactive speed; GTO Wizard's own figure for street-by-street solving is a **30000x complexity reduction**, and it is what lets them do 3-way spots at all. See `docs/perf-plan.md` for what they actually do and the routes to it.
  **Measured 2026-09-07 (M8d): the node-count win is real and larger than estimated (191844 -> 9 nodes on a flop tree, 4590 MB -> 13 MB), and the route has narrowed.** A depth-limit leaf must model the opponent's range rather than freeze it - a frozen per-hand value costs 43% of pot exploitable against an exact per-hand-pair matrix's 0.43% - and it must be zero-sum by construction. The exact matrix settles heads-up and does not scale past ~3 seats (`H^(N-1)`), so **multiway points at a counterfactual value network**, not at the Brown-Sandholm portfolio that was scheduled first.
- **jesolver-style optimization was the FIRST target only because it looked easier to implement, and it is now largely spent.** Five independent attacks were measured in one session and all came back neutral or negative - see M7.2. That is not a reason to abandon speed work; it is the reason the speed work moves to depth-limiting.
- Pio is retired once htsolver is trusted **as much or more than Pio**. Trust is earned through the `/compare` loop: every spot solvable by both, compared per hand, gated on cross-exploitability.
- htsolver's differentiators over Pio/Monker (the reason it exists): **QRE** (per-player rationality - *shipped, M7*; lambda fitting still to come), **3+ players** (NashConv, side pots), **configurable cooperation/collusion** (seat->agent partitions, payoff weights, Bayesian unknown-collusion). Everything else is table stakes.
- Hard boundaries that never change: the engine is a headless CLI with zero cloud/Firebase/GUI dependencies; artifacts are local files; upload/index/serving is the backend + watcher's job; Firebase is auth-only.

## Milestones

Done:

- **M0-M2** - engine skeleton, Kuhn (analytic equilibrium) and Leduc (convergence curve) gating in CI.
- **M3** - HU NLHE river Nash: vectorized CFR over the public tree, DCFR default, memory estimator + dry-run, Pio-style accuracy stop (`target_exploitable_pct`).
- **M4** - versioned `.hta` artifact (spec `docs/artifact-format.md`) + C# reader with committed round-trip fixture.
- **M5** - Pio validation harness (`watcher/engine_compare.py`). Primary gate = **cross-exploitability** (htsolver strategy loaded into Pio via set_strategy, rated by Pio's MES; never lock_node - locked nodes read 0.000). Per-hand L1/EV are diagnostics only (equilibria are not unique). `--solve-pio` builds the engine's exact tree in Pio over UPI, validated node-for-node. First pass 2026-08-25: 0.015 chips exploitable per Pio.
- **M6** - render path: schema-4 exporter, `/solutions` renders engine solves; hidden `/compare` workbench (side-by-side grids, ActionSummary, HandBreakdown, per-combo table, tree builder).
- **M6.5** - compare-job pipeline: `/compare` -> `POST /api/enginecompare` -> `engine_compare_watcher.py` on the Pio machine -> results to ADLS. `publish` mode (admin-only) = htsolver-only solves into the solutions library. Deployed and working.

In progress:

- **M6.6 - multistreet validation (flop -> river)** - the original spec's "after river passes: turn, then small flop trees". Largely landed 2026-08-25:
  Engine: chance nodes between streets, per-street/per-seat sizing incl. OOP donks + `preflop_aggressor`, all-in runout chains, per-runout showdown evaluators (lazy cache). **Turn-to-river PASSED**: root EVs matched Pio to 3 decimals; cross-exploitability 0.016 chips (Pio's own solve: 0.015) on `configs/validate_turn_fullrange.json`.
  Harness: multistreet `add_line` (token = hand-cumulative total per action, checks repeat the total - a mid-line 0 after chips are in crashes Pio), card-segment node ids, `calc_global_freq`-weighted diagnostics, and the node-budget policy (full compare + cross-check <= `--full-limit` decision nodes, else deterministic sampled runouts with a root-EV gate). pyosolver now raises instead of spinning when Pio dies mid-command.
  Frontend: per-street sizing inputs on `/compare` follow the board length (3/4/5 cards).
  **Flop-to-river PASSED** 2026-08-26 (`configs/validate_flop_small.json`, 85k decision nodes, 1.7GB, ~10.5 min): tree verified node-for-node against Pio (106 betting nodes), root EV 45.276 vs Pio 45.289 (0.013 chips apart, threshold 0.5).

  Per-hand EV agreement after the convention fix below: **turn 0.161 chips**, **flop 0.649 chips** (from 23.9 and 33.4 respectively). The flop residual is larger because that spot targets 0.1% of pot exploitable versus the turn's 0.02% - five times looser convergence - and is measured on sampled runouts. Tighten the budget if a closer number is wanted.
  ~~Remaining: the viewer-facing bundle exporter (publish mode) is still river-only.~~
  **Closed 2026-11-16 by a different route than "extend the C# exporter"**: a flop artifact is 3 to 6 GB, so conversion moved to the machine that holds it.
  `engine dump-streets` writes one JSON document per street and `watcher/ht_bundles.py` feeds those to `watcher/extraction.py`'s own builders, so schema 4 keeps one definition for both solvers.
  Flop and turns are published; rivers are served on demand from the kept artifact (0.1 s for a street of a 3 GB artifact), and from a pinned re-solve when the artifact is gone.
  The user-facing solve path (`SolveJobs`) now routes to htsolver behind a server-side switch; see "htsolver on the SolveJobs queue" in the monorepo `CLAUDE.md`.
  `/compare` publish mode still converts in the API with the river-only C# exporter, which is deleted once the switch is trusted.

  **The engine now builds PioViewer's tree, not just a tree Pio can load.**
  Until this point the harness only ever built the engine's tree inside Pio; nothing compared the engine's builder against PioViewer's own.
  Three opt-in tree options (`add_allin` per seat, `add_allin_max_pot_ratio`, `merge_similar_pct`; all default off, `tools/tree_hash` digests unchanged) reproduce the hand-history panel's settings, and `tests/test_pio_parity.cpp` checks the result line for line against PioViewer-generated scripts in `watcher/fixtures/pio_trees/`.
  The all-in rule that fits every script on disk (21 of Pio's shipped scripts, both fixtures and two saved trees): the added all-in is offered only when `stack - current_bet <= ratio * (pot + amount_faced)`; an explicit all-in size is never capped; AddAllin only adds to a non-empty size list.
  What still differs, and is asserted rather than hidden:
  - **One-chip rounding on exact half-chip ties.** Pio rounds the cumulative total half-to-even; the engine rounds the increment half away from zero, and truncates the all-in threshold to whole chips. On `temp.txt` that is three ties (40.5, 121.5, 67.5), each cascading into the river below it: 25 engine-only and 26 Pio-only lines out of the tree, all one chip apart, one of which turns a 348-chip river bet into a 349-chip all-in. `riverTest.txt` matches exactly. The engine's rounding was deliberately left alone.
  - **`merge_similar_pct` is not pinned.** No PioViewer output on disk has two sizes close enough to merge, so the implemented rule (drop a size within that percentage of the pot after calling of the next larger kept size) is the best reading, not a verified one. A PioViewer script for pot 100, stack 1000, AllinThreshold 100, merge 12 and river bets `10 12 50 55 150 165` dropped into the fixtures directory settles it; the parity test picks it up automatically.
  - Pio's `CapPerStreet 0` means unlimited where the engine's `max_raises: 0` means none. The frontend always sends PioViewer's own value (4), so the two never meet.

  **Recorded-hand-shaped flop solves, measured 2026-11-16** (9800X3D, 0.2% of pot, the panel's sizes, `configs/bench/hh_*.json`, timed by `watcher/deploy/bench.ps1` on an otherwise idle machine; the worker's end-to-end time adds about 7 s to dump and publish 295 streets):

  | spot | decision nodes | hands | iterations | solve (16 threads) | export | peak (whole run) | artifact |
  |---|---|---|---|---|---|---|---|
  | small - a real recorded hand's own ranges (11% vs 46%), SPR 7.2 | 312,092 | 530 | 275 | 69 s | 12 s | 7.8 GB | 3.0 GB |
  | medium - 40% vs 42%, SPR 12 | 345,068 | 506 | 375 | 282 s | 16 s | 10.9 GB | 4.6 GB |
  | large - 62% vs 59%, SPR 20 (one run, machine not idle) | 359,082 | 739 | 525 | 666 s | 23 s | 17.5 GB | 6.1 GB |

  **Thread scaling on these trees is nearly flat, and that is the finding.**
  The small spot solves in 78.6 s at 4 threads, 66.5 s at 8 and 69.2 s at 16, with identical iterations and exploitability at every count; an earlier sweep of the medium spot gave 1.0x / 1.5x / 2.7x / 3.3x / 3.2x at 1 / 2 / 4 / 8 / 16.
  Two small solves run side by side, each pinned to 8 logical processors, took 83 s apiece: 25% slower each, nearly twice the throughput.
  One solve is bound by memory, not cores, which is why the worker has solve slots with per-slot affinity (`HT_SOLVE_SLOTS`, `HT_SLOT_AFFINITY`) and why a many-core server should run several solves of 8 to 10 threads rather than one wide one.
  **Corrected 2026-11-22: it was not memory.** The traversal's fan-out budget ran out a few actions into the flop betting and every deeper line ran as one serial task; with forking decided by subtree work the same spot scales to every core of a 20-core box (one iteration at 40 threads is about 20x one thread). See "Work-based forking" below. The slots are still worth having - two pinned solves out-produce one wide one by 21% there - but not for the reason given here, and "8 to 10 threads" is no longer a ceiling.
  **Against PioSOLVER on the identical tree** (`engine_compare.py --solve-pio --cross-check` on the small spot's artifact, same PC, same 0.2%-of-pot target; Pio built the engine's tree and it verified node for node, 446 betting nodes):

  | | htsolver | PioSOLVER |
  |---|---|---|
  | root EV, OOP | 31.350 | 31.346 |
  | exploitable for | 0.141 chips | 0.144 chips |
  | solve | 69.05 s (275 iterations, 16 threads) | 54.53 s |
  | peak memory, solve phase | 1.29 GB | 2.60 GB |
  | peak memory, whole run | 8.02 GB (artifact export) | - |

  Root EVs agree to 0.004 chips against a 0.405-chip gate (0.5% of pot).
  A flop tree is sampled mode for the harness, so the gate is root-EV agreement; full cross-exploitability needs the whole strategy loaded into Pio and is not run at this size.
  So **htsolver is about 1.3x slower than Pio on the same recorded-hand tree, at half Pio's solve memory, and the whole-run peak is the artifact export, not the solve.**
  Those are the two things to work on before this path is the default: the export pass holding every decision node's record at once (six times the solve's own footprint), and time to target on flop trees, where the flat scaling says the lever is memory traffic per iteration rather than more parallelism.

- **M6.7 - multithreaded traversal.** Landed 2026-08-26.
  Sibling subtrees are independent - they write disjoint slices of the flat regret/strategy arrays - so `CfrSolver::traverse_impl` and the best-response walk fork their children onto a shared `ThreadPool` (`src/util/parallel.hpp`) while every cross-child fold-back stays serial and in child order.
  That last part is the point: results are **bitwise identical at any thread count**, so the PioSolver acceptance gate keeps its meaning and `tests/test_parallel.cpp` can assert exact equality rather than a tolerance.
  Measured on `configs/validate_turn_fullrange.json` (300 iterations, 9800X3D): 12.55 s at 1 thread, 4.13 s at 4 (3.0x), 1.56 s at 16 (8.0x), with identical NashConv and root EVs at every count.
  The per-runout showdown evaluators moved from a lazy cache to an eager parallel build in the game's constructor - a lazy map is a data race once the traversal is threaded, and a solve touches all of them on iteration 1 anyway.

  Diagnostic weighting is load-bearing here. Per-hand L1/EV are weighted by `gfreq * min(engine reach, pio reach)`: a (node, hand) that either solver never reaches is off-path for that solver, where its strategy is unconstrained by equilibrium and its `calc_ev` is conditioned on a zero-probability event (Pio has been observed returning -381 chips there). Comparing off-path numbers measures which equilibrium was picked, not correctness.

  **The multistreet EV-convention bug (found 2026-08-26, fixed).** The artifact's per-hand EV was "pot share minus *future* contributions", treating already-committed chips as sunk. Pio's `calc_ev` subtracts *all* post-root contributions. The two agree at a street root and diverge by exactly the actor's commitment everywhere else - invisible in river-only validation, and worth ~33 chips of apparent per-hand disagreement on a flop tree. Since the viewer's schema-4 bundles carry Pio's numbers for every Pio-solved board, publishing engine EVs under the other convention would have made the same field mean two different things in one library. The engine now uses Pio's convention; `docs/artifact-format.md` states it and says why.

- **M6.8 - compact hand universe + action-major layout.** Landed 2026-08-26. **This is where htsolver overtook PioSolver.**

  Two changes, shipped together because they touch the same structures:

  1. **Compact hand universe** (`src/ranges/universe.hpp`). Every per-hand array used to be 1326 wide regardless of the configured ranges, so a 15%-range solve cost exactly as much as a 100%-range one. The solver now sizes everything by the combos with non-zero weight in at least one starting range after root-board removal - shared across seats, ascending canonical order. Exact, not an abstraction: a combo neither seat can hold has zero reach everywhere and contributes an exact `0.0` to every sum, so dropping it changes no other hand's number.
  2. **Action-major `InfosetLayout`**, `node_offset + action * hands + hand`. Every hot loop walks hands for a fixed action; hand-major made all of them stride-`actions` scatters. `average_strategy()` / `current_strategy()` still emit hand-major rows, so no consumer changed.

  **Both are bit-for-bit neutral, and that was verified rather than assumed.** Re-solving the committed fixture reproduces the golden's NashConv (`0.00039826105587081884`) and both root EVs to the last digit, and `configs/validate_turn_fullrange.json` at 300 iterations still gives `nashconv 0.232074, ev 45.9951 54.0049` - a 4-action tree with a 48-way chance node. The hand dictionary in that fixture went from ~1176 entries to 12, so the fixture pair was regenerated and `EngineSolutionExporterTests` lost a stale `handOrder.Length > 1000` assertion (`hand_order` is the solve's universe now, not every board-legal combo).

  Measured on the 20-board sweep, realistic (~15%) ranges, same accuracy target, all 20 passing the cross-exploitability gate:

  | family | before | after | memory |
  |---|---|---|---|
  | turn (4 cards) | 0.30x (Pio 3.0x faster) | **2.46x faster than Pio** (1.87-2.90x) | 13 MB vs Pio's 48 |
  | river (5 cards) | ~5x faster | **16.4x faster than Pio** (3.4-20.6x) | 7 MB vs Pio's 39 |

  Per-iteration cost on `9c 5d Jc 7s`: **5.25 ms -> 0.67 ms** with realistic ranges (7.8x). A realistic-range flop tree now estimates **266 MB** where it needed **1.80 GB**, and runs at 37 ms/iteration with a 242 MB peak.

  **The 100%-range case is the honest caveat.** Compaction has almost nothing to remove there, so the only win is the layout flip - and the same sweep at 100% ranges shows exactly that and nothing more: turn median 0.38x -> **0.54x** and river 5.15x -> **7.06x**, both a flat ~1.4x, with per-iteration cost 5.43 -> 3.93 ms. So on 100% ranges the engine is still slower than Pio on turn trees. That case is also the one nobody solves; `bench_boards.py --ranges tight` is the number that describes the product.

- **M6.9 - deferred DCFR discount + branch-free inner loops.** Landed 2026-08-26.

  1. **Deferred discount.** `apply_discounts()` used to sweep every regret and strategy entry after every iteration - pure memory traffic over data nothing else was touching, costing **12.7% of an iteration on a turn tree and 18.5% on a flop tree** (measured as dcfr vs plain rm at fixed iterations). The factors owed for iteration t are now recorded, and each decision node pays them on its first visit in iteration t+1, when its rows are already in cache for regret matching. A `u32` per-node stamp keeps it to once, `run()` settles the remainder so callers read exactly what the eager sweep left, and `iterate()` became private so nothing can read half-discounted state.
  2. **Blocked-hand lists at chance nodes.** `hand_blocks_card` was asked once per hand per card; the Game interface now also answers the inverse - `hands_blocking_card(seat, card)` - and only ~4% of a universe contains any given card. The fold-back zeroes those few entries in the child's values and then accumulates over every hand unconditionally, which is safe because adding an exact `0.0f` cannot change an accumulator that starts at `+0.0f`, and leaves a contiguous loop the compiler can vectorize.
  3. **Clamp hoisted** out of the regret/strategy update, splitting it into two branch-free bodies. `r < 0 ? 0 : r` rather than `std::max`, which keeps `-0.0f` as `-0.0f` exactly like the branch did.

  Still bit-for-bit neutral, verified on both tree shapes again: the fixture reproduces the golden's NashConv and EVs to the last digit, and `validate_turn_fullrange` at 300 iterations still gives `nashconv 0.232074, ev 45.9951 54.0049`.

  | tree | after M6.8 | after M6.9 | |
  |---|---|---|---|
  | turn, ~15% ranges | 0.706 ms/iter | **0.575** | 1.23x |
  | turn, 100% ranges | 3.93 ms/iter | **2.70** | 1.45x |
  | flop, ~15% ranges | 35.2 ms/iter | **25.3** | 1.39x |

  The gain is largest on the biggest trees, which is where the discount sweep was costliest - the arrays stop fitting in cache, so a whole extra streaming pass over them hurts most exactly where it can least be afforded.

  **Head to head after M6.8 + M6.9**, 20-board sweep at realistic (~15%) ranges, same accuracy target, all 20 passing the cross-exploitability gate:

  | family | pio / ht speed | htsolver peak | pio peak |
  |---|---|---|---|
  | turn (4 cards) | **3.36x faster than Pio** (2.03-3.66x) | 13 MB | 48 MB |
  | river (5 cards) | **18.8x faster than Pio** (13.5-22.7x) | 7 MB | 39 MB |

  Where this started: turn 0.30x (Pio 3.0x faster) and river ~5x. The turn family moved by **11x**.

### Two harness bugs found while verifying the above

Both were found by chasing an iteration count that could not have moved if the engine really was bit-neutral. Recorded because each one hid the other.

- **`bench_boards.py` reported stale results.** It treated "the output file exists" as success, so a spot whose compare failed silently re-read the previous sweep's JSON and reported it as fresh. One row of an early sweep carried the numbers of a completely different run. It now deletes the file first and checks the exit code.
- **`engine_compare.py` turned a diagnostic gap into a false FAIL.** On `5c 5h 5s 2c 8d`, Pio's `calc_global_freq` underflows to `0.0` on every node - including the root, which is reached by definition - and one line reports `-5e-12`. Total diagnostic weight was therefore zero, and the harness gated on it: `FAIL: nothing compared (tree mismatch everywhere?)`. But weight only normalizes the per-hand **diagnostics**; zero weight means "we learned nothing about per-hand agreement", not "the solvers disagree". It now warns, skips the diagnostics, and lets cross-exploitability decide - which passes that board with the engine strategy rated *exactly* as exploitable as Pio's own solve (0.018 vs 0.018). `summary.diagnostics_weighted` carries the distinction into the JSON so `/compare` shows "unavailable on this board" rather than a fabricated `0.000`.

- **M6.10 - chance-child recalc schedule.** Landed 2026-08-26. **Delivers ~6-10%, not the hoped slope change - and the reasons why are the valuable part.**

  Mechanism: per (chance child, seat), cache the subtree's value vector and skip re-traversing it while (a) its last movement is small against the CURRENT error budget, (b) the opponent reach that produced the cache has not drifted, and (c) its doubling revisit period has not expired. The budget is fed back by the caller at every checkpoint (`set_recalc_budget(exploitable_chips)`) and governed by a **feedback controller**: aggressiveness starts at `algorithm.recalc.margin`, is quartered whenever a checkpoint's exploitability falls slower than sqrt-rate, and relaxes 1.5x while progress is healthy. Stalls therefore self-correct toward plain CFR instead of burning the iteration cap. Movement is measured as **range-weighted L1** (the quantity the error bound is actually made of); plain L1 over-counted by the hand count and never engaged on small games. No cache maintenance happens until the first budget arrives, so quick solves pay nothing.

  Deterministic end to end: every trigger is a function of best-response measurements and traversal values that are bit-identical at any thread count, so `tests/test_recalc.cpp` asserts the skip COUNT and the full solution are equal on 1 and 8 threads, with recalc ON. Off-mode reproduces the golden fixture bitwise. The deferred DCFR discount became a per-iteration factor history with compound catch-up, because a skipped node can now owe several discounts (signs cannot change while unvisited, so compounding is exact per schedule).

  Measured on `6s Th Qd Td` 100% ranges (the user-reported 25s board): 24.5 -> 22.7 s, same iterations, target reached. Realistic ranges on the same board: 2.33 -> 2.19 s. `recalc_skips` lands in artifact metadata so production solves show whether the schedule engaged.

  **Negative results, so nobody re-litigates them:**

  - **Fixed skip thresholds stall convergence at the threshold.** eps-value 5e-3 relative stalled a 0.02%-target solve at 0.025-0.05% of pot and burned the whole 20k cap; 2e-2 stalled at 0.2%. A frozen subtree biases the values it feeds upward by its own residual movement, full stop. Hence the annealed budget + controller.
  - **Catch-up weighting (weight a revisit's updates by the k skipped iterations) makes it WORSE.** Tried, measured, reverted: at aggressive settings it inflated iterations from 4500 to 7500 (and 6500 to 15250) - amplifying one stale sample by k overshoots under DCFR.
  - **Freezing has a hard ceiling on hard boards, and it is low.** On this tree, ~100% skipping only doubles per-iteration speed (river subtrees are ~50-75% of iteration cost; per-child fold/drift overhead remains), and every frozen iteration is lost learning that inflates the iteration count nearly 1:1. Net ceiling ~1.25x; the landed default reaches ~1.1x. **Pio's sublinear scaling on hard boards is NOT explained by runout freezing** - closing the remaining 100%-range hard-board gap needs a genuinely different update rule (sampling, alternating schemes), which is M7+ scope, not schedule tuning.

- **M6.11 - suit isomorphism over runouts.** Landed 2026-08-26, the CONTAINED design: **artifact format, C# reader, frontend and harness all unchanged.**

  A runout child is collapsed into an earlier sibling when a suit permutation maps the node's board to itself, maps the sibling's card to its own, and leaves both ranges invariant (checked weight-for-weight; an explicit-combo token like `AdQd` disables the whole feature - correct fallback, no partial collapsing). Member subtrees are never traversed: their chance-fold contribution is the representative's zeroed value vector read through a hand gather (the rep's blocked-hand zeros land exactly on the member's blocked hands, so no re-zeroing), and their regrets/strategy are never allocated. The entire compatibility story is one redirect: `average_strategy()`/`current_strategy()` on a member node return the representative's rows with hands relabeled, so best response, the export pass, the artifact writer and dump-json walk the full explicit tree and cannot tell.

  Measured, same iteration counts as iso-off (the quotient game is the same game): symmetric two-tone turn `Ah Kh 7c 2c` **1.38x** at 100% ranges (19.0 -> 13.8 s) and **1.31x** at realistic ranges; the `9c 5d Jc` flop tree **1.58x** per iteration with regret memory **203 -> 124 MB**. Pio gate PASSED on the collapsed solves (engine strategy rated 0.02/0.018 chips vs Pio's own 0.02/0.017), including the harness's node-for-node tree verification - which exercises the redirect end to end. Boards with no usable permutation (`6s Th Qd Td`, `9c 5d Jc 7s`) are **bitwise identical** to iso-off, asserted in `tests/test_iso.cpp`.

  A structural consequence worth knowing: the committed fixture pair did NOT need regeneration - river trees have no chance nodes, so both the recalc schedule and the isomorphism are inert there by construction, and the turn validation reference has no usable permutation.

### Standing after M6.10 + M6.11 (full 20-board sweep, all 40 runs passing the Pio gate)

| family, ranges | pio / ht speed (median) | before these two | htsolver peak | pio peak |
|---|---|---|---|---|
| turn, ~15% | **3.43x faster** (2.45-4.45x) | 3.36x | 14 MB | 48 MB |
| river, ~15% | **18.2x faster** (13.0-24.8x) | 18.8x (noise) | 7 MB | 38 MB |
| turn, 100% | **0.71x** (0.43-0.93x) | 0.54x | 55 MB | 64 MB |
| river, 100% | **8.1x faster** (4.0-14.6x) | 7.1x | 9 MB | 38 MB |

The sweep's hardest board (`Ks Kd 4c 9h`, which has a usable s<->d permutation) went 17.9 s -> 9.45 s at 100% ranges. Full-range turn boards remain the one family where Pio is still ahead (0.71x median, best board 0.93x - close to parity); per M6.10's negative results, closing that residual is an update-rule question, not further scheduling or collapsing.

**That last sentence was right, and M7.1 answered it.** The DCFR gamma sweep closed the family outright: re-run after the default change, 100%-range turn boards are **1.17x faster than Pio** (median over the same 10 boards, range 0.93-1.66x), all 10 passing the cross-exploitability gate. Only `Ks Kd 4c 9h` is still behind, at 0.93x. **htsolver is now ahead of PioSolver in every family it has been swept on.** The prediction that it would take an update-rule change rather than more scheduling held exactly - it just turned out to be a parameter of the rule already in use, not a different rule.

**Do not over-read that sentence: the swept families are turn and river, at tight and 100% ranges, on a two-size tree. A real user flop spot measured 2026-08-28 is still 3.8x behind Pio**, and it is worth recording exactly because it is the shape the sweep does not cover.

`8d 4c 2c`, pot 100, stacks 700 (SPR 7), ~50-60% asymmetric ranges, flop/turn/river sizes of 30/80/all-in plus raises, `max_raises` 3: **648732 nodes (248536 decision), 536-hand universe**. Same tree built node-for-node in Pio via `--solve-pio`, both to a 0.3%-of-pot target.

| | htsolver | pio |
|---|---|---|
| solve | **53.85 s** | **14.13 s** (+0.59 s tree build) |
| reached | 0.237% of pot | 0.250% |
| iterations | 100 | - |
| solve-phase peak | 1951 MB | 1818 MB |
| root EV (OOP) | 30.992 | 30.977 |

**The loss is entirely per-iteration cost, not convergence.** 100 iterations is all it needs - post-gamma convergence is excellent - but each costs **538 ms**, against ~49 ms for the 213356-node SPR 7 bench tree. Only 17% more nodes for 11x the cost. Roughly 5x of that is honest arithmetic (536 hands vs ~190 at tight ranges, and 5-6 actions per node vs 3-4); the rest is cache behaviour at a 1.4 GB regret+strategy working set.

Two things measured on this spot rather than assumed:

- **Suit isomorphism IS active here and worth 1.57x** (53.85 s on, 84.69 s off). "Asymmetric range" in the collapse rule means a range that is not suit-symmetric - one carrying an explicit combo token like `AdQd` - **not** "the two seats' ranges differ". Ranges written in class notation with weights (`AJs:0.75`) stay suit-symmetric and collapse fine. That lever is already spent on spots like this, not available.
- **`checkpoint_every` was most of the earlier user-visible complaint.** This solve stops at iteration 100, so the old hardcoded 250 could not have stopped before 250 and would have cost ~134 s - 9.5x Pio instead of 3.8x.

So the remaining gap on wide-range multi-size flop trees is the per-iteration work, and the ladder in `docs/perf-plan.md` is pointed at exactly it: i16 regret/strategy storage halves the dominant memory traffic, and the terminal-evaluator gather is the other half. Neither is convergence work, and no further update-rule tuning will touch this.

- **M7 - QRE (quantal response equilibrium).** Landed 2026-08-28. **The first differentiator over Pio to actually ship.**

  Entropy-regularized CFR, implemented as a **reward transformation inside the traversal** rather than as a replacement for regret matching. At an actor's decision node each action's counterfactual value is charged the dilated KL of the current strategy to uniform:

  `vt(h,a) = v(h,a) - pi(h) * (1/lambda) * (log sigma(h,a) + log A)`

  whose fixed point is the logit QRE. `pi(h)` is `Game::compat_weights` - the compatible-opponent-reach the counterfactual values already carry - and it is load-bearing rather than cosmetic: softmax is not scale-invariant, so regularizing the raw counterfactual value would make effective rationality vary with how often the opponent can hold a compatible hand. Scaling by `pi(h)` is what makes one lambda mean the same thing at every infoset.

  **Why the transformation and not a softmax policy.** Because only the values fed into the regrets change, `regret_matched_action_major`, the cold-path `row_from_action_major`, `average_strategy()`, `current_strategy()`, the schema-4 exporter, the C# reader and the frontend are all untouched, and the average strategy is still the answer. A softmax-over-regrets design would have had to mirror itself in both regret-matching implementations and would have changed what `current_strategy()` means. Config is `qre.mode: "qre"` plus a per-seat `qre.lambda` (1/chips; a scalar broadcasts), with optional `qre.anneal: {factor, full_at}`.

  **The stop criterion is the interesting part, and it is a correction to the obvious plan.** A fixed-lambda QRE is not Nash: perturbing a payoff by at most eps makes the perturbed equilibrium a 2*eps-Nash of the true game, so plain exploitability plateaus around `2*D*log(A)/lambda` chips and **can never reach a tight accuracy target, however long the solve runs**. `compute_qre_best_response` therefore measures exploitability in the entropy-augmented game - a smooth (log-sum-exp) maximum against an on-profile value charged the same KL - which does converge and is chip-denominated, so `budget.target_exploitable_pct` works unchanged. Charging the `ev` side too is the easy thing to miss; regularizing only the best-response side leaves a gap that never closes. Both numbers are printed and land in artifact metadata, and solve start warns when the configured lambda cannot reach the configured target.

  Measured on `configs/validate_turn_fullrange.json` at lambda 0.1 (= 10 per pot) with a 0.3%-of-pot target: the QRE gap reaches 0.235% in 500 iterations while plain exploitability sits at 6.89% and stays there. That separation is the feature, not a failure.

  **QRE is NOT faster than DCFR, and the hope that it might be is now measured and dead.** On the `LPopenBBcall` flop tree (`3s Kd Js`, pot 100, stacks 700, ~30% ranges, 414110 decision nodes), both to a 0.3%-of-pot target:

  | | iterations | wall | ms/iteration | what it reached |
  |---|---|---|---|---|
  | dcfr | 225 | **53.0 s** | 236 | 0.30% plain exploitable |
  | qre, lambda 20/pot | 525 | **195.5 s** | 372 | 0.30% QRE gap; plain exploitability plateaued at **4.09%** |

  So QRE cost **3.7x the wall clock** for a strategy that is 13.6x more exploitable in the Nash sense. Two independent factors, worth separating because only one is fixable:

  - **1.58x per iteration** (236 -> 372 ms). This is the `logf` per regret cell plus a `compat_weights` pass per actor node. It is the cost of the feature and roughly matches the 20-60% predicted up front. Fusing `log sigma` into the regret matcher (one pass producing both) and/or a vendored polynomial `log2f` would recover part of it; not attempted, since QRE is a modelling feature rather than a speed feature.
  - **2.3x the iterations.** At a soft lambda the QRE gap simply starts much higher and grinds down; the regularization is too mild here to buy the better conditioning that would pay for itself.

  **Annealed lambda saves iterations everywhere, and wall clock nowhere. Swept, not guessed.**

  The first measurement of annealing was on `LPopenBBcall` alone and looked like a 1.44x wall-clock win (225 -> 100 iterations, 53.0 -> 36.4 s). **It did not survive the sweep.** `bench_boards.py` now has a `--no-pio` engine-only mode and a `--qre-lambda` / `--qre-anneal-*` arm precisely so this could be checked; run over 4 flop + 10 turn + 10 river boards at tight ranges, both arms to the same PLAIN Nash target:

  | family, target | dcfr iters | annealed iters | iteration saving | dcfr wall | annealed wall |
  |---|---|---|---|---|---|
  | flop, 0.3% | 260 | 185 | 1.41x | 17.5 s | 22.7 s (**1.29x slower**) |
  | turn, 0.02% | 1250 | 900 | 1.39x | 0.63 s | 0.63 s (wash) |
  | river, 0.02% | 700 | 500 | 1.40x | 0.04 s | 0.04 s (wash) |
  | turn, 0.3% | 210 | 155 | 1.35x | 0.13 s | 0.17 s (1.3x slower) |
  | river, 0.3% | 105 | 80 | 1.31x | 0.01 s | 0.01 s (wash) |

  Two things are now solid, and they pull against each other:

  - **The iteration saving is real and strikingly stable: 1.31-1.41x across every family and both accuracy targets.** Iteration counts are deterministic, so this is not a noise story.
  - **QRE costs 1.44x per iteration**, measured directly rather than inferred: same flop tree, 100 fixed iterations, no accuracy stop, median of 5 interleaved runs - 4.28 s nash vs 6.17 s qre. That is one `logf` per regret cell plus a `compat_weights` pass per actor node.

  1.44x per iteration against a 1.31-1.41x iteration saving is why every wall-clock row is a wash or worse. **The `LPopenBBcall` outlier is unexplained**: its 2.25x iteration saving sits far outside the 1.3-1.4x band seen on 24 other boards. Its distinguishing features are 700-deep stacks, three bet sizes plus donks, and asymmetric ranges (which also disables suit isomorphism); none of that is obviously the cause, and one spot is not a result. The re-measurement was reproducible (36.4 / 36.9 s across two runs), so it is a real property of that spot rather than a mismeasurement.

  ### The per-iteration cost, attacked (2026-08-28). One win, four losses, and a measured floor.

  First, where the 1.44x actually lives. Same flop tree, 100 fixed iterations, recalc off, median of 5 interleaved runs - and a third arm with the `std::log` call replaced by its own argument, which keeps the memory traffic identical and removes only the transcendental:

  | arm | wall | what it isolates |
  |---|---|---|
  | nash (QRE off) | 3.99 s | the floor |
  | qre, log removed | 4.50 s | compat_weights + the transform's arithmetic |
  | qre | 5.75 s | + the log |

  So **the log is 71% of QRE's overhead** (1.25 s of 1.76 s) and everything else is 29%. The premise was right.

  **What worked: the fold-in loops were scalar because of pointer provenance, not arithmetic.** As lambdas capturing `std::vector` references, MSVC could not prove the five arrays disjoint and re-loaded every loop invariant through the capture block per element; `regret_matched_action_major` vectorizes in the same file precisely because it takes plain `float*` parameters. Extracting `plain_fold_in` / `qre_fold_in` as free functions with `ENGINE_RESTRICT` pointers and by-value invariants, plus folding `max(pi,0) * (1/lambda)` into the compat buffer once per node instead of once per cell, is **bit-for-bit neutral** and worth:

  | | before | after | |
  |---|---|---|---|
  | nash (every dcfr solve) | 4.23 s | **3.96 s** | -6.5% |
  | qre | 5.83 s | 5.77 s | -1.1%, inside noise |

  The Nash number is the real prize: it speeds up every solve the product runs, not just QRE.

  **What did not work - four attempts to make the log cheaper, every one measured SLOWER than `std::log`:**

  | attempt | qre wall |
  |---|---|
  | `std::log` (kept) | **5.75 s** |
  | vendored `2*atanh((m-1)/(m+1))`, degree 4, before the restrict work | 6.01 s |
  | the same, after it | 5.88 s |
  | divide-free degree-7 polynomial, coefficients fitted rather than recalled | 6.15 s |
  | branch skipping the log where sigma is exactly 0 (it shares one constant) | 6.02 s |

  The polynomials vectorized - `dumpbin` confirms zero `call logf` and packed ops rising from 14 to 20 - and still lost. MSVC's `logf` beats a hand-rolled approximation here, and a long Horner dependency chain is worse than a well-tuned library call in a loop that is memory-latency-bound anyway. The zero-sigma branch loses because the misprediction costs more than the calls it skips.

  **So the log cost is effectively irreducible by these means**, and the remaining levers are all things this repo has ruled out or that change the maths: SVML (compiler-specific, no GCC fallback, and its results are not stable across versions - a worse determinism story than what we have), `/fp:fast` (forbidden; it would invalidate the Pio gate), or swapping Shannon entropy for a Tsallis/L2 regularizer whose gradient is linear - which is a different equilibrium concept, not an optimization. `compat_weights`, the other 29%, has a serial `double` accumulation over the full universe per actor node; reassociating it would change every Nash solve and the golden fixture.

  **The actionable conclusion is the per-iteration cost, not the algorithm.** The iteration saving is already there and robust; only the 1.44x overhead stands between it and a genuine ~1.35x wall-clock win on every board. Both halves are reducible - fuse `log sigma` into `regret_matched_action_major` so the transcendental shares the pass that already computes sigma, and/or vendor a polynomial `log2f` (pure float ops, deterministic under `/fp:precise`, and vectorizable where `logf` is not). That is the experiment worth running next; it was skipped in this pass on the assumption QRE was a modelling feature rather than a speed one, which the iteration numbers now contradict.

  ### Flop trees at real stack depths, which is where solve time actually hurts (2026-08-28)

  The 1.31-1.41x iteration saving above was measured on turn and river trees plus one shallow flop family, all at SPR 4. Re-run on the flop family across the stack depths a player actually plays - `bench_boards.py --only flop --spr 4|7|10`, 4 boards, tight ranges, both arms to the same plain Nash 0.3% target:

  | SPR | decision nodes | dcfr iters | dcfr | qre iters | qre | iteration saving | wall |
  |---|---|---|---|---|---|---|---|
  | 4 | 170,528 | 260 | 16.5 s | 185 | 21.8 s | 1.41x | 1.32x slower |
  | 7 | 213,356 | 565 | 41.1 s | 500 | 70.0 s | **1.13x** | 1.70x slower |
  | 10 | 345,656 | 900 | 95.7 s | 845 | 182.5 s | **1.07x** | 1.91x slower |

  **The iteration saving collapses with stack depth** - 1.41x, 1.13x, 1.07x - while the per-iteration cost climbs:

  | SPR | dcfr | qre | overhead |
  |---|---|---|---|
  | 4 | 63.6 ms/iter | 117.9 | 1.85x |
  | 7 | 72.8 | 140.1 | 1.92x |
  | 10 | 106.3 | 215.9 | 2.03x |

  Both trends have the same cause. A deeper stack means more of the actor's own decision points per line, so the regularizer is charged at more nodes per iteration (cost up), while the homotopy's fixed head start becomes a smaller fraction of a solve that now needs 900 iterations instead of 260 (saving down). The QRE overhead on flop trees is **1.85-2.03x**, not the 1.38x measured on the small fixed-iteration A/B - that tree was SPR 4 and shallow.

  This settles it for the case that matters: **on flop trees at SPR 4-10, annealed QRE is not an accelerator. It is 1.3x to 1.9x SLOWER, and worse the deeper the stacks.** It also retires the `LPopenBBcall` outlier for good - that spot is SPR 7, where this sweep measures a 1.13x iteration saving against the 2.25x it showed.

  The conclusion to carry forward: **fixed lambda is a modelling feature and costs 3.7x. Annealed lambda is not a Nash accelerator on flop trees at any realistic stack depth - it saves 7-13% of iterations at SPR 7-10 and pays about 2x per iteration for them.** Use QRE because you want a boundedly-rational strategy. For a Nash answer, dcfr, every time.

  **Bit-neutral on the Nash path, verified rather than assumed:** `validate_turn_fullrange` at 300 iterations still gives `nashconv 0.232074, ev 45.9951 54.0049`, and all 37 pre-existing tests pass with no tolerance loosened (`test_parallel` and `test_iso` compare exact floats).

  Interactions, each tested rather than argued: the deferred DCFR discount is untouched (the transform runs inside the traversal, after `pay_discount`); the recalc schedule is fed the **regularized** gap, because feeding it a plateauing number would make its feedback controller quarter its aggressiveness on nothing; suit isomorphism composes, and the QRE test asserts something stronger than the Nash one can - the regularized solution is **unique**, so iso-on and iso-off must agree on the strategy itself, not merely the game value (measured residual 0.053 -> 0.028 -> 0.0085 at 600 -> 2400 -> 9600 iterations, i.e. going to zero); and 1 vs 8 threads stay bitwise identical.

  **Annealing is available but is a research bet, not a result.** With a moving lambda the strategy average would span different games, so the solver drops the average once at the moment lambda settles and the accuracy target reverts to plain Nash exploitability, gated on annealing having finished. Whether it beats plain DCFR to a Nash target is unmeasured; M6.10's negative results are the precedent for expecting little.

  Not built, deliberately: `fit-lambda` (MLE from observed frequency counts) needs hand-history frequency plumbing that does not exist yet.

- **M7.1 - the DCFR strategy-discount exponent.** Landed 2026-08-28.
  **A ~2x wall-clock win on every family, from a constant that had never been swept.**

  `UpdateConfig::gamma` is the exponent on the strategy-sum discount `(t/(t+1))^gamma`.
  It was 1.0 - plain linear averaging - since M3.
  The DCFR paper's value is 2 and the reference Rust implementation (`b-inary/postflop-solver`) ships 3.
  Nobody had checked, because "DCFR is already the right update rule" (measured, and still true) was read as "the update rule is settled" and the rule's own parameters went with it.

  Iterations to the same accuracy target, medians over the standard board sets at tight ranges, via the new `bench_boards.py --dcfr-gamma`:

  | family, target | gamma 1 | gamma 2 | gamma 3 | gamma 4 | gamma 5 | best saving |
  |---|---|---|---|---|---|---|
  | river, 0.02% | 675 | 435 | 425 | 425 | 455 | 1.59x |
  | turn, 0.02% | 1225 | 675 | 585 | 590 | 590 | **2.09x** |
  | flop SPR 4, 0.3% | 260 | 155 | 135 | 125 | - | **2.08x** |
  | flop SPR 7, 0.3% | 565 | - | 255 | 235 | 230 | **2.46x** |
  | flop SPR 10, 0.3% | 900 | - | 405 | 395 | - | **2.28x** |

  Wall clock follows exactly, because **gamma is a pure iteration-count lever**: the discount is one multiply per cell either way, so per-iteration cost does not move.
  Flop trees at SPR 10 went 94.1 s -> 44.9 s; at SPR 7, 40.5 s -> 18.0 s; turn trees 0.70 s -> 0.36 s.

  **The saving does NOT decay with stack depth**, which is what separates this from the annealed-QRE result directly above it.
  QRE's iteration saving collapsed 1.41x -> 1.13x -> 1.07x across SPR 4/7/10 while its per-iteration cost climbed; gamma's is 2.08x -> 2.46x -> 2.28x with no per-iteration cost at all.
  That asymmetry is the reason one is the default now and the other is a modelling feature.

  **Why 3 and not 4.** The curve is flat from 3 to 5 and degrades by 8 (turn 625, river 485), so 3 sits at the knee with margin on both sides.
  4 is a few checkpoints better on flop trees and equal-or-worse on turn and river, and most of those gaps are inside the `--checkpoint-every 5` resolution.
  3 is also the value postflop-solver independently converged on.
  If flop trees ever become the only thing that matters, 4 is defensible; do not go past 5.

  **Gated, not assumed.** `configs/validate_turn_fullrange.json` through `engine_compare.py --solve-pio --cross-check`: Pio's own evaluator rates the engine strategy **0.016 chips** exploitable against **0.019** for Pio's own solve of the same tree. The strategy is not merely cheaper to reach, it is at least as good.

  **Two baselines moved, and this is the note that stops a future session calling it a regression.**
  Neither is a bit-neutrality failure - gamma legitimately changes the numbers, and everything above was verified bit-neutral against the gamma-1 defaults of its own day.

  - `validate_turn_fullrange` at 300 iterations now gives **`nashconv 0.106929, ev 46.0018 53.9982`**, where the M6.8/M6.9/M7 entries above record `nashconv 0.232074, ev 45.9951 54.0049`. Same iterations, 2.17x lower exploitability. Use the new numbers as the refactor reference from here.
  - The committed fixture pair `backend/Tests/Fixtures/engine/tiny_river.{hta,golden.json}` was regenerated; its `final_nashconv` went from `3.9826105587081884e-4` to `2.4049526814451383e-9` at the same 500 iterations.

  `tests/test_qre.cpp`'s isomorphism case went from 2400 to 4800 iterations.
  Not a convergence regression - the same sweep has gamma 3 reaching a QRE-gap target in 440 iterations against gamma 1's 595.
  A heavier strategy discount makes the running average *younger*, so at a **fixed iteration count** it carries more of the still-moving recent iterates and two equivalent-but-differently-accumulated solves (iso on vs off) agree less closely.
  Re-measured residual under gamma 3: 0.063 at 2400, 0.027 at 4800, 0.0097 at 9600, 0.0087 at 19200 - going to zero, which is what rules out a relabeling bug.
  Measuring an accuracy target and measuring agreement at fixed `t` are different questions and gamma moves them in opposite directions.

  Also fixed here because the suite was red: `tests/test_memory.cpp`'s hand-computed workspace mirror still read `(2 + seats)` hands-wide scratch slots per level after M7 added `kSlotCompat`, so it expected 360 bytes where the estimator correctly said 420. The estimator was right; the test had not been updated with it.

- **M7.2 - i16 strategy sums (`algorithm.precision`).** Landed 2026-08-28.
  **A 25% memory win and NO speed win, which is a negative result against the jesolver evidence and the reason it is written up in full.**

  Strategy sums store as u16 with a per-node f32 scale; regrets stay f32. `precision: "f32" | "i16"`, f32 the default and the Pio-gated path, verified bit-identical (`validate_turn_fullrange` at 300 iterations still `nashconv 0.106929, ev 46.0018 53.9982`, all 47 tests pass).

  The strategy half was chosen first because it is the safe half, and none of its properties carry over to regrets: sums are accumulate-only from non-negative terms, their discount is a single sign-independent factor (so it is charged to the SCALE, deleting that memory pass rather than narrowing it), they are never read inside the traversal, and `row_from_action_major` normalizes every row by its own sum - **so the per-node scale cancels on read and there is no dequantization step anywhere**. Overflow is a per-node bound, not a per-cell check: sigma is a probability, so no cell can grow by more than `max(rw)` per visit, and that number is free in the loop that already builds `rw`.

  On the user flop spot above (248536 decision nodes, 536 hands), regrets+strategy **1.40 GB -> 1.05 GB**, root EVs matching f32 to four decimals and nashconv 0.472781 against 0.473739. The quantization is numerically sound.

  Wall clock, three interleaved rounds, 100 iterations each:

  | attempt | i16 vs f32 | why |
  |---|---|---|
  | fused update loop | **-4.3%** (consistent sign) | the loop compiled SCALAR |
  | split into two loops | **-2.75%** (consistent sign) | vectorized again |
  | + scale hoisted per node | **+0.45%, +3.5%, -2.4%** | sign flips: not resolved |

  **The final answer is "indistinguishable from f32".** Within-arm spread was 10.6% against an effect under 1.5%, which is well inside the box's documented ~3% wall-clock noise floor, so no percentage should be quoted from it in either direction.

  **The vectorization finding is the durable part, and it is a new instance of a trap this file has hit twice.** Writing f32 regrets and u16 strategy sums in ONE loop makes MSVC give up entirely: `dumpbin` showed **zero packed ymm ops against the f32 version's seven**, and 37 scalar `ss` ops. It scalarised the regret half too, which is why the loss was bigger than the strategy array's share of traffic could explain. Splitting restored 12 ymm ops in each half. **Mixing output widths in one loop silently costs the whole loop its vectorization** - alongside the lambda-capture provenance trap in M7 and the hand-major scatter in M6.8.

  **On the regret half - and this is a CORRECTION to the first version of this entry, which said flatly "do not attempt it".** That was argued from conversion counts rather than measured, and `tools/qbench.cpp` (written afterwards, at the user's prompting) measures the thing directly. Same action-major layout, 536 hands x 5 actions x 25000 nodes = 268 MB of f32 cells, far past the 96 MB V-Cache:

  | variant | time | packed ymm | vs f32 |
  |---|---|---|---|
  | A: f32 store, f32 math (what the solver does) | 0.0131 s | 16 | - |
  | B: u16 store, **f32 math** (naive quantized regrets) | 0.0341 s | **0** | **0.39x - 2.6x SLOWER** |
  | C: u16 store, **u16 integer math** | 0.0051 s | 12 | **2.56x FASTER** |

  So both halves of the folk wisdom are true at once, and which one you get depends entirely on where the conversion sits:

  - **Naive u16 regrets are much worse than doing nothing.** Reading u16, converting to float to subtract a float counterfactual value, converting back and storing u16 is a round trip MSVC refuses to vectorize at all (0 ymm ops), and it lands at 0.39x. This is the same mixed-width failure as the fused loop above, and it is the version anyone would write first.
  - **A pure 16-bit integer inner loop is 2.56x faster than f32**, which is better than the 2x that halving the bytes alone would predict - the extra is 16-wide integer lanes against 8-wide float. The prize is real.

  Reaching C is a **fixed-point** design, not a storage change: the per-node value vector `out[]` would be quantized once per node (H conversions) instead of per cell (H x A), leaving the update loop pure integer. That is the same hoisting trick that already paid for the strategy scale. The unsolved part is `regret_matched_action_major`, which reads H x A regrets and must emit float sigma because sigma multiplies float child values - so it cannot obviously be made integer, and a partially-integer loop reintroduces exactly the mixed-width pattern that measures 0.39x.

  **That experiment was then run.** `tools/qbench.cpp` now models all three ways the traversal touches the regret array, and the answer is that each one behaves differently:

  | touch | f32 baseline | best i16 form | |
  |---|---|---|---|
  | the update (`r -= out[h]`) | - | **2.35x faster** | pure integer, if `out[]` is quantized once per node |
  | regret matching (pass 1) | - | **1.21x faster** | widen i16 -> f32 scratch in its OWN loop, then the existing all-float kernel |
  | `plain_fold_in` (`r += cv`) | - | **0.76x - still a loss** | even with every loop single-width |

  **The governing rule, which explains all eleven variants measured: MSVC vectorizes a loop whose streaming array is touched at ONE width, and scalarises it the moment the streaming array has to be widened or narrowed inside the loop.** Pure f32 and pure integer loops get 12-20 packed ymm ops; every fused mixed-width variant gets exactly zero. Splitting the widening into a loop of its own is what rescues regret matching (`j_widen`, 17 ymm ops), and it is the same fix that rescued `strat_accum_q16` in the solver. Fold-in cannot be rescued the same way because it needs a float multiply, a narrowing, and an integer accumulate, and the cheap cache-resident half stays scalar and dominates.

  Weighting the three touches equally puts the whole regret quantization at about **1.16x on this array alone**, which is a few percent of a solve - far too little for signed quantization, per-node scale management, and a sign-dependent discount that cannot be folded into the scale.

  **And the reason it is that small is the genuinely useful finding, because it explains why jesolver's compression does not transfer.** A twelfth variant merged `plain_fold_in` and the update into ONE streaming pass over the regrets, which halves the bytes moved and needs no quantization at all. It measured **0.99x - exactly nothing**. The regret rows for a single node are H x A x 4 bytes = about 10.7 KB at these sizes, so they are **L1-resident for the whole time the node is being processed**. The array streams from DRAM roughly ONCE per node per iteration and every subsequent touch is a cache hit. So the traffic that quantization would halve is already small, while the conversion cost is paid on every cell.

  **Verdict: do not quantize regrets.** Not because narrow cells are slow - variant C is 2.35x - but because this engine's hot data is already mostly in L1 within a node, so there is little streaming traffic left to save. The action-major layout and compact hand universe from M6.8 are what made that true; compression pays for jesolver because it is buying something this engine already has.

  ### The showdown gather, measured the same way (2026-08-29) - also refuted

  `docs/perf-plan.md` listed the `for (int i : sorted_)` gather in `RiverEvaluator` as the next lever, on the reasoning that an indirect gather in the hottest loop cannot autovectorize. `tools/qbench.cpp` models its totals sweep four ways, at 500 valid hands:

  | variant | vs today |
  |---|---|
  | N: gather + 52-bin scatter (today) | - |
  | O: `hi`/`lo` pre-permuted at construction, reach pre-gathered, contiguous sweep | **0.82x - SLOWER** |
  | Q: contiguous plus a 4-bank scatter (the standard histogram fix) | **0.76x** |
  | P: contiguous with the scatter removed entirely (the ceiling) | **1.12x** |

  **The premise was wrong twice over.** A 536-hand reach vector is ~2 KB, so it and the permutation are **L1-resident** - a gather out of L1 is cheap, and there is no bandwidth problem to fix. And the loop is latency-bound on the dependent `double` accumulation rather than on its loads, so a pre-gather pass adds a whole extra traversal to save something that was not costing much. **Even deleting the scatter completely only reaches 1.12x**, so the sweep is already within ~12% of its own floor and every standard fix overshoots that budget.

  Scope, stated honestly: this models the opening totals pass of `showdown_2p` and `compat_reach`, not the group sweep below it. What it does establish is that the *gather* is not the problem, which is what the perf plan claimed.

  ### The artifact export is 24% of the run, single-threaded, and INVISIBLE in every number we report (measured 2026-08-29)

  Found by chasing a user observation that `engine.exe` sits at ~30% CPU in Task Manager while PioSolver sits at ~70%. Both halves of that turned out to be the same thing.

  On the `8d 4c 2c` user spot, one run:

  | | |
  |---|---|
  | printed `solve time` | 56.15 s |
  | printed `wall ... including setup` | 56.29 s |
  | **actual process wall** | **74.49 s** |

  `wall_s` is captured in `main.cpp` **before** `write_artifact` is called, so the 18.2 s export pass is in neither the console line nor `wall_time_s` in the artifact metadata. `watcher/engine_compare.py` reads `wall_time_s` for the htsolver-vs-Pio comparison, which means **every ratio this project has published understates htsolver's end-to-end cost on flop trees by about a quarter**. The solve-loop-to-solve-loop comparison is still the fair one for the solver, but it is not what a `/compare` user experiences: end to end this spot is 74.5 s against Pio's 14.1 s.

  `ExportPass::visit` is a plain recursive call (`artifact_writer.cpp`) with no `parallel_for` anywhere, so those 18.2 s run on ONE core. That is the CPU number: the solve loop reaches ~8x on 16 threads (50% efficiency, measured in M6.7), then a quarter of the run drops to 1/16 of the machine, and the average lands near 30%. Pio has no equivalent serial tail.

  Three separate problems now point at the same code, which makes it the highest-value target in the engine:

  1. **Memory** - the export holds one record per decision node for ALL of them at once: 4.43 GB against the solver's own 1.40 GB, and 9.58 GB on the config that could not run at all.
  2. **Wall clock** - 24% of the run, single-threaded.
  3. **Reporting** - it is excluded from the only timing number the pipeline records.

  #### Two of those fixed, and the map swap was a dud (2026-08-29)

  **The timing is now reported.** `write_artifact` returns its own elapsed seconds, `export_time_s` lands in artifact metadata, and `solve` prints `total N s (setup + solve + artifact export, single-threaded)`. `wall_time_s` deliberately keeps its old meaning - it is what `engine_compare.py` rates against Pio's solve time, and redefining it would silently move every ratio ever recorded - so the export is surfaced beside it rather than folded into it.

  **`exports` went from `std::map<NodeId, NodeExportData>` to a `std::vector` indexed by `decision_index`, and it bought essentially nothing: 18.2 s -> 18.5 s (noise), 4.43 GB -> 4.42 GB.** Worth recording as a dud so nobody tries it again. The reasoning was sound - a red-black node per entry, 248536 of them, O(log n) lookups - but the arithmetic was not: those map nodes are ~16 MB against 4.4 GB of payload, and 248536 lookups are nothing against the traversal itself. The change stays because a dense array index has no business being a map key, not because it is faster.

  **What the timing number then made obvious is that the export is not slow - it is SERIAL.** 18.5 s single-threaded against a solve loop that does ~558 ms per iteration on 16 threads. In core-seconds the export is about 18.5 against an iteration's ~8.9, so it is roughly two iterations' worth of work - entirely reasonable for a full tree traversal that copies both seats' reach per node, calls `compat_weights` per seat per node, and divides per hand. It only looks pathological because it runs on one core while everything around it uses sixteen.

  **So the fix is to parallelize it, not to micro-optimize it.** Sibling subtrees are independent in the export exactly as they are in `CfrSolver::traverse_impl`, and the same fork-onto-the-pool treatment applies. At the solver's measured 8x on 16 threads that is 18.5 s -> ~2.3 s, taking this spot's end-to-end from 74 s to ~58 s. The remaining ~2.5M small vector allocations (about ten per decision node) are the other half, and streaming the blobs during the traversal removes both those and the 4.4 GB at once.

  ### The export is parallel now - and it uncovered a much bigger problem (2026-08-29)

  `ExportPass::visit` forks sibling subtrees onto the solver's pool exactly as `CfrSolver::traverse_impl` does, with the same discipline: siblings write DISJOINT `exports` slots (indexed by `decision_index`), every cross-child accumulation stays serial and in child order, and the per-action fold-back lives in one `fold_child` lambda shared by the forked and serial paths so there is a single copy of the arithmetic. **Verified bit-identical at 1 vs 16 threads** across all 3237 nodes of a turn tree, and pinned by a new `TEST_CASE` in `tests/test_parallel.cpp` in the same bitwise style as the existing thread-count tests.

  Then the thread sweep on the `8d 4c 2c` user spot, which was supposed to confirm the win:

  | threads | solve | speedup | efficiency | export | speedup |
  |---|---|---|---|---|---|
  | 1 | 130.02 s | 1.00x | 100% | 15.05 s | 1.00x |
  | 2 | 72.86 s | 1.78x | 89% | 12.35 s | 1.22x |
  | 4 | 60.21 s | 2.16x | 54% | 11.93 s | 1.26x |
  | 8 | 55.34 s | 2.35x | 29% | 14.07 s | 1.07x |
  | 16 | 48.47 s | **2.68x** | **17%** | 11.63 s | **1.29x** |

  **The flop SOLVE gets 2.68x out of 16 threads. M6.7 measured 8.0x - on a turn tree - and that number does not generalize.** This is the third time a turn-tree measurement has been over-read as a general result, after "best-response checkpoints cost nothing" and "faster than Pio in every family". Treat any figure in this file that was taken on `validate_turn_fullrange` as a turn-tree figure until it is re-measured on a flop tree.

  **Both phases scale well to 2 threads and then stop** - the solve is 89% efficient at 2 and 17% at 16; the export saturates immediately at ~1.25x. Two independent code paths hitting the same wall at the same thread count points at a **shared resource**, not at a structural problem in either one. It is not a shortage of parallel work: 89% efficiency at 2 threads means the fork-out is feeding the pool fine.

  **What it is NOT, measured rather than assumed:** the fan-out budget. The flop root has a single child (OOP can only check in this config), so the obvious theory was that `kMaxSplitLevels` got consumed on narrow betting nodes before reaching the 48-way chance nodes. Raising it 4 -> 10 gave ~10% and doubled the workspace ceiling to 293 MB. Reverted; worth revisiting, not the answer.

  **Hyperthreading works but has little left to gain here.** The 9800X3D is 8 physical cores / 16 logical, so 8 -> 16 is the SMT comparison: **1.14x on the solve, nothing on the export.** SMT is doing its job; the workload simply stops scaling long before the extra logical cores could matter.

  **This also re-explains the ~30% CPU report.** The export was only part of it - a solve using an effective 2.7 cores of 16 is the larger half. Fixing the export moved total wall on this spot from 74 s to ~60 s, but the CPU number will not approach Pio's 70% until the solve scales.

  **Resolved 2026-11-22, and it WAS the fan-out, just not the half that was tested.** Raising `kMaxSplitLevels` alone moved nothing because the `threads * 4` budget is exhausted by integer division before the level cap is reached; lifting both took a flop iteration from 0.845 s to 0.186 s on a 40-thread box. "Work-based forking" below is the fix and the measurements.
  **Next step is a profiler, not another hypothesis.** Two mechanisms were proposed and measured wrong today (the showdown gather, the fan-out budget), and a third guess is not worth the tokens. Hardware counters (VTune / uProf) on a flop solve at 2 vs 16 threads would settle whether this is memory bandwidth, L3/V-Cache thrash between threads, or contention on something shared like the arena mutex.

  ### The pattern across all three attacks

  Three independent per-iteration ideas were measured this session - i16 regret storage, merging the fold-in and update passes, and de-gathering the showdown sweep - and all three came back **neutral or negative**. The common cause is the same each time: the data these loops touch is already cache-resident, because M6.8's action-major layout and compact hand universe removed the structural problem that made it otherwise.

  **Treat "the per-iteration cost has headroom" as disproven until someone profiles the real solve and shows where the time actually goes.** The wins this session came from iterations (M7.1's gamma sweep, ~2x) and from not wasting them (the `checkpoint_every` fix). The remaining credible levers are algorithmic - fewer iterations, fewer nodes (bet-size pruning, regret-based pruning), or depth-limiting - not narrower cells or tighter loops.

  **The likely reason this diverges from jesolver**, stated as a hypothesis rather than a finding: compression pays there because it removes stalls that this engine has already removed by other means - the action-major layout (M6.8), the compact hand universe (M6.8), and the restrict-pointer fold-in work (M7). That win can only be spent once.

  Memory-wise the result is also out-scaled by its neighbour: on the same spot the ARTIFACT EXPORT is 4.43 GB against regrets+strategy's 1.40 GB, so streaming the export saves ~12x what i16 does.

## Where the time goes: the chance-node cliff (measured 2026-08-26)

`watcher/bench_boards.py` swept 10 turn boards and 10 river boards through both solvers - same ranges, pot, stacks and betting structure, same 0.02%-of-pot accuracy target, so the only variable is whether the tree contains a chance node. All 20 passed the cross-exploitability gate.

| family | tree | median pio/ht speed | htsolver peak | pio peak |
|---|---|---|---|---|
| river (5 cards) | 21 nodes, 0 chance | **5.15x faster** (2.7-8.9x) | 8 MB | 37 MB |
| turn (4 cards) | 3237 nodes, 7 chance x 48 | **0.38x - Pio 2.6x faster** (0.18-0.46x) | 53 MB | 63 MB |

**Those numbers are htsolver's best case, because the sweep used 100% ranges.** Range width is not neutral between the two solvers - see "The dense hand universe" below. On the same turn board with a ~15% opening range for both seats, htsolver's cost per iteration does not move at all (5.31 -> 5.30 ms) while Pio drops 29%, so the gap widens from 2.3x to 3.0x and htsolver's memory advantage flips to a small deficit (54 MB vs 48 MB). Re-run with `--ranges tight` for the number that resembles a real spot.

The scaling exponents are the whole story. Fitting time against the number of iterations htsolver needed for that board:

- **htsolver: slope 0.99 on turns, 0.94 on rivers.** Perfectly linear, and its cost per iteration is flat to within 9% across every board in a family (5.24-5.71 ms on turns, 0.15-0.17 ms on rivers). Every iteration walks the entire tree, including all 48 river runouts under every turn line, at full precision, forever.
- **Pio: slope 0.40 on turns, -0.12 on rivers.** Sublinear in difficulty on a multistreet tree and *flat* on a river tree. That is the signature of a solver that stops revisiting subtrees once they converge - which is exactly what `set_recalc_accuracy` / `set_always_recalc` control, and which pyosolver sets on every connection.

So neither half of the result is a compute win:

- The river 5x is mostly **Pio's floor**, not htsolver out-computing it. Pio's river tree build is 10 ms, but its `go()` sits at 0.64-0.67 s on nine of ten boards regardless of how hard the spot is. htsolver's 0.12-0.24 s is genuinely proportional to work. Do not read "5x faster on rivers" as "5x better solver".
- The turn 2.6x deficit is **entirely the linear-in-iterations traversal**. The worst board (`Ks Kd 4c 9h`) needed 4700 iterations and cost htsolver 24.7 s; Pio did the same tree in 4.6 s, only 1.9x its own easiest board while htsolver paid 4.6x its own.

### The dense hand universe (measured 2026-08-26)

`Game::num_hands()` returns 1326 unconditionally. Every regret and strategy array, every reach vector and every inner loop is the full combo universe no matter how narrow the configured ranges are. Measured on `9c 5d Jc 7s`, 500 iterations, 100% ranges vs a ~15% opening range for both seats:

| | 100% ranges | ~15% ranges |
|---|---|---|
| htsolver ms/iteration | 5.43 | 5.25 (**-3%**) |
| htsolver peak | 52 MB | 51 MB |
| Pio solve (same tree, same target) | 2.49 s | 1.77 s (**-29%**) |
| Pio peak | 63 MB | 48 MB (**-24%**) |

A tight range is roughly 190 live combos per seat against 1176 for a full range after board removal, and htsolver charges for all 1326 either way. Since every spot a user actually solves is a range spot, this is the single largest and least risky win available, and it is a re-indexing rather than an algorithm change.

### Every peak-memory figure above is a SOLVE-PHASE number (corrected 2026-08-28)

Until 2026-08-28 the engine sampled peak RSS when the solve loop ended and wrote
that into `peak_rss_bytes`, so every htsolver peak in the tables above excludes
the artifact export pass that runs immediately afterwards.

That keeps the **Pio comparisons honest** - the harness reads Pio's counter right
after its own `go()`, so both sides are solve-only - and those rows stand. What it
does not describe is what a box has to hold: on `3s Kd Js` at ~30% ranges with
142k decision nodes, the solve phase peaked at 538 MB and the process peaked at
2255 MB, because the export pass holds one record per decision node alive at once.
The line above about a realistic-range flop tree running "with a 242 MB peak"
is a solve-phase figure in exactly this sense.

Both numbers now travel in the metadata (`solve_peak_rss_bytes` and
`peak_rss_bytes`, plus `peak_commit_bytes`), the estimator counts the export term,
and `engine_compare.py` compares Pio against the solve-phase one. Re-running the
sweep would not move any ratio in the tables; it would add a second, larger column.

### Also measured, so nobody re-derives it

- **DCFR is already the right update rule.** Iterations to 0.02% of pot on `9c 5d Jc 7s`: dcfr 1100 (6.07 s), cfr_plus 2000 (10.16 s), plain regret matching did not converge inside 20000 (100 s). There is no free win in swapping the rule.
  **Corrected 2026-08-28: there was a free win in its EXPONENTS.** The conclusion above is about which *rule* to use and it still holds; it was read for years as "the update rule is settled", which stopped anyone from sweeping DCFR's own parameters. `gamma` had been sitting at 1.0 the whole time. See M7.1.
- **Best-response checkpoints cost nothing** *on a TURN tree*. 1000 iterations with a BR pass every 100 vs every 1000: 5.229 s vs 5.226 s, 0.06%.
  **Corrected 2026-08-28: this does NOT generalize to flop trees, and reading it as a general result is how `/compare` ended up with a bad default.** Same SPR 7 flop tree (213356 decision nodes), 250 fixed iterations, no accuracy stop, interleaved runs: `checkpoint_every 5` (50 BR passes) 19.31 / 19.17 s against `checkpoint_every 250` (1 BR pass) 12.37 / 13.36 s. **A BR pass costs about 2.7 iterations there** - it walks the whole tree per seat, so it scales with the tree like an iteration does, and the turn measurement only looked free because 10 passes over 1000 iterations is a hundredth of the ratio being charged here.
  Both ends of the range are therefore expensive, and for opposite reasons: frequent checkpoints pay BR passes, rare ones overshoot the target because **the accuracy stop can only fire at a checkpoint** (`main.cpp`). Expected overshoot is `checkpoint_every / 2` iterations, so the cost is `(N/cp) * 2.7 + cp/2` iterations and the optimum is near `cp = sqrt(2 * N * 2.7)` - about **25-40 for a 250-iteration flop solve**, where both 5 and 250 cost roughly 50%.
  Measured on the four SPR 7 flop boards, `cp 250` against `cp 5`: three boards land at or under 250 and finish in **0.69-0.71x** the time, while `Ah Kd 7c` needs 265, overshoots to 500, and costs **1.44x**. That coin flip is the user-visible symptom.
  Consequence for the numbers recorded elsewhere in this file: **every wall clock measured with `--checkpoint-every 5` is inflated by roughly 55% on flop trees**, M7.1's table included. The iteration counts are unaffected and the gamma RATIOS are unaffected (at a fixed `cp` the BR count is proportional to iterations, so both arms pay the same factor), but the absolute seconds are not the cost of a well-configured solve.
- **Threading is done.** 8.0x on 16 threads (8 physical cores).
- **The DCFR discount sweep is ~10%** of an iteration: dcfr 2.699 s vs plain rm 2.445 s over 500 iterations. Real, cheap to fix, not the gap.

### What would close it, in priority order

1. ~~**Compact the hand universe per solve.**~~ **LANDED 2026-08-26** - see "M6.8" above.
2. ~~**Flip `InfosetLayout` from hand-major to action-major.**~~ **LANDED 2026-08-26** - see "M6.8" above.
3. ~~**SIMD the elementwise inner loops.**~~ **LANDED 2026-08-26** - see "M6.9" above.
4. ~~**Fold the DCFR discount into the per-node update.**~~ **LANDED 2026-08-26** - see "M6.9" above. The justification written here originally ("each traversal writes a disjoint set of nodes, so this is exactly equivalent") was **wrong**, and worth recording as a trap: a traversal for seat p *writes* only nodes where `actor == p`, but it *reads* every decision node, because regret matching runs at opponent nodes too. Discounting node N the moment seat 0 finishes with it would change what seat 1 reads there in the same iteration. The deferred-and-stamped scheme in M6.9 is what actually makes it equivalent.
5. ~~**Stop traversing converged subtrees.**~~ **LANDED 2026-08-26 as M6.10, with a much smaller win than hoped (~10%)** - see the milestone entry and its negative results. The determinism invariant survived intact (the schedule is deterministic), but the slope hypothesis was wrong: freezing cannot reproduce Pio's sublinear scaling.
6. ~~**Suit isomorphism over runouts.**~~ **LANDED 2026-08-26 as M6.11.** Two corrections to what this entry used to claim: the blast radius was designed away (the contained design touches nothing outside the engine), and the per-board arithmetic here was wrong - a usable permutation must fix every board card, so `9c 5d Jc 7s` collapses NOTHING, while ~69% of flops and ~40% of turn boards have at least one usable permutation and gain 1.3-1.6x.

### Sequencing call

Items 1-4 are all pure engineering with no algorithmic risk and they compose: a conservative 3x from the compact universe and 2x from layout + SIMD puts a realistic-range turn spot near 0.9 s against Pio's 1.77 s. That is the "honestly faster" bar, reached without touching the determinism invariant, and it should come **before** M7.

Item 5 is what makes hard boards and flop trees scale, and it is the one to do deliberately and last of the performance work, because it changes what the engine promises about reproducibility.

Re-run `bench_boards.py --ranges tight` after each item; it is the only number that settles the argument.

Next (config schema already carries the keys; do not re-plumb):

- **M8 SPLITS IN TWO, and the preflop half is done** - see "M8a" below for the results.

- **M8a - multiway PREFLOP (jam/fold). LANDED 2026-08-30.**
  It has no postflop tree, so it does **not** force the depth-limiting decision, and it de-risks every N-seat data path (config, tree, terminal, agents, artifact writer, both readers) against a tree that fits in cache.
  It is also the only multiway milestone with a real external correctness gate: published heads-up Nash push/fold charts.

- **M8b - multiway POSTFLOP (3+ players)**: N-seat public tree over streets, fast side-pot terminal path, NashConv already generalizes. `multiway_no_nash_guarantee` stays surfaced - CFR converges to coarse correlated equilibria with 3+ players.
  **Both halves of the groundwork landed 2026-09-07** (see the two sections below): the terminal sweep **generalizes at O(H)** (`src/eval/terminal3.hpp`), and `build_postflop_tree` is now **N-seat** with the heads-up tree bit-identical. So M8b can be built EXACT rather than depth-limited-from-the-start for correctness, and what remains is wiring `NlhePostflopGame` to N seats plus the config surface - engineering, not research.
  **This is the milestone that forces the depth-limiting decision, and it should be designed with that in mind rather than built exact-only and retrofitted.** A 3-way tree is at least 8x the size of the heads-up equivalent and costs GTO Wizard 1.5x per iteration on flop/turn and 2x on the river even after their reductions; their own *classical* engine needs "multiple minutes on 64 cores" for a 3-way turn. Exact full-tree multiway at interactive speed is not a thing anyone has shipped. The shape that works, and that they use, is **exact on the river** (no future left to approximate, and they explicitly run no network there) with **depth-limited turn and flop**. Building M8 as exact-everywhere first would produce something correct that cannot be served on demand, which is half the product.
### M8a - multiway preflop push/fold. Landed 2026-08-30.

`game: "nlhe_preflop"` with `preflop.action_set: "jam_fold"`, 2 to 9 seats, unequal stacks, blinds and antes.
The 4-way 10bb target spot (blinds 1/2, stacks 20) solves **end to end in about 7 s**, of which 4.7 s is table construction and 2.4 s is the solve.

**The board is not in the tree, and that is the load-bearing decision.**
Runouts as chance-node children would make the cards PUBLIC, which is a different and far easier game; and `CfrSolver` cannot express infoset-sharing siblings without breaking bitwise determinism.
So the tree is pure betting - **29 nodes for 4-way jam/fold: 14 decision, 15 terminal (4 fold, 6 two-way showdowns, 4 three-way, 1 four-way)** - and the whole board average lives inside `Game::terminal_values`.
`build_preflop_tree` is a separate file from `build_postflop_tree` on purpose: the postflop builder is 2-player in every line of its recursion and produces the Pio-gated tree, and the structural difference is that **a preflop fold is not terminal** until one seat remains.

**Two estimators, because heads-up and multiway are different problems.**

- **k = 2: the board expectation COMMUTES with the sum over opponent hands**, so a static pairwise matrix `e2_` is exact in the limit. Built once from `pair_count` boards, every heads-up showdown is then one matvec with **no per-iteration board loop at all**.
- **k >= 3: the value contains a PRODUCT over opponents inside the board expectation**, which does not factorize and for which no static table exists. Those terminals average over `iter_count` boards, a FIXED sample drawn once at construction. Fixed is what separates this from `SamplingConfig`, which redraws per iteration and is therefore guarded by `sampling_exact()`: a fixed sample makes the solve an exact solve of a well-defined sampled game, so it genuinely converges and the accuracy stop keeps its meaning.

**Suit symmetrization of `e2_` is the highest-value line in the milestone, and it was not in the plan.**
Pairwise all-in equity depends only on the two hands and the suit-invariant board distribution, so it must satisfy `E2[h][o] == E2[pi(h)][pi(o)]` for every suit permutation - and it does **not** depend on the ranges, so this holds unconditionally.
A finite board sample does not satisfy it. Projecting onto the suit-symmetric subspace removes error and adds no bias, and the 24 images are near-independent, so it is worth about a sqrt(24) ~ 4.9x noise reduction for one cheap pass.
Without it the four combos of `J3s` came out with jam EVs spread over **0.11 chips** at `pair_count` 20000 - larger than the entire jam/fold margin of a threshold hand, and visible in the chart as suits disagreeing about a hand class.
With it the measured within-class spread is **exactly 0.00000**, which `tools/bench_board_sample.py` reports as a regression guard.

**Two normalization bugs, both found by writing the reference rather than by reading the charts, and both of which produced plausible-looking charts.**

1. **The win side and the commitment side rode different measures.** The multiway branch averaged over every sampled board, counting hero-blocked ones as zero, while the commitment term used the unrestricted opponent mass - quietly shrinking every jam by the ~34% of boards that conflict with four known cards. The fix is to make the middle factor a pure equity FRACTION (`num/den` accumulated over the same boards) and multiply by `compat_weights`, which is exactly the form the `e2_` path already had. That is why heads-up was right and multiway was not.
2. **Seats that could not win a layer were not weighting its board distribution.** A seat that is folded, or alive but committed below a side pot, still holds two cards and so still decides which runouts were possible. Leaving it out conditioned the layer on a different board distribution than the deal allows: measured at **4-5% of the layer's value**, and shown to be systematic rather than noise by holding steady when the sample went from 3 boards to 40. Every seat now contributes a per-board factor to both numerator and denominator.

**Validation.** `tests/test_multiway_terminal.cpp` gates `terminal_values` against a brute-force O(H^k) reference built on `showdown_share` - independently written, side-pot correct, and already covered by `test_terminal.cpp`.
Agreement is **1.1e-7 relative** on 3- and 4-way showdowns and on layered side pots with three distinct commit levels.
The reference had to be taught the engine's measure to get there: the estimator integrates over (board, deal) PAIRS jointly, not board-averages within each deal, and the two coincide exactly under full card removal.
Layers with exactly one eligible opponent are skipped by that gate and covered by the heads-up path instead, because they are answered out of `e2_` and so integrate a different board set.

`tests/test_preflop_game.cpp` adds the product-facing gates, all self-contained with nothing checked in:

- **Heads-up 10bb is an exact hand-by-hand best response**: each hand's jam and fold value is recomputed from `terminal_values` under the solved opponent strategy, and every pure action agrees with the sign while every mixed hand is indifferent. 762 pure jams, 556 pure folds, 8 mixed, **worst inconsistency 0 chips**.
- **The chart lands where published Nash charts do**: SB jams **57.8%** of combos and BB calls **37.3%**, against a published 58-60% / 37-40%. Asserted as a band rather than a golden file - wide enough not to be a chart test in disguise, narrow enough that a mispriced all-in equity would miss by tens of percent.
- **4-way position ordering**: CO **25.4%** < BTN **33.1%** < SB **57.8%** open jams, and the big blind calls 37.2% against the SB but only 17.5% against the CO.

**The honest caveats, measured rather than argued:**

- **Nothing is bucketed.** Every combo carries its own regret row, strategy row and EV; the 169 rollup is export-only aggregation exactly as it already is postflop. **Abstraction-free in the hand dimension, sampled in the chance dimension, exact on hero blockers.**
- **Opponent-vs-opponent card removal (bunching) is dropped at 3+ seats**, and is exact at 2. The inclusion-exclusion over collision events grows combinatorially, and the strength-conditioned per-card sums it needs cost roughly 52x the current sweep. Its cost surfaces as a chip-conservation error: root EVs on the 4-way spot sum to **0.068 chips instead of 0** against a 3-chip root pot. `test_preflop_game.cpp` reports that number and guards it loosely.
- **CFR has no Nash guarantee at 3+ players.** `multiway_no_nash_guarantee` already fired correctly and now travels on real artifacts.

**No artifact format bump, and that was verified rather than assumed.**
The `.hta` layout was already N-seat: the node record carries `i32[9]` per-seat commitment and every node blob is prefixed with its own `u16 num_seats` and per-seat counts.
Only a `num_seats() != 2` guard and a pair of scalar EV fields stood in the way.
`tests/test_artifact_roundtrip.cpp` now round-trips a 4-seat artifact with a short stack, which is the test that proves it - so the one-commit rule (spec + both readers + regenerate the fixture) is not triggered.
`SolveStats::ev_seat0/ev_seat1` became `std::vector<double> ev_chips`; metadata gained `stacks`, `preflop` (derived button and blind seats plus the action order, so no consumer re-derives the heads-up blind exception), `board_sample` and `opponent_card_removal`.
There is deliberately no `folded_mask` on the record: a fold edge names its actor through its parent, so the alive set is derivable, and a redundant copy could disagree with the tree.

**The board-sample defaults are measured, not picked** (`tools/bench_board_sample.py`, heads-up 10bb, two seeds per rung):

| pair_count | jam% | classes flipped vs the finest rung | within-class EV spread | setup |
|---|---|---|---|---|
| 5000 | 57.79 / 58.43 | 4 / 6 | 0.00000 | 1.2 s |
| 20000 | 58.48 / 58.13 | 2 / 1 | 0.00000 | 4.7 s |
| 80000 | 58.09 / 58.08 | 1 / 3 | 0.00000 | 18.9 s |
| 200000 | 58.59 / 58.37 | 0 / 2 | 0.00000 | 47.2 s |

Setup is linear in `pair_count` and the answer is essentially converged from 5000: the jam percentage moves under a point across a 40x range, and the residual 1-3 flips are boundary classes that are genuinely mixed (seed 1 at 200000 still shows 2).
**20000 is the knee that fits an on-demand solve** and is the default.

#### Bunching, half closed: the MASS is corrected, the FRACTION is not (2026-08-30)

Prompted by a user comparison against MonkerSolver on the 4-way 10bb spot, which is worth recording because the diagnosis came out of arithmetic rather than opinion.

**First, what the gap was not.** Re-running with **8x the multiway boards (4000), 5x the pairwise matrix (100000) and a 6.7x tighter target** - 128 s against 7 s - moved the root EVs by **0.05-0.08 bb/100**. The residual is bias, not variance, and no amount of sampling touches it.

**What it was.** Converting Monker's mchip at 2000/bb, every seat was high and the four excesses summed to **exactly** the chip-conservation error:

| seat | Monker | before | gap | after | gap |
|---|---|---|---|---|---|
| BTN | +24.1 | +24.74 | +0.64 | +24.23 | **+0.13** |
| CO | +17.0 | +17.41 | +0.41 | +17.20 | **+0.20** |
| SB | -12.2 | -10.53 | +1.67 | -11.46 | **+0.74** |
| BB | -28.9 | -28.12 | +0.78 | -28.66 | **+0.24** |
| **sum** | **0.0** | **+3.50** | **+3.50** | **+1.30** | **+1.30** |

(bb/100. Monker's own EVs sum to zero, which is what makes the comparison usable as a gate at all.)

**The fix, and why it is affordable in one place and not the other.** The dropped correction enters in two places, and they cost wildly different amounts:

- The profile **MASS** (`compat_weights`, and through it `total_profile_weight` and every terminal's normalizer) carries no board and no strength conditioning. Removing opponent-vs-opponent collisions there is one 52-wide pass per pair per hand - `sum_c Ca(c|h) Cb(c|h) - sum_o ra(o) rb(o)`, where the second sum puts back the same-combo pair the first counts twice. Landed.
- The equity **FRACTION** - the chips-per-unit-mass the per-board sweep produces - would need the same pairwise sums recomputed **at every strength threshold on every sampled board**. That is a rewrite of the hottest loop, not an extra pass. Not landed.

The split was not a guess about where the error lived; the per-seat gaps summing exactly to the conservation error is a signature of a measure error rather than a ranking error, and correcting the mass alone removed **63%** of the total gap for a solve that went 7 s -> 8.5 s.

**Exact where it can be, measured where it cannot.** With two opponents there is exactly one collision pair, so first-order inclusion-exclusion is the whole expansion: `compat_weights` matches a brute-force enumeration of pairwise-disjoint profiles to **8.7e-8** at three seats, and `terminal_values` matches the `showdown_share` reference to **1.3e-7** there. At four seats three pairs mean profiles where two different pairs collide at once, which the first-order term leaves in; that residual is asserted only as "much closer to exact than the uncorrected mass" (3x on the test universe) rather than against an absolute bound, because the gate's deliberately tiny 34-combo universe collides far more often than the 1326 a real solve carries.

The layered side-pot gate now compares **per unit of profile mass** on both sides. Layers need four seats to exist, so its mass carries the triple term; dividing it out keeps that test on what it is actually for - layer amounts, eligible sets, tie expansion - all of which live in the per-unit half. It passes at 1.0e-7.

**What is left, measured rather than argued.** A 3-seat solve has an exact mass, so its remaining conservation error is purely the fraction: **0.020 chips** on 3-way 10bb. `tests/test_multiway_terminal.cpp` reports the per-hand size of the fraction gap directly. Closing it is the hot-loop rewrite above, and it is what stands between 1.30 bb/100 and matching Monker outright.

#### Then the fraction too, because conservation is all-or-nothing (2026-08-30)

The mass-only fix above left root EVs summing to 1.30 bb/100 instead of zero. That residual is not a rounding artifact to be shrugged at: **chip conservation holds if and only if every seat integrates the identical set of deals**, and a rule phrased as "the others must miss MY cards" defines a different set for every hero. Half-correcting it - exact mass, hero-only fraction - is exactly the shape that cannot conserve, because the two halves are then two different measures multiplied together.

So the fraction was rewritten too. `layer_masses` replaces the per-opponent sweeps with ONE joint sweep over the board's tie groups, carrying per-card accumulators for every other seat and every pair of them, so the pairwise collision term can be evaluated at each hero hand's own strength threshold. `worse_and_tie` and `board_compat` are gone, superseded.

**Two more things changed that are not the correction itself and matter as much.**

- **A single scale, not a per-hand ratio.** `num/den` per hand corrects for a hand happening to be blocked by more of the sampled boards than average - lower variance, and tempting. But it gives every hand its own effective measure, and chips only conserve when every hand integrates the same one. One shared constant leaves the imbalance as variance, which shrinks with the board sample, instead of as a conservation error, which does not.
- **A folded hero is measured on the sampled mass too.** It wins nothing and pays what it put in, so the chips are trivial - but charging it against the board-free mass while the seats still in the hand are valued over sampled deals puts one seat at that terminal on a different measure than the others.

**Two bugs, both found by the per-terminal conservation gate and neither visible in a chart.**

1. `classify` collapsed "better than hero" into "not dealable", so the total column never removed hero-blocked hands that happened to beat hero.
2. The same-combo term was skipped whenever the two states differed - correct only for worse-versus-tied. **kTotal CONTAINS both**, so every pair involving a bystander lost its correction entirely. It showed up only at terminals with a folded seat, which is why the 3-way tree failed at exactly one node.

**Where it landed.**

| | before any bunching work | mass only | mass + fraction |
|---|---|---|---|
| 3-way 10bb, sum of root EVs | 1.00 bb/100 | - | **0.04 bb/100** |
| 4-way 10bb, sum of root EVs | 3.50 | 1.30 | **-0.55** |
| 4-way wall clock | 7 s | 8.5 s | **216 s** |

`tests/test_multiway_terminal.cpp` gates it directly: per-terminal conservation is **1.3e-8 of the pot at two and three seats**, and `terminal_values` matches the brute-force `showdown_share` reference per unit of profile mass to **1.4e-7** at three seats.

**Four or more players cannot be made exact this way, and that is a property of the expansion rather than a missing line of code.** With three opponents there are three collision pairs, and first-order inclusion-exclusion gives a deal weight of `1 - (number of colliding pairs)`. A deal where two different pairs collide gets `-1` from a seat that is clean and `0` from the seats caught in a collision - not the same number, so the measure stops being seat-independent. Fixing it needs the second- and third-order terms, and those are `O(H)` per hero hand per board (a sum over one opponent's whole range for each of the other two's collision masses), which measures at roughly `3e10` operations per iteration. Intractable at this shape.

The two escape routes, recorded so they are not re-derived: treat hero's own collisions to first order as well, which restores symmetry at any seat count but degrades hero blocking from exact to approximate - the dominant effect, currently free; or abandon the factorized sweep for sampled deals, which is manifestly symmetric and is what a sampling solver like MonkerSolver gets for free, at the cost of its 55,934 tree passes against our 25.

**A note for anyone reading Monker's abstraction dialog while debugging this: bucketing and bunching are different things with opposite effects.** Bucketing merges strategically similar hands so they must be played identically - a hand abstraction, which makes the answer less exact and which the vectorized core does not do. Bunching is card removal between opponents, which makes it more exact.

**Correction (2026-08-30): Monker's texture abstraction is NOT inert on a jam/fold tree.**
An earlier version of this note claimed a preflop-only sim leaves the bucket settings unused; running the 4-way ALLIN/FOLD tree in Monker disproved that from its own output.
The run wrote `holdemturn_30_4.ser`, which decodes (zlib + Java serialization) as a `TIntObjectHashMap` of exactly **16,432 entries - the suit-isomorphic turn-board count** - each an ~548-entry `TShortShortHashMap` from a packed hand key to a bucket in 0-29: a per-canonical-board 30-strength-bucket table for texture tier 4.
A jam/fold tree has no turn strategy to store, so the only consumer is the runout evaluation; with the running-stats arithmetic (~2,366 tree nodes against a 29-node betting tree) and the texture-sensitive RAM estimate, the conclusion is that Monker walks all-in runouts through abstracted chance structure with hand strength carried at 30 buckets per canonical board.
Its jam/fold EVs therefore carry board/strength abstraction error of their own, the recorded comparison bands stay TOLERANCE bands rather than exact-match gates, and part of any residual gap belongs to Monker's side of the table.
The sampled core (M8c) deals real boards and evaluates exact 7-card strength per deal, so it is strictly more exact at these terminals.

Still open in M8a: the equity-fraction half of bunching (above), real preflop bet sizings (the tree builder's `open_bb` / `raise_pct` / `max_raises` fields exist and are refused), and a 3-player toy game as a cheap CI gate for the N-seat CFR loop.

### M8c - the sampled-deal solver core. Landed 2026-08-30.

The escape route M8a recorded, taken: **deal the cards instead of correcting for not dealing them.**
`SampledCfrSolver` (`src/solver/sampled_cfr.*`) is a second solver core beside the vectorized `CfrSolver`, selected by `algorithm.family: "sampled"`, sharing the tree builder, config, artifact writer, CLI and thread pool - and sharing nothing of the hot loop, which stays byte-identical.

**The shape is chance-sampled CFR with the hero vectorized.**
Each iteration draws ONE deal - a hand per seat plus a full board, without replacement - shared by all of that iteration's seat traversals.
The traversing seat stays vectorized over its whole compact universe with deal-colliding hands zeroed (hero blockers exact, as everywhere else in this engine); every other seat is pinned to its dealt combo and walks as a scalar reach; action loops enumerate rather than sample.
Collisions cannot occur by construction and every deal's payoffs sum to the pot deal by deal, so **chip conservation holds at ANY seat count as a property of each sample** - the thing the factorized first-order expansion provably cannot reach at 4+.
Ignoring the hero's own dealt cards during its traversal is unbiased by an exchangeability argument recorded in `game/deal_game.hpp`.

**Determinism kept to the house standard.**
Iteration t's deal is a counter-based function of (seed, t) (`solver/deal.hpp`, the sibling of `sample_draw`); batches of `algorithm.sampled.batch` iterations run against regrets frozen at batch start (lanes only read the master and write private delta buffers, so freezing costs nothing); iteration t belongs to lane t mod `lanes`, and lanes fold back into the master SERIALLY in lane order.
The result is a pure function of (seed, iterations, batch, lanes); `tests/test_sampled_kuhn.cpp` asserts BITWISE equality of the raw arrays between 1 and 8 threads.
Discounting is linear at batch granularity (batch k's weight becomes k/n), applied serially.

**Two bugs the gates caught, and one diagnosis that was wrong first.**
Kuhn initially converged to a stable wrong equilibrium at nashconv 0.16; the first hypothesis - too few strategy revisions at batch 512 - was disproved by batch 32 landing on the identical number.
The real bug: terminal values for deal-blocked hero hands were never zeroed, so a Fold terminal's constant and a showdown row's garbage fed regret to exactly the hands the opponents were holding.
The vectorized core does this zeroing implicitly through the opponent REACH VECTOR inside `terminal_values`; a pinned scalar reach cannot, so the sampled traversal zeroes an explicit blocked list at every terminal.
The second bug: Kuhn's `hands_blocking_card` answered empty (the vectorized core never asks - no chance nodes), making the hero-universe masking a silent no-op there.
And a measurement lesson: the 3-way solve "plateaued" at nashconv 0.27 flat from 200k to 600k iterations - which was not the solve but the measuring stick.
The sampled core solves the TRUE game (a fresh board every iteration), so best response against a 40-fixed-board evaluator reports the game mismatch as a floor; at 2000 boards the same profile measures under 0.05.
Measure against a fine evaluator, not with more iterations.

**Measured, 2026-08-30, 16 threads:**

| gate | result |
|---|---|
| Kuhn, 200k iters | nashconv < 0.02 of a 2-chip pot, EVs conserve to 1e-4 |
| Leduc, 400k iters | nashconv < 0.05, strictly decreasing, bitwise across thread counts |
| HU 10bb, 150k iters | nashconv **0.0044 chips**, SB jam / BB call inside the published bands |
| 3-way 10bb, 150k iters | root EVs sum to **0.001 chips** against the exact evaluator |
| 4-way 10bb, 200k iters | see below |

The 4-way 10bb target spot, against the recorded MonkerSolver reference (bb/100):

| seat | Monker | factorized (216 s) | sampled |
|---|---|---|---|
| SB | -12.2 | -11.98 | **-12.05** |
| BB | -28.9 | -29.79 | **-29.81** |
| CO | +17.0 | +17.20 | **+17.04** |
| BTN | +24.1 | +24.03 | **+24.25** |
| sum | 0 | -0.55 | **-0.56** |

The -0.56 sum is NOT the profile: it is the measuring evaluator's own first-order residual (the same -0.55 signature the factorized solve carries), because per-seat EVs still ride `Game::terminal_values` at 4+ seats.
The profile's own measure conserves by construction; a sampled EV export that would make the DISPLAYED numbers conserve too is the recorded follow-up.
Both solvers now sit within the tolerance band of a Monker reference that is itself abstracted at the runout (see the correction note above), so the band is the strongest claim the comparison supports.

**Cost, measured (16 threads, 4-way 10bb), and the bug that hid in it.**
`SampledCfrSolver::split_budget()` returned 1.
That reads as a statement about this core's own traversal - which is true, iterations parallelize across lanes, not across subtrees - but `split_budget()` is not read by the solver at all.
It is the fan-out budget the CONSUMERS take: `compute_best_response` and the artifact export pass both fork sibling subtrees onto the pool with it.
Returning 1 pinned both to a single core, and since both are `Game::terminal_values` walks over the factorized evaluator, they were most of the wall clock: a user watching Task Manager saw ~70% for a few seconds and then ~6% (one core of sixteen) for a minute and a half.
It now returns `threads * 4`, the same policy `CfrSolver` uses, and the outputs are bit-identical (the BR fold-back was already serial and in child order).

| phase | before | after |
|---|---|---|
| 200k deals, end to end | 93 s | **25 s** |
| 600k deals, end to end | ~98 s | **32 s** |
| best response (one pass, 500 boards) | ~38 s | **~8 s** |
| artifact export (per-hand, all nodes) | ~45 s | **~8.6 s** |
| engine test suite | 80 s | **62 s** |

The marginal iteration rate is ~57,000 deals/s, so at 600k the split is roughly setup 4.6 s + iterations 10.6 s + best response 8.2 s + export 8.6 s.
**The factorized measuring stick is still the majority of it**, and `board_sample.iter_count` scales it linearly while the sampled solve never reads that value - so it is the honest wall-clock knob, priced in EV display noise rather than strategy quality.
The export pass is not "the root EVs": it stores per-hand, per-seat reach and conditional EV for EVERY decision node, and each terminal it touches runs the 500-board layer sweep.

#### The suit quotient and the rollup payload (2026-08-31)

Prompted by a user question that turned out to be two questions with one answer: why upload per-hand data a preflop chart never renders, and can the variance come down.

**The quotient.** `algorithm.sampled.symmetry` (default on) makes the sampled core store one row per 169-class suit orbit on preflop trees: `DealGame::hand_classes` reports the map (built from `combo_class_index`), storage shrinks 8x, and `average_strategy` expands class rows back to the per-hand contract, so members of a class emit BITWISE-identical rows (gated in `test_sampled_preflop.cpp`). This is a lossless relabeling, not abstraction - preflop, no infoset can tell suits apart, so the classes are exactly the orbits of the suit group. The identity path (games reporting no quotient, or `symmetry: false`) is bit-for-bit the original solver.

**The variance result, measured rather than repeated.** The naive expectation was ~8x sample pooling per row. The realized nashconv gain at equal deal budgets:

| spot | without | with | ratio |
|---|---|---|---|
| HU 10bb, 50k deals | 0.01022 | 0.00902 | 1.13x |
| 3-way 10bb, 150k deals (exact evaluator, 2000 boards) | 0.00797 | 0.00729 | 1.09x |
| 4-way 10bb, 200k deals (first-order evaluator) | 0.04038 | 0.03900 | 1.04x |

The gap between 8x and 1.1x has a mechanism: members of a class share each deal's board and pinned opponents, so their counterfactual samples are heavily correlated, and pooling correlated samples buys little. The quotient still earns its default - suit asymmetry in the OUTPUT is now structurally impossible (previously pure cosmetic noise), memory is 8x smaller, and it costs nothing (marginally faster). But anyone hunting a large variance win should look at the chance dimension (the board), not the hand dimension: the deal-to-deal board noise is the common factor the quotient cannot touch.

**The payload.** `dump-json --fields rollup` emits node structure plus the 169-class rollups and none of the per-hand fields; the watcher uploads that for pushfold jobs. Measured on the 4-way artifact: 5.93 MB full -> 217 KB rollup (27x). `/multiway` renders identically - it never read the per-hand fields - and old full payloads remain a superset, so previously stored results still load.

**What stays on the factorized path, deliberately.**
Best-response diagnostics and the artifact export's per-hand reach/EV fields ride `Game::terminal_values` - exact at 2-3 seats, first-order at 4+ (artifacts stamp `solver_family`; the export caveat is `export_ev_estimator` territory).
The 2-seat `e2_` path and the 3-seat factorized estimator stay: exact, fast, and the only deterministic cross-check oracle the sampled core has.
The 216s corrected 4-way demotes from product path to reference oracle; `/multiway` emits `family: "sampled"` for 4+ seats and stays vectorized at 2-3.

**Follow-ups this core unlocks, in the order they are likely to matter:** a sampled EV export (displayed EVs conserving at any seat count); ICM as a terminal payoff transform on `DealGame` (the sampled core evaluates concrete stacks exactly where ICM applies); bucketed multiway POSTFLOP and PLO through the `InfosetIndexer` seam (buckets/node = strength buckets x texture classes over suit-isomorphic boards - in scope for THIS core only, see the per-core rule below); QRE and real preflop sizings ported over.

**Heads-up postflop on the sampled core (2026-09-07): a comparison path, not the product path.**
`NlhePostflopGame` now wears `DealGame` too, so `algorithm.family: "sampled"` runs any 3/4/5-card root board and `/compare` can race the two cores to one accuracy target (`sampledConfig` on a compare job; both artifacts stamp `metadata.convergence`).
What it is: uniform dealing from the deck minus the root board, hole cards then the runout in deal order (`Deal.board` carries ONLY the runout - the traversal follows `board[chance_depth]`); strengths read off the evaluator the tree already built for that completed board; showdown values against the pinned opponent; iso refused by the parser (the core reads storage directly and cannot go through the redirect).
What it is not: fast on tight ranges - a dealt hand outside a seat's range weighs zero, so the effective sample size per hero traversal is the OPPONENT's range fraction (measured: a 3%-range flop spot sat at 26% of pot exploitable after 200k iterations, while a full-range river reached 3.5% at 400k).
Two bugs paid for on the way: `ev_walk` matched `deal.board[0]` at every chance level (fine preflop and on a turn tree, threw on a flop tree's river card), and `sampled_ev` weighed every deal 1.0 - correct only for identical unweighted ranges, i.e. every preflop spot so far - so it now weights by the range product, bit-identical on full ranges.
The EV pass on postflop deals seats' hands IN PROPORTION to their ranges with the exact importance weight (`DealGame::sample_ev_deal`), which is legitimate there (every seat pinned, no runout marginal to bias) and is what turned a 92/8 EV split on a 70/30 spot into 69.5/30.5.
The same trick is NOT legitimate for the training deal: the runout avoids the hero's own dealt cards, so a range-proportional hero hand biases the runout the vectorized hero sees. The exact fix is one deal per seat per iteration - a change to the iteration structure and its determinism gates - recorded here rather than built.
Capacity facts that shape a compare config: every lane holds a full copy of solver storage (`lanes: 4`, not 16, on a turn tree) and the per-batch discount and fold sweep the whole store (`batch: 4096`); a touched-node fold is a bitwise-safe follow-up.
First measurement: on a full-range river tree the sampled core needs ~400k iterations (7 s on 16 threads) to reach 3.5% of pot where the vectorized core reaches 0.02% in 600 iterations (0.06 s) - stochastic 1/sqrt(T) against an exact gradient, exactly the trade the two cores make.

### M8d - depth-limited solving, first measurement. Probe landed 2026-09-07.

The experiment `docs/perf-plan.md` called for, run rather than argued.
It answers "what does truncating the tree actually cost", and the answer overturned the plan that motivated it.

**The mechanism.**
`PostflopTreeParams::depth_limit` (config key `algorithm.depth_limit`, `"flop" | "turn"`) makes every betting line that ends that street a `TerminalKind::DepthLimit` leaf instead of a chance node, so the streets below are never built.
One branch in `street_end()` does it, and because every street crossing funnels through there - the all-in chain included - that one branch truncates all of them.
The solver needed no change at all: a leaf is a terminal, and the portfolio version's leaf is an ordinary decision node.

`src/solver/depth_limit.*` holds the rest: the lockstep truncated-to-full node map, the two leaf-value extractors, and the strategy sources that make the result measurable.
`tools/depth_limit_probe.cpp` (`dl_probe`, a CMake target) runs the whole loop.

**Measuring it correctly is the part that took the thought.**
A depth-limited solve produces a strategy only ABOVE the limit, so it is not a complete strategy and its own reported exploitability is meaningless.
The probe completes it with the blueprint below the limit (`HybridStrategySource`) and runs `compute_best_response` over the FULL tree.
That number is what truncation costs.

`BlueprintOnTruncatedSource` is the gate that makes any of it trustworthy: play the blueprint's own strategy on the truncated tree and the root EVs must reproduce the full solve's, because the leaf table was built against exactly those reach vectors.
It agrees to 6.2e-08 chips.
Without it a catastrophic exploitability number is indistinguishable from a plumbing bug, and the first result WAS catastrophic.

**The two leaf models, and the result.**

The obvious model is one frozen value per hand: store the blueprint's conditional continuation value and multiply back the opponent's live compatible reach mass.
The exact model stores the full per-hand-pair matrix `u0(h, o)` per leaf and does a real matvec against the live reach, deriving seat 1 by subtraction from `u0(h,o) + u1(o,h) = root pot`.

| | flop tree, limit flop | turn tree, limit turn |
|---|---|---|
| blueprint (reference) | 0.0405% | 0.0389% |
| frozen scalar leaf | **43.19%** | **127.53%** |
| exact matrix leaf | **0.4284%** | **0.5299%** |
| conservation residual, scalar | -16.58 chips | +19.67 chips |
| conservation residual, exact | 0.00 | 0.00 |
| nodes | 191844 -> 9 | 3237 -> 21 |
| solver memory | 4590 MB -> 13 MB | 263 MB -> 17 MB |
| per-iteration, scalar | 1990x | 34.6x |
| per-iteration, exact | 113x | 2.8x |
| matrix build | 121.8 s | 1.74 s |

**Frozen range shape was ~99% of the error; the frozen continuation was ~1%.**
Of the flop tree's 43.15 points of error above the blueprint, 0.39 survives the exact matrix (99.1% was the shape); on the turn tree 0.49 of 127.49 survives (99.6%).

**This inverts the perf plan's recommendation and that correction is the milestone's real output.**
The continuation-strategy portfolio was scheduled first on the theory that non-adaptivity was the problem.
It is worth about 0.4% of pot, not 43%.
A portfolio built on frozen SCALAR tables would inherit the dominant error and should not be built at all.

**Why the frozen scalar fails, precisely, because it is a trap worth naming.**
Two independently frozen per-seat tables stop describing one game the moment the strategy above the limit moves off the blueprint: each seat's value is rescaled by the OTHER seat's live reach while its own shape stays fixed.
The truncated game then pays out 83.42 chips into a 100-chip pot on the flop tree and 119.67 on the turn tree.
CFR is no longer minimizing regret in any zero-sum game, and what it converges to is an artifact.
The symptom is legible in the strategies: decisions that compare a leaf against a FOLD terminal barely move (31.0% -> 31.1%), while decisions comparing leaf against leaf are destroyed (OOP flop bet 19.1% -> 84.3%; on the turn tree OOP jams a stack it never jams under the blueprint, 0.0% -> 65.5%).
The invariant that falls out, and it belongs on any future leaf model: **a leaf model must be zero-sum by construction.**
The exact matrix is, because seat 1 is derived rather than stored, and its residual is 0.00 in both directions.

**Cost, honestly.**
The exact matrix costs `leaves x H^2` per iteration, so it only pays when the replaced subtree is much more expensive than that: the flop tree (191844 nodes, 3 leaves) keeps 113x, the turn tree (3237 nodes, 7 leaves) keeps 2.8x.
That is a ratio rule, not a street rule.
Building the matrices is one subtree traversal per opponent hand per leaf - `num_hands` traversals, embarrassingly parallel.
That is 121.8 s on the 100%-range toy flop tree, over 4x the blueprint solve, and the 100%-range case is the pessimistic one: the build is linear in the hand universe, so the realistic tight15 spot below (156 hands against 1176) pays **8.4 s, about 0.16x its blueprint**.
The compact hand universe therefore helps this the same way it helps everything else, and quoting the full-range number as the cost of the technique would be wrong.

**Per-iteration ratios are not speedups. Time to equal accuracy is, and it was measured on a large flop tree** (`configs/_bench/flop00.json`, the SPR 7 tight15 family: 594838 nodes, 213356 decision, 156-hand universe, 1866 MB).

| | |
|---|---|
| truncated tree | 27 nodes, 9 depth-limit leaves, 2.41 MB + 0.84 MB of matrices |
| depth-limited asymptote | **2.28% of pot**, reached in **0.069 s** |
| full solve to the same 2.28% | **4.95 s** |
| **speedup at equal accuracy** | **72x** |
| offline cost | blueprint 50.9 s + leaf table 8.4 s = **59.2 s**, once per spot |

Break-even is about 12 queries against one blueprint, and only for callers who accept 2.3%; anything tighter needs the full solve regardless, because the depth-limited solve cannot get there at any iteration count.

**Two findings from that curve matter more than the 72x.**

**The accuracy cap is config-dependent and much worse on a realistic tree.**
The toy config floored at 0.43%; this one asymptotes at 2.28%.
The difference is the flop betting round: one 50% bet and no raises gives 3 leaves, two bet sizes plus raises gives 9, and every additional leaf is another place a single frozen continuation is wrong.
So the frozen-continuation error - which is exactly what a portfolio buys back - is worth roughly **2% of pot on a realistic tree, not 0.4%**.
That is 5x more than the toy config suggested and it partially rehabilitates the portfolio, though still nowhere near the 43% it was originally scheduled against.
The scalar/exact split is unchanged here: 96.70% against 2.28%, so the frozen range shape is still 97.8% of the error.

**Real-game exploitability is NOT monotone in iterations, and this is a trap.**
The depth-limited solve converges to the equilibrium of the TRUNCATED game, which is not the equilibrium of the real one, so it descends, bottoms out, and then degrades as it converges more exactly to the wrong game:

```
   512 iters  2.62%      8192 iters  2.25%
  1024 iters  2.03%     32768 iters  2.34%
  2048 iters  1.88%  <- best        65536 iters  2.28%  <- asymptote
  4096 iters  1.93%
```

**More iterations eventually make a depth-limited solve worse.**
"Solve to convergence" is the wrong stopping rule for one, and `target_exploitable_pct` measured inside the truncated game would be actively misleading - it reports the truncated game's own accuracy, which keeps improving while the real answer decays.
The transient minimum is not a usable operating point either: stopping there on purpose requires already knowing the answer.
The probe therefore times against the asymptote and reports the minimum only as an observation.

**The exact matrix does not reach multiway, which is what this was for.**
Storage is `H^(N-1)` and the build is `H^(N-1)` traversals.
Two seats is 1.4M entries and 5.5 MB per leaf, comfortable.
Three seats at full ranges is 6.5 GB per leaf, dead; at realistic tight ranges (H ~ 300-500) it is 100-500 MB per leaf and hundreds of thousands of traversals, marginal.
Four seats is gone.

So the measurement points at the value network for the multiway case rather than at the portfolio, and it arrived there from a number rather than from the literature: a multiway leaf model has to take both ranges as INPUT, return per-hand values, and be zero-sum by construction, without tabulating anything of size `H^(N-1)`.
That is DeepStack's counterfactual value network.
See `docs/perf-plan.md`, "The fork".

**Not built, deliberately:** the portfolio leaf (a k-action opponent decision node, which the solver already handles), reuse of a leaf table across configs (it is keyed to the leaf's public state, so a different flop sizing invalidates it), and any artifact/CLI path - `algorithm.depth_limit` is parsed and gated but `engine solve` has no leaf-table source, so a depth-limited solve throws rather than inventing values.

### M8b groundwork - the 3-way terminal sweep. Measured 2026-09-07.

The question M8b turns on, settled by measurement rather than argument: **the showdown sweep generalizes to three seats at O(H).**

The 2-player showdown is O(H) for every hero hand against the whole opponent range, which is the reason exact heads-up postflop is affordable at all.
At three seats the hero needs `sum over mutually disjoint (o1, o2) of r1(o1) r2(o2) * share`, and `showdown_share` gives that at O(H^2) per hero hand, O(H^3) overall - the wall `terminal.hpp` had flagged as an unresolved optimization seam since M3.

**Why it was not obviously possible, and why it is.**
"Hero beats both" would factor into two independent prefix sums, `F1(h) * F2(h)`, if the two opponents could hold the same card.
They cannot, and that `o1 and o2 disjoint` constraint couples them.
It comes out by inclusion-exclusion over the shared card, which is the same trick this file already uses for the hero's own blockers:

```
S(A,B) = tot'(A) * tot'(B) - sum over cards c of card'(A,c) * card'(B,c) + diag(A and B)
```

The series terminates at two terms rather than running to 52, because two 2-card combos that share two cards ARE the same combo, so the card-by-card subtraction over-counts exactly the diagonal.
Every quantity is a running total over the strength-sorted order, so the ascending sweep carries them at O(1) per hand plus a 52-wide dot product.
Ties need four such terms (both worse, either tying, both tying) weighted 1, 1/2, 1/3; the mixed terms carry no diagonal because a hand cannot be both strictly worse and tied.

**Measured** (`tools/terminal3_bench.cpp`, board `Qs Jh 2h 8d 6c`):

| H | 3-way per call | ns/hand | 2-way ns/hand | ratio |
|---|---|---|---|---|
| 84 | 8.7 us | 103.6 | 4.84 | 21.4x |
| 172 | 14.0 us | 81.2 | 4.97 | 16.4x |
| 341 | 31.1 us | 91.3 | 4.50 | 20.3x |
| 540 | 50.2 us | 93.0 | 3.95 | 23.5x |
| 1081 | 121.4 us | 112.3 | 3.57 | 31.5x |

**Time per hero hand is flat**: H grows 13x and ns/hand grows 1.08x.
O(H^2) per hand would have grown it 13x, so the scaling question is settled rather than suggested.
Against the reference at H = 66 the sweep is **4048x faster**, and that gap widens as H^2.

The cost is a **~25x constant** over the heads-up sweep at equal H, which is an unoptimized first cut: the 52-wide loop does two pair lookups and several branches per card, hoists nothing, and is not SIMD. Treat 25x as an upper bound on the constant.

**Scope, and what is deliberately not built.**
Single pot, all three seats eligible, ties exact, full mutual card removal, gated against `showdown_share` on rainbow / paired / four-flush / board-plays boards and on sparse ranges (`tests/test_terminal3.cpp`).
**Side pots are a layering wrapper over this kernel, not a change to it** - the eligible set per layer is fixed by the commitments, which are public, so a layer with two eligible seats is the same `S(A,B)` with the ineligible seat's set taken as everything, and a layer with one is the compat weight. Not implemented; it does not change the complexity class.
Four or more seats is `S` over three sets and was not attempted.

**What this changes.**
Exact 3-way postflop terminals are reachable on the vectorized core, so M8b's remaining work is the N-seat tree builder rather than a research problem, and M8b does not have to be depth-limited from the start to be CORRECT.
It still has to be depth-limited to be FAST: a 3-way tree is at least 8x its heads-up equivalent and now carries a ~25x terminal constant on top.
And the exact terminal is needed under a depth-limited engine anyway - the shape that works is exact on the river, where there is no future to approximate and GTO Wizard explicitly runs no network.

### M8b groundwork - the N-seat tree builder. Landed 2026-09-07.

`build_postflop_tree` was 2-player in every line of its recursion; it now takes `num_seats` (2 to `kMaxSeats`) and a per-seat `stack[]`, with `effective_stack` kept as the shorthand that fills unset entries.

**The structural difference from heads-up is that a FOLD is not terminal until one seat remains.**
That breaks the old shape, where every action either ended the street or handed play to "the other seat".
The replacement is the machinery `build_preflop_tree` already had, ported over: `settle()` decides after every action whether the round continues, closes, or ends the hand, and `next_actor()` finds the next seat that still owes an action - alive, not all-in, and either yet to act since the last aggression or facing a raise made after it acted.

Round bookkeeping lives in a **side table keyed by NodeId**, not on `Node`, for the reason the preflop builder records: `commit` and `folded_mask` cannot tell "has not acted yet" apart from "acted, and is still facing the same bet", and `Node` is the artifact-facing struct.
It carries the acted mask, the raise count, the min-raise floor, this street's aggressor and the previous street's.

**Other things that stopped being heads-up:**
a call is `min(bet, stack[actor])`, so calling all-in for less builds a side pot the tree records as differing per-seat `commit`;
a street runs out as pure chance when fewer than two seats can still act, replacing the old "both seats all-in" test (identical at 2 seats with equal stacks, and correct when stacks differ);
the next actor at a street start is the first alive, non-all-in seat rather than seat 0 unconditionally.

**Donk sizing needed a real generalization rather than a port.**
The heads-up rule is `actor == 0 && prev_aggressor == Ip`.
Read as "the non-aggressor bets first" it fires wrongly for a seat betting AFTER the previous aggressor checked.
The correct statement is that a donk is a first-in bet INTO the previous street's aggressor, so the condition is that the aggressor is a different seat and **has not acted yet this street**.
That reduces to exactly the heads-up rule at 2 seats and behaves at 3+.

**The heads-up tree is bit-identical, and that is checked rather than asserted.**
`tools/tree_hash.cpp` fingerprints every field of every node of four 2-seat trees (river, turn, donk, flop - 149361 nodes at the top end).
Run across the change, the digests match exactly on every tree.
The one field that does differ is `folded_mask`, which fold terminals now carry and the heads-up-only builder left at 0 because `fold_winner` already said everything at two seats - so the tool reports two digests and only the `folded_mask`-excluding one is required to hold.
That is the right level of proof here: the existing tests check structure at a handful of nodes, and this is the Pio-gated artifact contract.

`tests/test_tree_multiway.cpp` covers the rest at 3 and 4 seats: folds that continue the hand, folds that close it, round completion (every alive seat matched or all-in), pot conservation at every node, action wrapping back round after a raise, runout streets, and side pots whose `showdown_share` layers sum to exactly the pot across all 27 strength orderings.

**Convergence on tight ranges, measured 2026-09-07 (`tools/bench_multiway.py`).**
Conservation says nothing about this - it is a property of each dealt hand, so a completely unconverged solve still conserves perfectly - which is why it needed its own measurement.

The M8c fear was that a dealt hand outside a seat's range weighs zero, so the effective sample size is the opponents' range fraction, and with N-1 opponents that is a PRODUCT.
The mechanism is real and the numbers are stark (river SPR 7, fraction of deals where EVERY opponent is in range):

| range | combos | 3 seats | 4 | 5 | 6 | 8 |
|---|---|---|---|---|---|---|
| 100% | 1326 | 100% | 100% | 100% | 100% | 100% |
| 15% | 176 | 1.87% | 0.21% | 0.02% | 0.00% | 0.00% |
| 6% | 76 | 0.40% | 0.02% | 0.00% | 0.00% | 0.00% |

**But the fear was wrong about where it bites.** Narrow ranges are not the problem at a fixed seat count - at three seats they are if anything slightly EASIER, because the universe is smaller and there is less to learn:

| range | vectorized (2000 iters) | sampled, 200k deals |
|---|---|---|
| 100% | 0.0028% of pot | ~3-14% (bumpy) |
| 15% | 0.0013% | 1.81% |
| 6% | 0.0016% | 1.57% |

The problem is SEAT COUNT, and the seed spread shows the cliff exactly where the deal rate does (tight range, 200k deals, worst per-seat root EV gap between seeds 1 and 999):

| seats | 3 | 4 | 6 | 8 |
|---|---|---|---|---|
| gap | **0.78% of pot** | **1.07%** | **13.41%** | **10.11%** |

**The usable conclusion.**
Three seats is production-ready and should always run VECTORIZED: exact, 0.0013% of pot in 2000 iterations (about 3 s), at any range width.
Four seats is marginal - seeds agree to about 1% of pot at 200k deals, and there is no exploitability number to tell you when to stop.
Six and up does not converge on tight ranges at all; 200k deals buys roughly eight usable ones.

**One property to design around: sampled multiway exploitability is not monotone in iterations.** Measured at three seats, 100% ranges: 19.2% at 25k deals, 7.5% at 50k, 3.1% at 100k, **14.5% at 200k**, 4.0% at 400k, 1.4% at 800k. The trend is real and downward, but a single reading is not evidence of anything. Two causes, both already recorded: a stochastic gradient, and `multiway_no_nash_guarantee` - with 3+ players CFR converges to coarse correlated equilibria, so nashconv need not decrease. Quote a curve, never a point.

The fix direction, not built: the training deal is uniform because dealing the HERO in proportion to its range biases the runout the vectorized hero sees. Dealing only the OPPONENTS proportionally, with the importance weight `sample_ev_deal` already uses, would restore the rate - but the runout also avoids the opponents' cards, so it needs the same correction and its variance under tiny acceptance is unmeasured. The recorded alternative (one deal per seat per iteration) fixes the hero bias but not the rate.

**What M8b still needs, so this is not mistaken for the milestone.**
The TREE is N-seat; the GAME is not.
`NlhePostflopGame` still reports `num_seats() == 2`, evaluates terminals through `showdown_2p`, computes pairwise `compat_weights`, and hardcodes `52 - known - 4` in `chance_weight` (two seats' hole cards).
Wiring it up means using `Showdown3` for the 3-seat terminal, generalizing the compat weight, and adding side-pot LAYERING over that kernel - none of which is a research problem any more, and all of which is more than a rename.
The config surface is also still heads-up: no `num_seats` for postflop, no per-seat stacks, and no per-seat sizing lists, which is why seat 0 reads `oop` and every other seat reads `ip` at 3+.

### M8b - multiway POSTFLOP. Engine layer landed 2026-09-07.

The tree and the terminal both landed earlier today (the two sections above); this is the game layer that joins them, so `engine solve` now solves multiway postflop end to end at 2 to 9 seats.

**Two seat regimes, and the split is the terminal evaluator rather than a preference.**

| | |
|---|---|
| **2-3 seats** | full vectorized support: exact terminals, exact best response, exact compat weights. Two seats is bit-identical to before and still Pio-gated. |
| **4+ seats** | SAMPLED core only. The parser refuses the vectorized family and names the fix. No nashconv and no per-hand EVs; root EVs come from the sampled EV pass. |

The boundary is `num_seats() <= 3`, which is the same one `br_exact` already used, and it is asked in one place - `Game::vectorized_terminals()`, a new virtual defaulting to true.
It says the vectorized contract is ABSENT rather than approximate, which is what lets the best response and the per-hand EV export skip instead of calling and throwing.

**Measured end to end**, tight15 ranges on `9c 5d Jc 7s 2h`:

| | |
|---|---|
| 3-way, vectorized, 400 iters | 0.14 s, nashconv 0.0048, **root EVs 28.7199 + 29.5899 + 31.6902 = 90.0000** |
| 4-way, sampled, 200k deals | 0.38 s solve, **EVs sum to 120.0000** |
| 8-way, sampled, 200k deals | 0.20 s solve, **EVs sum to 240.0000** |

Chip conservation is exact at every seat count, which is the headline: the preflop factorized estimator provably cannot reach it at 4+ (it carries a -0.55 residual), and here both cores hold it - the vectorized one because `Showdown3` is exact, the sampled one because conservation is a property of each dealt hand.

**The cross-core gate is the one that matters.**
Three seats is the only count both cores can solve, and they reach a showdown by routes that share none of their algebra: `Showdown3`'s O(52*H) inclusion-exclusion sweep against `showdown_share` on concrete dealt cards.
They agree to **0.54 chips per seat, 0.60% of pot**, which is the sampled core's own noise at 400k deals.
Side-pot conservation lands at -3.3e-07 chips.

**Things that had to generalize, beyond the obvious loops.**
`chance_weight` counts `52 - board - 2*num_seats` rather than a hardcoded four hole cards.
`compat_weights` at three seats is the mass of DISJOINT opponent PAIRS, not the product of two pairwise compat weights - that product would let the two opponents hold the same card, and it is the same S(ALL,ALL) identity the showdown uses so the two agree by construction.
`total_profile_weight` needs the disjoint-TRIPLE mass at three seats, computed by the same identity.
`sample_ev_deal` deals every seat in proportion to its range conditioned on the cards already gone, and the importance weight is the product of the masses the conditioning divided out; the masses come from per-card sums by inclusion-exclusion over the dealt cards, because a 2-card combo holds at most two of them.
Suit isomorphism is refused past two seats - it was built and gated against a heads-up tree and nothing checks the collapse is legal with a reach vector per seat.

**One performance fix paid for here, and it was worth 5x.**
`showdown_share` allocated a `std::vector` for its layer levels on every call, and the sampled EV pass calls it once per seat per terminal per deal - hundreds of millions of times on an 8-way tree. That cost **289 s of a 200k-deal 8-way EV pass against 3 s for everything else**; a fixed array and an insertion sort over at most nine levels took it to **54.7 s**, bit-identical EVs. The EV pass is still the dominant cost at eight seats and is the next thing to look at if that matters.

**Still to do for the product**, none of it research: the artifact carries strategy and reach but no EV fields past three seats, so a 4+ seat result needs `dump-json` rollups the way `/multiway` already does; the config surface has no per-seat sizing lists (seat 0 reads `oop`, everyone else reads `ip`); and the backend job mode, the watcher mode and the `/compare` tab are not built yet.

### M9 - hand-sharing teams (cooperation/collusion). Landed 2026-08-31, on the sampled core.

The original M9 plan ("joint-range representation, 1326x1225 - river-only on 16 GB") was written for the vectorized core and is SUPERSEDED: on the sampled core a teammate is PINNED to a dealt hand during a traversal, so hand-sharing became an indexing change - which storage row the hero reads - not a joint-range representation, and it runs preflop multiway on ~180 MB in under 30 s.

**What it is.** `agents.partition` with one 2-seat group makes that pair share hole cards and maximize SUMMED chips.
A team actor's infoset is (node, own hand, partner hand); storage rows are the suit orbits of ordered disjoint hand pairs - **93,769** of them, the exact quotient (Burnside with stabilizers; pinned in `test_team_preflop.cpp`), built by `NlhePreflopGame::joint_hand_classes` from the same `perm_hand_map` machinery as `e2_`.
A team hero's terminal value is its own chips plus the pinned partner's chips on the same deal (`deal_showdown_values_team`, gated exactly - worst gap 0 over 4,515 hands - against pinning the hero per hand and reading the partner's value).
Chip conservation is untouched: payoffs per deal still sum to the pot; only preferences over them changed.

**The two awareness modes ARE the answer to "does it matter if the others know".**

- `agents.awareness: "unaware"` - two phases in one run: phase 1 solves the no-team baseline, then opponents are FROZEN at its average strategy and only the team trains.
  A two-headed team with one payoff and shared information is a single optimizer, so this phase has a REAL convergence guarantee, unlike general 3+ agent CFR.
  The gated theorem: the team could always play its baseline strategies against the same frozen opponents, so the joint best response must beat the baseline.
- `agents.awareness: "aware"` - everyone trains together with the team as one payoff-coupled meta-player; opponents adapt.
  No ordering theorem connects this to the baseline (it is an equilibrium of a DIFFERENT game), and the usual 3+ agent CCE caveat applies.

**Measured, 4-way 10bb, CO+SB sharing against BB and BTN (chips; bb = 2):**

| | SB | BB | CO | BTN | team (SB+CO) |
|---|---|---|---|---|---|
| baseline (no team) | -0.255 | -0.615 | +0.364 | +0.506 | **0.109** |
| unaware | -0.220 | -0.995 | +0.553 | +0.663 | **0.333** |
| aware | -0.316 | -0.673 | +0.477 | +0.512 | **0.161** |

(Numbers are from the two-sided-update build; the first shipped build measured unaware 0.271 / aware 0.125 - the stronger conditioned training is worth ~40% more uplift.)

Three findings worth the table:
the unaware uplift is **+0.223 chips = +11.2 bb/100** for the pair, and it is extracted almost entirely from the BB (-0.62 to -1.00) while the unaware BTN **free-rides** the team's pressure (+0.51 to +0.66);
opponents who KNOW keep most of it away (uplift +0.052 chips = +2.6 bb/100);
and on the 3-way gate the aware team measured BELOW its own baseline (0.304 vs 0.322) - being known to collude can cost more than the sharing gains, which is a property of the changed game, not a bug, and exactly why the two modes had to ship together.

**The estimator trap, paid for and recorded.** During a team hero's traversal the partner's policy conditions on the hero's hand - and the hero is VECTORIZED, so a partner node's sigma is a per-hand vector, not a scalar.
The first implementation conditioned the partner on the hero's DEALT hand; each member then trained against a partner reacting to the wrong cards, and the measured result was a team losing to its own no-team baseline (-0.97 vs +0.32 on the 3-way gate).
If a future change makes a team lose to its baseline, look here first.
(The vector originally traveled as a per-hand opponent-weight channel folded before the descent; the two-sided update below replaced that with folding the sigma into the returned values AFTER each partner node's descent - same expectation by linearity, and it keeps the child values counterfactual for the partner.)

**The two-sided team update (landed one day later, after the first user run).** The initial traversal only updated the HERO's rows, so a conditioned cell (own X, partner Y) trained only on deals where BOTH classes were literally dealt - about freq(X) x freq(Y) = 0.001% of deals - and the conditioned charts shipped as visible noise (the first 4-way run showed CO jamming "nearly any-two" with AA behind; the converged answer is the OPPOSITE, CO folds everything and lets AA collect).
Since a partner node's descent already computes the mate's per-hand sigma and, per action, the team's per-hand counterfactual values, the mate's full conditioned row (own = dealt, partner = every hero hand) is updated there too: regret weight `hero_reach[h]` times the returned value (which carries the external reach via `opp_w`) is exactly the everyone-but-the-mate counterfactual weight.
Per-cell coverage goes from freq(X)*freq(Y) to ~freq(X)+freq(Y) - three orders of magnitude - and the stronger joint best response it finds raised the measured 4-way unaware uplift by ~40%.
Strategy sums at team nodes are additionally weighted by BOTH seats' reach (`mate_reach` threading), so the exported marginal is a real reach-weighted average and the rollup's per-partner-class mass is an honest reach signal - `team_rollup.partner_reach` ships it, and `/multiway` flags conditionings that never happen ("partner folded AA").

**What converges and what legitimately does not.** The unaware team EV is seed-stable (0.766 vs 0.765 on the 3-way gate at 640k iterations) because the joint best-response VALUE is unique - but the argmax is NOT: which seat carries the aggression can be interchangeable at identical team EV, and once the outsider folds, the last team seat calling its own partner's jam only moves chips WITHIN the team, a genuine indifference.
So conditioned charts at deeper team nodes keep a mixing band that two seeds resolve differently, on top of a small-edge threshold band that sharpens only as 1/sqrt(iterations).
`test_team_preflop.cpp` gates EV agreement tight and strategy agreement reach-weighted and loose, on purpose; do not tighten the strategy gate without first checking the disagreement is not one of these two EV-free kinds.

**Frozen seats export their baseline.** In unaware phase 2 the frozen seats never accumulate strategy sums, and `average_strategy` originally fell to its uniform fallback - artifacts showed the opponents playing 50/50 while the solve itself (training traversals and the EV pass read `frozen_rows_`) was correct all along.
`average_strategy` now returns the frozen rows, and a gate pins every frozen node's export bitwise-equal to the baseline solver's.

**EV honesty forced a general improvement.** Per-seat marginal strategies cannot reproduce a team's correlated play, so team EVs cannot ride `Game::terminal_values` - and now EVERY sampled solve's root EVs come from a **sampled EV pass** (200k fresh seeded deals under the average profile, all seats pinned, `deal_showdown_pinned`).
These conserve exactly at any seat count, retiring the displayed "-0.011 evaluator residual" on 4-way solves; metadata says `root_ev_estimator: "sampled_deals"`.
`final_nashconv` is null on team artifacts (best response against marginals is not a meaningful measure of a correlated team; a proper team best-response evaluator is future work).

**Export shape.** The artifact's per-hand strategy blobs and 169 rollups are MARGINALS over the partner (`team.strategy_export` flags it); the conditioned strategy - the actual shared-cards play - travels as `team_rollup` in metadata: per team decision node, reach-weighted action frequencies per (partner class, own class) cell, plus per-cell per-action conditioned TEAM EVs (`ev`, own + partner chips: `ev_sum_`/`ev_w_` accumulate reach-weighted counterfactual values against an opp_w denominator during training, under the same linear discount) and `partner_reach`.
`/multiway` renders it with a partner-hand selector; the marginal chart is the default, and conditioned tooltips show the team EVs.
Configs: `configs/pushfold_4way_10bb_team_{unaware,aware}.json`.
Phase control: `agents.baseline_iterations` is phase 1 (the frozen baseline; defaults to `budget.iterations` when unset), `budget.iterations` is phase 2 (the team) - independently, so a long team solve sets a modest baseline and pours the budget into phase 2, which is also the cheaper phase (2 hero traversals per deal instead of one per seat).
`/multiway` exposes both (Baseline iterations appears when a team is marked unaware).

**A solve has an id and two independently extendable phases.** `solve.id` names the lineage (default: derived from the spot) and its checkpoints; phase 1 keeps its own file, so a baseline can be lengthened on its own terms while `agents.baseline_iterations` and `budget.iterations` are both totals.
**The baseline belongs to the spot, not to the team.** Its file is named by `baseline_solve_key` (the solve key minus `agents`), which is the derived id of the spot's no-team solve - so all six pairings of a 4-way spot train against one baseline solved once, and "show me the baseline" is a no-team solve of the spot that resumes it, iterates nothing and exports (`/multiway`: Open baseline).
The interlock worth remembering: a team's regrets are a best response to ONE baseline, so moving the baseline invalidates phase 2 - the engine refuses before spending anything unless `solve.rebase` says to restart phase 2 against the longer baseline.
`solve.resume: "require"` refuses to start from zero, which is the guard against a mistyped id quietly beginning a ten-hour solve over again.

**Long solves resume.** `output.checkpoint_dir` (or `checkpoint_path`) makes a sampled solve continue where the last run stopped: the solver's whole state round-trips, `budget.iterations` becomes a TOTAL, and because the deal stream and the discount key on the absolute iteration index the continuation is bit-for-bit an uninterrupted run - exact from a batch boundary, which is where every time-budget stop lands.
Together with the time budget that is the answer to the watcher's one-hour ceiling: run the same job repeatedly with a larger target and the solve grows without limit, ~15 MB of checkpoint for a 4-way team spot.
Set `ENGINE_CHECKPOINT_DIR` on the watcher to turn it on there.
Artifacts stay unresumable by construction (they carry the quantized average strategy, which cannot be inverted into regrets), and the vectorized core is out of scope until its discount history, recalc schedule and anneal state serialize too.

**Long solves are never discarded.** `budget.max_seconds` caps the whole run; on expiry the loop stops at the next batch-aligned slice, the EV pass still runs, and the artifact is written with `metadata.stopped_reason: "time_budget"` and `requested_iterations`, so a truncated solve is a usable (just less converged) result instead of nothing.
This exists because the artifact is only written at the end: the compare watcher's `ENGINE_SOLVE_TIMEOUT_SECS` kill threw away a 70M-iteration team solve after an hour.
The watcher now passes `ceiling - ENGINE_SOLVE_WRITE_MARGIN_SECS` (default 300 s) as the engine's budget and keeps its kill only as a hang backstop, and `/multiway` shows a "stopped on time budget" chip.
Unaware phase 1 is capped at half the budget so a team artifact can never be a baseline solve wearing team metadata.

**Exact joint export (2026-09-03).** `metadata.team_joint` carries the per-orbit rows themselves - quantized `u16` frequencies and reach weights and `i16` team EVs in base64, plus one representative card pair per orbit - so `/multiway` can condition a team seat's chart on the partner's EXACT cards and show suit blocking, and the session simulator plays the exact joint strategy instead of the 169x169 marginal (which stays in `team_rollup` for older consumers). Rebuilding the rollup from the orbit rows is asserted in `test_team_preflop.cpp`; the layout is in `docs/artifact-format.md`.

Still open under M9: teams of three or more seats and multiple teams (the joint quotient generalizes but the orbit space grows), general payoff-weight matrices (only summed-EV teams exist), and a team-aware best-response evaluator so team solves get a convergence number again.

### M8e - hand abstraction on the sampled core. Landed 2026-09-11.

The per-core rule below became code: `algorithm.sampled.abstraction.{flop,turn,river}` solves a postflop tree on the sampled core with storage rows per BUCKET, through the `InfosetIndexer` seam (`src/solver/infoset_indexer.*`).
Strength quantiles on the river, seeded k-means over equity histograms (`method: "histogram"`, default `bins: 16`) or equity quantiles (`method: "equity"`) on earlier streets, per public board; suit-isomorphic runouts share one storage group (`board_isomorphism`).
Deals, showdowns and chip conservation stay on real cards; only the storage is quotiented, and `average_strategy` expands through the map so every consumer sees per-hand rows.
The vectorized core is untouched.

**Two things had to change under it before the flop spot could fit at all**, both bitwise neutral and both pinned by the new absolute digests (`tests/test_sampled_digest.cpp`): the per-lane delta copies became SPARSE (one block per storage group a lane touched in a batch, instead of a full copy of the store per lane), and the discount sweep runs on the pool and canonicalizes zero.
The sparse fold is neutral because an untouched cell contributed an exact `+0.0f`; the zero canonicalization exists because a negative denormal regret times a scale below one rounds to `-0.0f`, which the dense fold used to repair.

**The flop spot, sized** (`Ts 6h 9h`, 3-way, 100% ranges, pot 100, stacks 400, two sizes per street plus raises and all-in; 7,282,835 nodes, 2,775,762 decision nodes, 1176-hand universe):

| storage | cells | groups |
|---|---|---|
| per hand | 6.5 billion (55.0 GB regrets+strategy) | 2,775,762 |
| histogram 300 turn / 100 river, runouts shared | 389 million | 1,688,936 |
| histogram 300 / 100, no sharing | 637 million | 2,775,762 |
| histogram 200 / 200, runouts shared | 765 million (6.1 GB) | 1,688,936 |

Runout sharing is the predicted 1.64x (2352 ordered runouts, 1429 orbits under the c/d swap).
The per-hand ARTIFACT export of that tree is 130 GB of export pass and a 160 GB file, and bucketing cannot touch it; the bucketed export (`output.export: "bucketed"`, flag bit 3, `docs/artifact-format.md`) writes one strategy blob per group and the readers expand it, which is what makes the spot writable at all.

**The gate, on the Ts 6h 9h 9c 3-way turn** (same sizing, 62,947 nodes, 25,164 decision nodes, 1128 hands; three suits on the board, so no runout sharing is possible here).

The exact vectorized reference: 250 iterations to 0.135 chips per seat exploitable (0.13% of pot), root EVs OOP 30.63 / MID 32.74 / BTN 36.63 against MonkerSolver's 30.53 / 32.83 / 36.65.

The abstraction's OWN cost, by projecting that exact strategy onto the bucket map (reach-weighted, `tools/bucket_probe.cpp`) and rating the projection with the exact best response, chips per seat of a 100 pot:

| turn \ river | 50 | 100 | 200 | 400 |
|---|---|---|---|---|
| equity 100 | 1.85 | 1.79 | 1.79 | 1.79 |
| equity 400 | 0.79 | 0.63 | 0.59 | 0.58 |
| equity 800 | 0.66 | 0.49 | 0.44 | 0.43 |
| histogram 100 | 0.62 | 0.47 | 0.42 | 0.41 |
| histogram 200 and up | 0.60 | 0.43 | 0.39 | 0.38 |

The histogram method beats equity quantiles at every count (200 histogram turn buckets do what 800 equity buckets do), river buckets stop paying past 200, and 16-bin histograms cannot tell more than about 200 turn hands apart, which is why 200, 400 and 800 read the same.
The floor is 0.25% of pot above exact at histogram 200/200.
**Weighting the projection by range instead of reach reports 5% at near-per-hand counts** - deep in the tree most of a bucket's members never arrive and their placeholder rows outvote the hands that are there - and that number was the probe's own error, not the abstraction's.

The bucketed SAMPLED solves themselves, exact best response at every checkpoint, exploitable per seat as % of pot, 16 threads, `lanes 16, batch 2048`:

| solve | 250k | 500k | 750k | 1M | 1.25M | 1.5M | 1.75M | 2M | deals/s | peak RSS |
|---|---|---|---|---|---|---|---|---|---|---|
| per hand | 6.44 | 3.94 | 3.03 | 2.46 | 2.16 | 1.87 | 1.66 | 1.49 | 298 | 9.8 GB |
| histogram 200/100 | 7.59 | 4.32 | 3.22 | 2.67 | | | | | 361 | 2.1 GB |
| histogram 400/200 | 7.46 | 4.35 | 3.24 | 2.69 | | | | | 350 | 2.9 GB |
| histogram 100/200 | 7.15 | 4.34 | 3.29 | 2.67 | | | | | 351 | 2.8 GB |
| equity 400/200 | 7.06 | 4.40 | 3.29 | 2.66 | | | | | 349 | 2.9 GB |
| histogram 200/200, **batch 128** (M8f) | 3.44 | 2.24 | 1.81 | 1.55 | | | | | 325 | 1.7 GB |

The last row was run after M8f below: sixteen times the regret-matching steps of the `batch 2048` rows for 8% more wall time, 1.7x less exploitable at one million deals and below the per-hand `batch 2048` solve too. On 100% ranges the deal is already always in range, so what is left is the single-opponent sample per traversal, and that shrinks only with deals.

Root EVs at one million deals are within 0.1 chips of the exact solve on every row (per hand 30.73 / 32.66 / 36.61; histogram 200/100 30.71 / 32.67 / 36.62).

**Read it straight.** On a 100%-range 3-way turn the buckets do not converge faster per deal - they sit 0.2% of pot behind the per-hand solve at every checkpoint, and bucket count and feature method are invisible at this budget because both are far above the abstraction's 0.25% floor.
Sampling noise is the bottleneck here, exactly as the M8c entry said it would be on three seats, which should run vectorized anyway.
What the buckets buy on this spot is 4.6x less memory and 18% more deals per second.
The variance win they were expected to bring on tight ranges at four seats and up did not materialize, and the reason is worth more than the number - see the bench below.
The memory win is what makes the 3-way flop tree solvable at all.

**The flop spot, solved** (`configs/multiway3_flop_bucketed.json`: histogram 200/200, runouts shared, `lanes 16, batch 2048`, 16 threads, `budget.max_seconds 14400`).
It stopped on the time budget at 1,749,856 deals after 4 h 26 min, 110 deals per second with the exact 3-seat best response every 500k deals inside that clock, peak RSS 16.9 GB (commit 20.6 GB) against the estimator's 18.0 GB ceiling.

| deals | exploitable per seat, % of pot | root EVs (best response) |
|---|---|---|
| 500k | 21.8 | 30.44 / 32.69 / 36.87 |
| 1M | 14.8 | 30.36 / 32.64 / 37.00 |
| 1.5M | 11.6 | 30.27 / 32.60 / 37.13 |

Root EVs from the sampled pass at the stop: 30.26 / 32.38 / 37.35 (sum 100.00), against MonkerSolver's SB 29.99 / BB 32.55 / BTN 37.46 from its 2.45 billion iterations in 29 minutes on 29 threads.
**It did not converge**: 11.6% of pot exploitable at 1.5M deals, descending, with no sign of the knee.
The EVs sit within 0.3 chips of Monker's long before the strategy is anywhere near an equilibrium, which is the usual order and a reason not to grade a multiway solve on its EVs.
The cost is per deal: three vectorized hero traversals over 1176 hands through the flop, one turn subtree and one river subtree, against Monker's single-sample updates, so 1.75M of our deals are not 1.75M of its iterations and the two are not comparable by count.
The bucketed artifact is 1.50 GB (765M `u8` cells plus a 583 MB node table) against Monker's 3.49 GB file, exported in 16 s; `dump-json --fields rollup --runouts 1` reads it in one second and `engine_compare.py --ht-out --runouts 2` writes the 49 MB `/compare` payload from it in 12 s, both through the reader's expansion.

**Tight ranges at 4+ seats, `tools/bench_multiway.py --abstraction river=100,method=histogram --widths 15% --seats 4,6,8`** (river tree, 800k deals per solve, worst per-seat root EV gap between seeds 1 and 999):

| seats | in-range deal rate | per hand | histogram 100 river buckets |
|---|---|---|---|
| 4 | 0.21% | 1.56% of pot | 1.26% |
| 6 | 0.00% | 36.6% | 30.0% |
| 8 | 0.00% | 119% | 212% |

**Buckets do not fix tight-range multiway, and the first column says why.**
The rare event on a tight range is not the hero's hand, it is the OPPONENTS' dealt hands all landing in range; a deal where one does not weighs the hero's whole traversal by zero, and pooling zero updates across a bucket is still zero.
That is the deal RATE, and the fix for it is the one the M8b groundwork already recorded and did not build: deal the opponents in proportion to their ranges with the importance weight the EV pass already uses.
Bucketing addresses a different problem - storage - and this measurement is what keeps the two from being confused again.

**What landed, in one line each.**
Storage rows per bucket on the sampled core, memory 4.6x down on the turn spot and the 55 GB flop tree at 6.1 GB of store; the abstraction's own cost 0.25% of pot at histogram 200/200; no per-deal convergence gain on 100% ranges and no rescue of tight-range multiway; a bucketed artifact format the whole read path expands transparently; and two neutral structural changes underneath (sparse lanes, canonicalized zero) pinned by absolute digests.

### M8f - range-proportional dealing, and the batch lever. Landed 2026-09-12.

The deal-rate fix the bench above pointed at, built the same day: `algorithm.sampled.deal: "range"` (`DealGame::sample_hero_deal`, the parser's default for postflop nlhe).
Each hero's traversal gets its own deal with the OPPONENTS dealt in seat order in proportion to their ranges conditioned on the cards already out, the hero and the runout uniform from what is left, and the deal weighted by the product of the range masses the conditioning divided out - the importance weight the EV pass already used, so it is unbiased (the range-dealt 3-way solve lands 0.21 chips from the exact core; `tests/test_multiway_postflop.cpp`).
The hero stays uniform because a range-proportional hero hand would bias the runout its vectorized traversal sees, which is why it is one deal per hero per iteration rather than one per iteration.
Keyed on (seed, iter, hero), bitwise across threads; the in-test default stays uniform so the digests hold.

**Two things the bench then taught, and the second is the larger.**

The uniform deal was FAST on a tight range only because it did nothing: an out-of-range opponent hand aborts the hero's traversal at the first opponent node, so 98% of its deals cost almost nothing and a 6-way solve that took minutes under uniform dealing takes over an hour under range dealing at the same deal count, because every deal is now a full traversal.
Compare by exploitability at equal deals, never by wall clock at equal deals, and budget 4+ seat range-dealt solves by deals that actually traverse.

**`batch` is the number of regret-matching steps, and it was starving every sampled solve.**
Regrets are frozen for a whole batch, so 800k deals at `batch 4096` are 195 CFR steps whatever the deal quality.
Under uniform dealing on a tight range a small batch bought nothing (one in-range deal per batch); under range dealing it is the lever.
3 seats, 15% range, `Js 8c Td 3h 7h` river, lanes 16, exact best response, exploitable per seat as % of pot:

| deal | batch | 200k deals | 800k deals |
|---|---|---|---|
| uniform | 4096 | 1.808 | 0.932 |
| uniform | 256 | 0.436 | 0.276 |
| uniform | 64 | 0.475 | 0.187 |
| range | 4096 | 1.634 | 0.719 |
| range | 256 | 0.147 | 0.060 |
| range | 64 | 0.059 | 0.022 |

Batch alone is 5x (uniform, 4096 to 64); range dealing on top is another 8.5x; together 42x at equal deals, and range at batch 64 with 200k deals beats uniform at batch 4096 with 800k deals by 16x.
The exact core is still 0.0013% in 2000 iterations on this spot and three seats should still run vectorized; the point is what the sampled core does at four and up, where there is no exact core.
Every sampled result in M8c, M8e and the turn/flop gates above was taken at `batch 2048` or `4096` and is a lower bound on what the core does; the flop gate's 11.6% of pot after 1.75M deals was 855 regret-matching steps.

The cost of a small batch is the per-batch discount sweep over the whole master (two arrays) and the fold: nothing on a river tree, about 0.6 s per batch on the 6 GB flop store, so a flop-sized solve wants a batch of a few hundred and a deferred or scaled discount is the follow-up that would take it lower.

**Six and eight seats on tight ranges converge now.** Same river spot, 15% range, seed spread (worst per-seat root EV gap between seeds 1 and 999):

| seats | uniform, batch 4096, 800k deals | range, batch 256, 200k deals |
|---|---|---|
| 4 | 1.55% of pot | 0.47% |
| 6 | 36.6% | 0.28% |
| 8 | 119% | 0.28% |

The M8b groundwork's "six and up does not converge on tight ranges at all" was a statement about uniform dealing at batch 4096, and it is withdrawn.
There is still no exact best response past three seats, so 0.28% is seed agreement rather than exploitability - necessary, not sufficient - and the deals are now real work (every one traverses), so a 4+ seat solve is budgeted by traversals, not by the old free rejections.
Lanes must not exceed the batch, and a lane runs `batch / lanes` deals per batch, so a 64-deal batch keeps sixteen lanes at four deals each.

### M8g - the pinned hero: Monker-shaped MCCFR on the sampled core. Landed 2026-09-20.

The goal was the saved `/compare` tree `flop3way100%SPR4` (`Ts 6h 9h`, 3-way, 100% ranges, pot 100, stacks 400; the repo copy is `configs/multiway3_flop_bucketed.json`) to a stated accuracy in under a minute on the dev box.
Every number here is (2026-09-20, 16 threads, ENGINE_SIMD AVX2, 9800X3D 32 GB, box otherwise idle) with the commit beside it.

**The baseline, measured first (855657b).**
`dry-run`: 7,282,835 nodes (2,775,762 decision), 1176-hand universe, histogram 0/200/200 with runout sharing = 764,509,008 storage cells in 1,688,936 groups, estimated peak 17.99 GB, setup 1.14 s.
The vectorized hero at `batch 2048, lanes 16` ran 134 deals/s idle (the 110 of M8e was under load): 6,144 deals in 45.9 s of solver time, exploitable **53.3% of pot** at the 60 s mark.
The exact 3-seat best response on this tree costs **725 s per measurement**, the sampled EV pass 63 s, the bucketed export 14 s: a "60 s" run was 786 s of wall clock.

**Why the vectorized hero could not get there.**
Every deal ran three vectorized traversals over 1,176 hands, each visiting every betting line along one runout and paying a 1,176-wide `showdown_share` at every showdown terminal.
MonkerSolver's shape is the opposite: one dealt hand per seat, a bucket lookup per node, a scalar walk - single-sample MCCFR in the abstract game, 2.45e9 iterations in 29 minutes on 29 threads on this same tree.

**Three store changes first, each pinned (7af5552, dbb94fe, 0f204e8).**
The lane fold went parallel over contiguous group ranges (per cell the addition order stays lane order, so the five absolute digests of `test_sampled_digest.cpp` did not move); the store went row-major with `{regret, strategy sum}` interleaved per cell (a pure permutation: the digests read through canonical accessors and did not move); and the per-batch discount sweep was deleted in favour of folding each batch's deltas times its end iteration (`R = sum_b b1 * delta_b`, every consumer homogeneous of degree 0, pinned by `test_sampled_store.cpp`; the digests re-recorded with the reason).
The sweep was 0.6 s per batch on this store and had made the M8f batch lever unusable here; at `batch 256` the vectorized hero then ran 144 deals/s at 9.3 GB (879619f, with the slice pacer that replaced a fixed 250k-iteration deadline slice - half an hour on this tree).

**The pinned hero (ee48fc3).**
`algorithm.sampled.hero: "pinned"` deals the hero too and walks the tree as a scalar; `algorithm.sampled.update: "external"` samples the other seats' actions.
On the flop store at histogram 0/200/200, `batch 4096, lanes 16`:

| walk | deals/s | peak RSS |
|---|---|---|
| vectorized hero, chance (batch 256) | 144 | 9.3 GB |
| pinned hero, chance | 83,600 | 8.3 GB |
| pinned hero, external | 384,000 | 8.0 GB |

Deals are not comparable work across the rows: a pinned deal trains one row per visited node, a vectorized deal every row the hands reach.
The number that is comparable is the curve below.

**The estimator bug the toys caught.**
Accumulating the average strategy at the hero's own nodes reaches them in proportion to the opponents' strategy and never below an opponent action of probability zero; the average freezes there at whatever early iterations left, and Leduc sat at 0.09-0.15 of a 2-chip pot for 25M iterations.
Standard external-sampling MCCFR accumulates the average at the OTHER seats' nodes during the hero's walk, weighted by the value weight times their strategy; with that rule (both schemes) Leduc converges monotonically: pinned chance 0.052 / 0.037 / 0.015 and pinned external 0.064 / 0.048 / 0.020 at 0.4M / 0.8M / 3.2M against the vectorized hero's 0.027 / 0.019 / 0.010.
Exact heads-up; past two seats the remaining seats' reach rides along, which is Pluribus's approximation and the reason a 3-way pinned solve is gated on the exact best response below rather than assumed.

**Gates (`tests/test_sampled_pinned.cpp`).**
Kuhn under both schemes, Leduc converging through its chance node, bitwise identity at 1 vs 8 threads and at 1 vs 64 fold shards, slicing and checkpoint round trips bitwise, the memory estimator's log ceiling against what a lane actually held, and the 3-way tight15 river spot of the cross-core gate: pinned external 0.34 chips nashconv of a 90-chip pot at 2M deals (0.4%), root EVs within 0.19 chips of the exact core, chips conserved.

**The flop spot, pinned + external, exact best response at solver-time marks (ee48fc3, histogram 0/200/200 with runout sharing, `batch 4096, lanes 16`, `budget.measure_at_seconds [60, 300, 1800, 3600]`).**
Solver time excludes the measurements (725 s each); the run took 6,784 s of wall clock for 3,602 s of solving.

| solver time | deals | exploitable per seat, % of pot | best-response root EVs | baseline (vectorized hero, 855657b) |
|---|---|---|---|---|
| 60 s | 23.2M | **27.9** | 31.45 / 32.69 / 35.86 | 53.3 (6,144 deals) |
| 5 min | 137M | **9.0** | 30.47 / 32.58 / 36.95 | |
| 30 min | 809M | **2.5** | 30.04 / 32.43 / 37.53 | |
| 60 min | 1,629M | **1.6** | 29.97 / 32.43 / 37.61 | 11.6 after 4.4 h (M8e, 1.75M deals) |

452k deals/s sustained over the hour at 8.0 GB peak RSS (the estimator said 7.1 GB).
Root EVs from the sampled pass at the end: 30.24 / 32.20 / 37.56 (sum 100.00), against MonkerSolver's 29.99 / 32.55 / 37.46 - inside 0.35 chips per seat, the same band M8e's 4.4-hour solve reached from the other side.
The chip conservation of every sampled solve is unchanged: each deal's payoffs sum to the pot.

**Read it straight.** Sixty seconds of the pinned hero buys what the vectorized hero could not reach in four hours, and the curve keeps descending through the hour without a knee.
It is still 1.6% of pot after an hour on a store of 255M rows, against Monker's 29 minutes on 29 threads on ~60M rows; the monker preset below is the like-for-like.

**The turn gate (`Ts 6h 9h 9c`, `configs/multiway3_turn_bucketed.json`, 297ea85).**
The exact reference reproduces M8e: 250 vectorized iterations to 0.135% of pot, root EVs 30.63 / 32.74 / 36.63, in 2,013 s (0.124 iterations/s - the number `engine plan` is now calibrated to; the earlier "a few seconds" was wrong by two orders of magnitude and is withdrawn).

The abstraction's OWN cost, the reach-weighted projection of that solve rated by the exact best response (`tools/bucket_probe.cpp --artifact`, chips per seat of a 100 pot):

| method | turn | river | rows | exploitable % pot | delta vs exact |
|---|---|---|---|---|---|
| histogram | 200 | 200 | 11.6M | 0.39 | 0.25 |
| histogram | 200 | 30 | 1.8M | 0.78 | 0.65 |
| moments | 200x4 | 200 | 11.7M | 0.68 | 0.55 |
| moments | 200x4 | 30 | 1.9M | 0.92 | 0.79 |
| **moments 30x4 / 30 (the monker preset)** | 30x4 | 30 | 1.8M | **2.17** | 2.03 |
| histogram | 30 | 30 | 1.7M | 4.95 | 4.82 |

Monker's own bucket counts cost about 2% of pot by themselves on this tree; at equal strength counts the histogram k-means still beats the moments pair (0.39 against 0.68 at 200), as M8e found against equity quantiles.
The per-board canonicalization is exact and changes no row count here (the turn card 9c is a club and the root symmetry is c<->d, so the stabilizer is trivial past the flop).

The pinned hero on the same tree, external sampling, `batch 4096, lanes 16`, exact best response at the marks:

| abstraction | 60 s | 300 s | deals/s |
|---|---|---|---|
| histogram 200/200 (11.6M rows) | 0.85% (86M deals) | 0.48% (428M) | 1.36M |
| monker preset (1.8M rows) | 1.13% (99M) | 0.98% (495M) | 1.57M |

Against the bucketed VECTORIZED hero of M8e at `batch 128`: 3.44% at 250k deals, 1.55% at 1M, which took minutes per 250k.
The finer store wins on the turn at every mark, and the monker preset's curve flattens toward its own floor; where the preset earns its place is the flop store, four times smaller than histogram 200/200 with flop buckets it does not have, and that is the flop table below.

**The flop spot under the monker preset (297ea85; pinned + external, `batch 4096, lanes 16`, same marks).**
117,480,600 storage cells in the same 1,688,936 groups (6.5x fewer than histogram 0/200/200), estimated peak 2.36 GB, measured 2.6 GB.

| solver time | histogram 0/200/200 (255M rows) | monker preset (39M rows) |
|---|---|---|
| 60 s | 27.9% | **18.8%** |
| 5 min | 9.0% | **6.1%** |
| 30 min | **2.5%** | 2.3% |
| 60 min | **1.62%** | 1.80% |

The smaller abstract game pools its samples sooner and leads for the first half hour; the finer one has the lower floor (0.39% against 2.17% on the turn gate) and passes it by the hour, and neither has flattened yet.
Root EVs under the preset at the hour: best response 29.88 / 32.38 / 37.74, sampled pass 30.12 / 32.31 / 37.57, against Monker's 29.99 / 32.55 / 37.46.

**4+ seats (`tools/bench_multiway.py --hero pinned --update external --skip-exploitability --widths 15%,100% --seats 4,6,8 --batches 4096 --lanes 16 --iters 2000000`, river tree, seeds 1 and 999).**
Worst per-seat root EV gap between the two seeds, 2M deals per solve (seconds each on this river tree at the pinned rate):

| range | 4-way | 6-way | 8-way |
|---|---|---|---|
| 15% | 0.46% of pot | 0.30% | 0.26% |
| 100% | 0.25% | 0.36% | 0.50% |

The same band the vectorized hero reached under range dealing at batch 256 with 200k deals (0.47 / 0.28 / 0.28 on the 15% range, M8f), ten times the deals at a fraction of the wall clock; seed agreement, not exploitability, as ever past three seats.

**What sixty seconds buys, honestly.**
On this tree the pinned hero reaches 19-28% of pot exploitable in sixty seconds of solving (preset or histogram), 6-9% in five minutes, and about 2% in half an hour - against the vectorized hero's 53% at the minute and 11.6% after four hours.
That is "solved" in the sense the artifact now records (`metadata.solved`: the stopped reason and the last measured exploitability), not in Pio's 0.02%-of-pot sense, and the sixty-second figure is not a number to ship a strategy on.
Three levers would tighten it, in the order they should be tried: the fold radix by cell (the pinned rate is DRAM-bound on the master, and monotonic RMWs plus merged repeated rows are the standard cure); an abstraction between the two measured here (the preset's floor is 2% of pot on the turn gate and the histogram's 0.4%, so 100-200 histogram buckets with runout sharing on the flop street too); and depth-limiting per `docs/perf-plan.md`, which is the only lever that changes the exponent rather than the constant.
What no longer needs doing is the thing this milestone started from: the vectorized hero's terminal cost is gone from the multiway path, and a 3-way flop solve is minutes of a single box rather than hours.

**Measurement discipline that this milestone paid for.**
`budget.measure_at_seconds` exists because the exact 3-seat best response on the flop tree is 725 s and the old `checkpoint_every` default of 1000 iterations would have measured every two milliseconds; a curve is taken at a few solver-time marks and the trace's `solve_s` excludes the measurements.
The deadline slice is paced by the measured rate (`SlicePacer`) because a fixed 250k-iteration slice was half an hour on the vectorized hero and a quarter second on the pinned one.
`engine plan` predicts the rates from this tree's constants and is a factor-of-two estimate; the recorded rates here are the truth it is calibrated to.

**Three-way hold'em flops at the worker's settings, and the root rows that stopped moving (2026-12-10).**
The htsolver worker solves a recorded three-way flop on this core (`monker` buckets, runouts shared, row EVs, the bucketed export) to ten deals a storage cell or 2,700 s.
Measured on the server (2 x Xeon E5-2630 v4, twenty threads pinned to one socket) on BB / CO / BTN with chart ranges, `Ks 7d 2c`, pot 10bb, 97.5bb behind, one bet size a street; each rating is the exact three-seat best response.

| tree | decisions | cells | deals | deals a cell | exploitable, % of pot | deals/s | estimate / peak |
|---|---|---|---|---|---|---|---|
| no raise after a bet | 751,280 | 45.0M | 43.6M / 125.6M / 287.5M | 1.0 / 2.8 / 6.4 | 6.83 / 4.24 / 3.07 | 674k | 1.12 GB / 1.11 GB |
| one raise | 2,091,108 | 137.3M | 149.9M / 445.3M | 1.1 / 3.2 | 8.53 / 5.42 | 495k | 3.22 GB / 3.25 GB |
| one raise, per-visit fold | | | 1.34B | 9.8 | 4.55 | 501k | 3.24 GB peak |
| one raise, root street summed | | | 1.34B | 9.8 | 4.34 | 487k | 3.23 GB / 3.25 GB |

A rating costs 68 s on the first tree and 230 to 280 s on the second; the sampled EV pass is 60 s and the bucketed export 19 s, and the second tree's artifact is 1.50 GB.
The estimate is level with the peak on the larger tree, not above it: about 20 MB of the solve is uncounted there.

The first run of a real job at 1.43 billion deals printed the first seat's EV as 5.89bb where the sampled EV pass over the same artifact gave 3.18bb.
Short runs of the same spot agreed (3.26 against 3.16 at 60 million deals), which ruled out the stacks and the range weights, and the cause was the fold: the master's sums are floats under the linear weight, so a row's sum after N visits is about N^2 / 2 visits' worth and one more visit is 2/N of it.
A simulation of one row's weight sum in float against double gives the ratio 1.001 at 2 million visits, 0.984 at 10 million, 1.04 at 30 million, 0.84 at 60 million, 0.42 at 120 million and 0.21 at 240 million.
That job's first seat held 134 combos, so its handful of root rows had each taken over a hundred million; the row weight was 46% short and the EV 1.85 times too large, and the strategy sums of those rows, which are the same kind of sum, had all but stopped.
The fix keeps the root street's rows out of the per-visit log: each lane sums them in double for the batch and the master takes one addition a cell a batch (`fold_hot`; `engine/CLAUDE.md` has the invariant and `tests/test_row_ev.cpp` the test, which fails on the old fold).
A first version that hashed and summed every cell of the log was right and 28% slower, since one fold shard holds every deal's root-street entries.
On the re-run the job's first seat reads 3.43bb against the EV pass's 3.18bb; that remainder is the difference between the mean of the iterates' values and the value of the average strategy, about half the exploitability on every tree it was measured on (`engine/CLAUDE.md`, the measurement at the end).
The three pinned digests moved, and so did the bits of every sampled PLO flop, whose root rows are summed the same way now.

**Three-way hold'em flops: what more memory buys, and a row a hand on the flop (2026-12-10).**
The job above peaked at 3.4 GB on a machine with 256, so the question was whether a finer layout turns memory into accuracy inside the worker's 45 minutes.
Four layouts on the no-raise tree of the table above (751,280 decisions), each to 1.4 billion deals with the exact three-seat best response every 350 million.
They ran two at a time, a socket each, beside other work, so the ratings are at equal deals and the times are not a measurement.
A `0` is a row a hand, which `abstraction.flop: 0` asks for beside the preset.

| flop / turn / river | cells | estimate / peak | artifact | 350M | 700M | 1.05B | 1.4B |
|---|---|---|---|---|---|---|---|
| 30 / 30 / 30 (`monker`, the worker's) | 44.96M | 1.13 / 1.13 GB | 495 MB | 2.95 | 2.56 | 2.43 | 2.32 |
| 0 / 30 / 30 | 44.97M | 1.13 / 1.14 GB | 495 MB | 2.53 | 2.03 | 1.84 | 1.74 |
| 0 / 60 / 100 | 148.8M | 2.68 / 2.72 GB | 1.26 GB | 2.68 | 2.00 | 1.74 | 1.62 |
| 0 / 0 / 400 | 592.2M | 9.29 / 9.49 GB | 4.35 GB | 2.75 | 1.99 | 1.73 | 1.59 |

The bucketed flop is where the 30 / 30 / 30 layout stops: it falls 0.12 points over its last 350 million deals where the per-hand flop falls 0.10 from a level 0.6 lower.
A row a hand on the flop costs 8,880 cells of 45 million, because a hold'em range is at most 1,326 hands and the flop is a few dozen decisions.
Finer turn and river rows are behind at 350 million deals, level at 700 million and 0.11 to 0.15 points ahead at 1.4 billion, for 2.4 and 8 times the memory: more memory is a slow lever here, and it would want a longer budget before it paid.

The per-hand flop on the recorder's default tree (one raise after a bet, 137.3M cells), one socket and nothing else on it:

| flop / turn / river | deals | exploitable, % of pot | solver seconds | deals/s | estimate / peak |
|---|---|---|---|---|---|
| 30 / 30 / 30 (the rows above) | 1.34B | 4.34 to 4.55 | 2,674 to 2,751 | 487k to 501k | 3.23 / 3.25 GB |
| 0 / 30 / 30 | 447M / 893M / 1.34B | 4.28 / 3.34 / 2.99 | 1,080 / 2,160 / 3,242 | 413k | 3.25 / 3.34 GB |

At a third of the deals it is level with the bucketed flop's whole run, and at equal solver time (2,160 s against 2,700) it is a point of the pot better.
It deals 17% slower: the root street's rows are the ones each lane sums in double for the batch (`fold_hot`, above), and there are 490 of them at the root where there were 120.
So the worker's 2,700 s carry about 1.1 billion of this tree's 1.37 billion deals, about 3.2% by the table, and the job is published with the deals it ran.
The worker's `NLHE_MULTIWAY_SAMPLED` asks for `flop: 0` now; `engine spot` reads such an artifact unchanged, and at the root the acting seat's 490 hands have 55 distinct strategies and an EV each, where the bucketed flop gave 14 and 50.
The estimate is 90 MB under the peak on this layout (the peak includes the rating, which the worker does not run).
Not done: the per-hand root street's deal rate, finer turn and river rows at a budget long enough to pay for them, both sockets on one solve, and a row a hand on a PLO flop (`docs/plo-plan.md`, "A flop of three players").

**Four-way flops: what one costs, and the tree that fits the worker's budget (2026-12-25).**
Every layer above the engine takes four seats; the worker's ceiling stayed at three until one had been measured.
The spot is a single-raised pot four ways: SB / BB / CO / BTN, the chart ranges for a cutoff open called in three places (133.5, 632.5, 358 and 133.5 combos), `Ks 7d 2c`, pot 12bb, 97bb behind each, at the worker's settings (`NLHE_MULTIWAY_SAMPLED`: a row a hand on the flop, `monker` on the turn and the river, ten deals a storage cell, 1.5 billion at most, 2,700 s).
Sized by `dry-run` through the worker's own composer; half the pot on the flop, two thirds on the turn and the river, a pot raise.
"Leads" are the first seat's on the turn and the river, and the longest street is in decisions between two deals (the worker reads a street at once and refuses more than 400).

| streets bet | raise after a bet (flop / turn / river) | leads | behind | decisions | cells | longest street (flop / turn / river) | estimate |
|---|---|---|---|---|---|---|---|
| all three | 1 / 1 / 1 | yes | 97bb | 14,174,778 | 896.7M | 156 / 156 / 156 | 20.64 GB |
| all three | 1 / 1 / 1 | no | 97bb | 12,025,295 | 751.0M | 156 / 156 / 156 | 17.34 GB |
| all three | 1 / 1 / 1 | yes | 47bb | 8,206,186 | 520.4M | 156 / 156 / 156 | 12.20 GB |
| all three | 1 / 1 / 0 | yes | 97bb | 10,491,546 | 639.7M | 156 / 156 / 32 | 15.01 GB |
| all three | 1 / 0 / 0 | yes | 97bb | 7,928,356 | 481.0M | 156 / 32 / 32 | 11.25 GB |
| all three | 1 / 0 / 0 | no | 97bb | 6,493,587 | 386.9M | 156 / 32 / 32 | 9.12 GB |
| all three | 1 / 0 / 0 | no | 47bb | 4,582,391 | 267.3M | 156 / 32 / 32 | 6.35 GB |
| all three | none | yes | 97bb or 47bb | 5,015,574 | 296.9M | 32 / 32 / 32 | 6.75 GB |
| all three | none | no | 97bb or 47bb | 3,588,204 | 204.9M | 32 / 32 / 32 | 4.71 GB |
| all three | none | no | 30bb, 20bb or 12bb | 1,396,140 | 84.3M | 32 / 32 / 32 | 2.03 GB |
| all three | 1 / 1 / 1 | yes | 20bb | 1,794,830 | 112.9M | 156 / 156 / 156 | 2.92 GB |
| flop and turn | 1 / 1 | no | 97bb | 2,887,775 | 105.9M | 156 / 156 / 4 | 3.22 GB |
| flop and turn | 1 / 0 | yes | 97bb | 2,361,172 | 85.0M | 156 / 32 / 4 | 2.59 GB |
| flop and turn | 1 / 0 | no | 97bb | 2,104,755 | 74.9M | 156 / 32 / 4 | 2.30 GB |
| **flop and turn** | **none** | **yes** | **97bb** | **1,555,782** | **49.8M** | **32 / 32 / 4** | **1.34 GB** |
| flop and turn | none | no | 97bb | 1,306,764 | 41.9M | 32 / 32 / 4 | 1.14 GB |
| flop and river | none | no | 97bb | 831,856 | 50.2M | 32 / 4 / 32 | 1.20 GB |
| flop only | 1 | no | 97bb | 960,556 | 30.8M | 156 / 4 / 4 | 1.00 GB |

A street nobody bets is a street of checks (an empty Bet box on the forms), and it is the lever that matters: the river is most of a tree's cells, so leaving it unbet divides them by five to six.
A shallower stack does nothing until it is short enough to take a street away. With one size a street and no raise a seat has 30bb in after the flop and the turn bets, so 47bb behind a 12bb pot builds the tree 97bb does (its river bet is what is left), and at 30bb and under the turn bet is all-in and the river has none.
No tree that bets three streets at 47bb or more is under the worker's 4 million decisions except the smallest (no raise, no leads), and that one is 205 million cells.

What the deals cost was measured, because it does not follow from the cells: external sampling walks every action of the pinned hero, so a flop raise more than halves the deal rate.
Each run is the worker's own code with an in-memory store, twenty threads pinned to one socket (2 x Xeon E5-2630 v4), another session's solve on the other socket; the first two were stopped at 240 s to read a rate.

| tree | cells | deals asked | deals/s | 2,700 s carry | deals a cell |
|---|---|---|---|---|---|
| three streets, no raise, no leads | 204.9M | 1.5B (the cap; ten a cell is 2.05B) | 305k (296k once warm) | about 0.8B | 3.9 |
| flop and turn, a flop raise, leads | 85.0M | 850M | 184k (212k once warm) | about 0.5B | 5.8 to 6.6 |
| **flop and turn, no raise, leads** | **49.8M** | **498M** | **439k** | **all of them, in 1,140 s** | **10** |

So the largest shape of the sweep that runs its ten deals a cell inside the budget is the third, and it is the tree `/solver` and the recorder open on with four players (`frontend/src/lib/solver/multiwayHandSolve.ts`, `MULTIWAY_SMALL_TREE_SEATS`): the flop and the turn bet, the first seat's turn lead, nobody raises, the river checked down.
The first row is the alternative: it runs to the time budget and is published with about four deals a cell, for 4.75 GB and a 2.28 GB artifact. A user gets it by typing a river size.

The default, end to end (`frontend/e2e/fixtures/solver-multiway4-upload.json`, the upload the page emits):

| | |
|---|---|
| decisions / cells | 1,555,782 / 49,832,992 |
| deals (ten a cell) | 498,331,648, all of them run |
| solve | 1,320 s: 377k deals a second over the whole run, 439k over its last 398 million |
| whole job | 23.7 minutes (a 19 s dry run, 1 s setup, 47 s for the sampled EV pass, 10 s export, 8 s to read the flop) |
| memory | 1.34 GB at the peak, 1.34 GB estimated |
| artifact | 0.75 GB |
| the flop's 32 decisions | 7.6 s |
| a turn (32 decisions) / a river (4) | 7.7 to 8.8 s / 3.4 to 3.8 s |
| documents, the flop and four streets | 317, 0.48 MB gzipped |

The first 100 million deals shared the socket with an unpinned twenty-thread solve from an unrelated session (25 million deals took 119 s, 133 s and 93 s, then 55 to 59 s each to the end bar one of 68 s when it came back), which is why there are two rates; alone the solve is about 1,140 s and the job about twenty minutes.
The sampled EV pass's values sum to the pot (292.089 + 229.717 + 330.836 + 347.357 = 1,199.999), and `engine spot`'s EV for the first seat at the root is 2.92bb against the pass's 2.92bb.
The budget would carry about 1.17 billion deals on this tree, 23 a cell.

Not measured, and each is a reason to read the default as a starting point:

- **An exact exploitability at four seats.** The exact best response is three seats' (`vectorized_terminals()`), and "ten deals a cell" is the three-way figure carried over, where it rated 3.0% to 4.3% of the pot. What four seats have is a LOWER BOUND from a trained best response (`engine rate`, "A trained best response" below), on the first row's tree, run to the time budget, and on the default: at least 0.78% and at least 0.05% of the pot, from a rating that read two fifths of the true figure at like effort on the three-seat tree of each shape (2.03% and 0.36% exact).
- **What the river costs in the answer.** A tree with no river betting plays its flop and turn for a showdown with no bluff and no value bet behind it. Whether a rougher three-street solve (four deals a cell) is nearer the truth on the flop than a finished two-street one was not compared; it would take the rating above.
- **Five and more seats.** The pages give them the four-player shape, and at five seats it is 7,396,532 decisions and 234.9 million cells by `dry-run` (longest street 80 / 80 / 5, 6.01 GB): over the worker's ceiling, so it would be refused. A five-way tree that fits was not looked for.
- A shape between the two no-raise trees (a river bet for one group only, or a turn raise with the flop's left out), the deal rate of a short-stacked three-street tree, more deals a cell on the default, and a job of four queued from the deployed page.

Pot-Limit Omaha's four-way flop opens on the same shape, for a reason of its own (its flop raise costs a quarter of the deal rate, not half, and its tree with one is 85 million cells): `docs/plo-plan.md`, "A flop of four players".

### A trained best response: a rating where there is no exact one. Landed 2026-12-25.

A three-seat hold'em flop is rated offline by the exact three-seat best response.
Four or more hold'em seats and three or more PLO seats have no such figure (`Game::vectorized_terminals()` is false there), so every page prints "accuracy is not measured" and the worker's seat ceilings cannot be raised on a number.
`engine rate` (`SampledCfrSolver::respond_to` / `rate_response`, `run_rate` in `main.cpp`) gives those solves one.

**What the number is: a LOWER BOUND on nashconv, within the row layout the responder uses.**
Freeze every seat but one at the solve's average strategy and train the remaining seat alone, with the same pinned-hero MCCFR the solve ran on.
That seat faces a fixed environment, which is the one case regret minimization has a guarantee for at any seat count.
Its value against the frozen profile, less its value under the average profile, is what that seat can gain by deviating, and the sum over seats is nashconv - if the responder is the best response.
A trained responder is only some strategy the seat could switch to, so it earns at most what the best response earns: the sum is at most nashconv, whatever the training did.
It is short of it for two reasons, and neither can be read off the number: the responder is not trained to the end, and it can only play differently where its rows differ, so a responder that shares the solve's buckets cannot see what the buckets hide.
Say that wherever the figure appears. It can show that a solve is at least so exploitable; it cannot show that a solve is good.

**How it is built.**
- A second `SampledCfrSolver` on the same game object becomes the responder (`respond_to(source)`). In seat i's walk the other seats' actions are read from the SOURCE's strategy sums, through the source's own indexer, and nothing is written at their nodes; seat i does regret matching on its own rows. All N seats' responders live in one store and train on the same deals: N independent single-agent problems.
- A responder's average strategy accumulates at its OWN nodes, weighted by the walk's weight times its own reach. A solve cannot do that (the pinned hero's rule, M8g above); here the opponents never move, so the nodes a walk cannot reach are nodes the responder never plays.
- The rating pass (`rate_response`) walks one fresh deal for every profile at once: the path's weight under the source's profile, and under each profile where one seat alone plays its responder. The gains are paired differences on the same deals, so the deal-to-deal variance of the values cancels, and the standard error is the ratio estimator's. The deals are independent of both training streams (the solve's seed, the responder's and the rating's are three streams), which is what makes the measured figure unbiased for the bound. 256 fixed chunks, summed serially and added in order: bitwise the same at any thread count.
- **Warm start.** By default the responder starts as the solve itself - its regrets, its sums, its deal count - and trains on with every other seat frozen. The solve's regrets were accumulated against those seats' iterates, whose time average is what they are now frozen at, so they are most of a best response's evidence already. A cold responder has to deal the solve's own deal count again before it knows what the solve knew.
- **Pure readout.** A best response against fixed opponents is pure (a seat's value is linear in each row's distribution, bucketed or not), so each responder row is read as the action its average weights most. What regret matching leaves mixed between near-equal actions is sampling noise, and the pure readout does not carry it into the number. At no responder deals this is the solve's own average with each row purified, which is already a deviation worth something; the same responder read as its mixed average is printed beside it and is exactly zero there.
- It reads the solve's CHECKPOINT. An artifact's strategy is u8-quantized and holds no regrets, so `rate` takes the config the solve ran with and its `.htck`. The worker keeps no checkpoint today, so rating a published solve means solving it again with `output.checkpoint_path` set.

**The gate, where the exact figure exists** (`tests/test_response.cpp`, in the suite; and through the CLI with `--exact`).
The bound must never sit above the exact best response beyond its own standard error, seat by seat and in total, and must approach it as responder deals grow.

| game | solve | exact nashconv | trained bound at responder deals |
|---|---|---|---|
| Kuhn, both sampling schemes | 2,048 deals | 0.0981 | 0.0977 +- 0.0008 at 200k (cold) |
| Kuhn, an untrained (uniform) profile | 0 | 0.9167 | 0.9166 at 200k (cold) |
| Leduc, cold | 20,000 | 0.2854 | 0.206 / 0.273 / 0.284 at 20k / 200k / 2M |
| Leduc, warm | | | 0.141 / 0.227 / 0.273 / 0.284 at 0 / 20k / 200k / 2M |
| three-seat hold'em river (`9c 5d Jc 7s 2h`, pot 90), cold | 60,000 | 2.322 | 0.47 / 2.08 / 2.318 at 50k / 400k / 3.2M |
| the same, warm | | | 1.18 / 1.51 / 2.13 / 2.318 at 0 / 50k / 400k / 3.2M |

The same test file holds training and rating bitwise identical at one thread and eight (and one fold shard and sixty-four), warm and cold, under both sampling schemes, and holds a bucketed river to "a per-hand responder finds more than one that shares the solve's six buckets, and neither passes the exact figure" (0.37 within the buckets, 1.38 with a row a hand, 1.52 exact).

**Through the CLI, on two trees with an exact figure** (2026-12-25, `engine rate --exact`, warm, twenty threads on CPUs 0-19).
The river is three seats on 15% ranges, pot 90, solved to 200,000 deals. The turn is `configs/multiway3_turn_bucketed.json` on the pinned hero (`Ts 6h 9h 9c`, full ranges, pot 100, histogram 200 / 200 buckets, 11.6M cells), solved to 50 million deals.
Its solve and its responder shared the socket with the test suite, so its times are not timings; each rating pass took 3.3 to 4.2 s and the exact best response 11.3 s.

| tree | exact nashconv | responder deals | trained bound (pure readout) | share of exact | mixed readout |
|---|---|---|---|---|---|
| river, 200k-deal solve | 0.967 (0.36% of pot) | 0 | 0.458 | 47% | 0 |
| | | 100k | 0.551 | 57% | 0.146 |
| | | 400k (2x the solve) | 0.717 | 74% | 0.462 |
| | | 1.6M | 0.791 | 82% | 0.713 |
| | | 6.4M (32x) | 0.890 | 92% | 0.846 |
| turn, 50M-deal solve | 3.291 (1.10% of pot) | 0 | 1.499 | 46% | 0 |
| | | 12.5M | 1.556 | 47% | 0.153 |
| | | 50M (1x) | 1.748 | 53% | 0.560 |
| | | 200M (4x) | 2.563 | 78% | 1.690 |

Standard errors are 0.03 to 0.05 chips on the river and 0.09 to 0.15 on the turn.
Two things beside the table. A cold responder read as its mixed average is negative for the first few hundred thousand deals on the river (-0.93 at 100k) and ends where the warm one does (0.846 at 6.4M): the warm start and the pure readout are both worth having at short budgets and neither changes where the curve ends.
And a cold responder with a row a HAND on the turn (65M cells against the solve's 11.6M, `--responder`) is -14.9 at 12.5 million deals and -7.6 at 50 million: a wider layout sees more in the limit and is nowhere near it at any budget a rating can spend. Only the warm responder in the solve's own layout is practical today.

**Five flops on the server** (2026-12-25).
Each was composed by the worker's own code at its own settings (`compose_solve_config`, `Settings.from_env({})`) with `output.checkpoint_path` added, solved on twenty threads pinned to CPUs 0-19 (2 x Xeon E5-2630 v4; other sessions' solves were on the other socket for the first three, and the two default trees ran with nothing else on the machine), then rated warm, in the solve's own row layout, on 200,000 rating deals.

- **Hold'em, four seats, three streets**: the "three streets, no raise, no leads" row of the four-way table above (SB / BB / CO / BTN on `Ks 7d 2c`, pot 12bb, 97bb behind, 3,588,204 decisions, 204.9M cells). It is the ALTERNATIVE tree there, the one that runs into the time budget, not the tree four players open on.
- **Hold'em, three seats, three streets**: that tree with the cutoff taken out (pot 9bb, 562,728 decisions, 32.3M cells). It is here because three seats have an exact best response: the same solver, layout and settings, with the true figure beside the bound.
- **Hold'em, four seats, the default**: the tree four players open on (`frontend/e2e/fixtures/solver-multiway4-upload.json`, the bold row above: the flop and the turn bet, the first seat's leads, no raise, the river checked down; 1,555,782 decisions, 49.8M cells).
- **Hold'em, three seats, the default's shape**: the default with the cutoff taken out (pot 9bb, 292,640 decisions, 9.5M cells), for the same reason.
- **Pot-Limit Omaha, three seats**: the recorder's default three-way flop (`frontend/e2e/fixtures/handhistory-plo-multiway-upload.json`: SB / BB / BTN on `Kh 9h 4c`, pot 9bb, 1,237,185 decisions, 74.6M cells, `monker_plo`).

| solve | cells | deals run | a cell | solve time | deals/s | peak | sampled EVs |
|---|---|---|---|---|---|---|---|
| hold'em, three seats, three streets | 32.3M | 323.0M | 10 | 529 s | 611k | 0.85 GB | 273.0 + 245.4 + 381.6 = 900.0 |
| hold'em, four seats, three streets | 204.9M | 773.5M of the 1.5B asked (time budget) | 3.8 | 2,664 s | 290k | 4.87 GB | 277.9 + 220.8 + 332.4 + 368.9 = 1,200.0 |
| hold'em, three seats, the default's shape | 9.5M | 94.8M | 10 | 111 s | 854k | 0.34 GB | 294.9 + 248.0 + 357.0 = 900.0 |
| hold'em, four seats, the default | 49.8M | 498.3M | 10 | 1,082 s | 461k | 1.37 GB | 292.1 + 229.7 + 330.8 + 347.4 = 1,200.0 |
| PLO, three seats | 74.6M | 746.3M | 10 | 1,664 s | 448k | 2.41 GB | 277.2 + 295.0 + 327.8 = 900.0 |

The default's four EVs are, digit for digit, the ones the four-way section above printed for its own run of that upload (292.089, 229.717, 330.836, 347.357): the same solve, bit for bit, from another session's build.

The ratings. Every figure is a lower bound on what the solve is exploitable for, as a percent of the pot (nashconv over the seats, over the pot), with its standard error; "mixed" is the same responder read as its average instead of purified.

| solve | responder deals | of the solve's | exploitable, at least | mixed | training | share of exact |
|---|---|---|---|---|---|---|
| hold'em, three seats, three streets (exact: 2.03%) | 0 | 0 | 0.35% +- 0.05 | 0 | 0 | 17% |
| | 20.2M | 1/16 | 0.37% +- 0.05 | 0.02% | 27 s | 18% |
| | 80.7M | 1/4 | 0.47% +- 0.05 | 0.08% | 106 s | 23% |
| | 323.0M | 1 | 0.85% +- 0.07 | 0.34% | 404 s | 42% |
| | 645.9M | 2 | 1.04% +- 0.08 | 0.60% | 722 s | 51% |
| | 1,291.9M | 4 | 1.28% +- 0.09 | 0.91% | 1,435 s | 63% |
| hold'em, four seats, three streets | 0 | 0 | 0.39% +- 0.04 | 0 | 0 | |
| | 93.7M | 0.12 | 0.42% +- 0.04 | 0.03% | 207 s | |
| | 375.0M | 0.48 | 0.59% +- 0.05 | 0.15% | 799 s | |
| | 773.5M | 1 | 0.78% +- 0.06 | 0.32% | 1,386 s | |
| hold'em, three seats, the default's shape (exact: 0.36%) | 0 | 0 | 0.09% +- 0.02 | 0 | 0 | 24% |
| | 23.7M | 1/4 | 0.10% +- 0.03 | 0.02% | 19 s | 26% |
| | 94.8M | 1 | 0.14% +- 0.03 | 0.07% | 77 s | 40% |
| hold'em, four seats, the default | 0 | 0 | 0.03% +- 0.02 | 0 | 0 | |
| | 124.6M | 1/4 | 0.02% +- 0.02 | 0.01% | 171 s | |
| | 498.3M | 1 | 0.05% +- 0.02 | 0.03% | 683 s | |
| PLO, three seats | 0 | 0 | 0.44% +- 0.05 | 0 | 0 | |
| | 46.6M | 1/16 | 0.47% +- 0.05 | 0.02% | 67 s | |
| | 186.6M | 1/4 | 0.53% +- 0.05 | 0.07% | 268 s | |
| | 373.1M | 1/2 | 0.56% +- 0.06 | 0.13% | 528 s | |
| | 746.3M | 1 | 0.64% +- 0.07 | 0.22% | 1,038 s | |

What a rating costs, beside the training column: 15 s, 83 s and 39 s to read the checkpoint and build the two solvers (the three-street trees of three and four seats, then PLO), then 1.6 s, 11 s and 4.6 s for each rating pass; on the default's two trees 6 s and 24 s, then 0.8 s and 4.8 s.
A responder deals faster than the solve did (800k, 558k and 719k deals a second against 611k, 290k and 448k; 1.22M and 729k against 854k and 461k on the default's two trees).
Each curve is one run that trains from the solve, so the last row's training time is the whole run's; the untrained row comes back to the same digits in every run.
The exact three-seat best response took 78 s on the three-street tree and 13 s on the default's shape.
One timing is not clean: an unpinned solve from an unrelated session was running on all forty CPUs when the four-seat rating started, so its 207 s and 799 s overlapped a neighbour (469k deals a second; the 1,386 s row was taken later with nothing else running). The driver logged neighbours only at the start of each step, so the four-seat solve's 290k deals a second may have had one too (the four-way section above measured 296k to 305k on this tree). The bounds themselves do not depend on timing: they are bitwise the same at any thread count.
`engine rate` peaked at 1.40, 8.42 and 3.73 GB against its own estimates of 1.25, 6.95 and 3.65 GB (0.50 and 2.22 GB against 0.51 and 1.99 GB on the default's two trees): the estimate is the two solvers', and something uncounted while the checkpoint is read is as large as a fifth of it on the big store.

**What the figures say.**
- **On a flop the bound is loose, and the three-seat tree says how loose.** Untrained it reads a sixth of the exact figure. After as many responder deals as the solve ran it reads two fifths, and after four times as many, which costs 2.7 times the solve's own time, it reads 63% and is still rising. The river and the turn above read 46% to 47% untrained and 53% to 74% at one to two times the solve's deals, so the bound gets looser as the tree gets deeper. Read a flop figure as a floor, with the truth plausibly two to five times above it.
- **Where the exact best response exists it is both cheaper and tighter** (78 s against 404 s for 42% of the answer). Three hold'em seats should go on being rated by it; the trained rating is for the trees that have nothing else.
- **The default four-player tree is the best converged flop rated here, by a wide margin.** Its bound is 0.05% of the pot at the solve's own deal count, two standard errors from nothing, where the three-street four-seat tree reads 0.78%. The three-seat tree of its shape says how to read that: 0.36% of the pot by the exact figure, with the bound at 0.14% (40% of it, the share the three-street tree showed at the same effort). So a tree with no river betting and ten deals a cell converges five to six times closer than the three-street tree at three seats (0.36% against 2.03%), and at four seats the rating finds less in it than it finds at three. This is convergence within the tree. What a tree with no river betting costs the flop's answer is a different question, and nothing here measures it.
- **Four seats, on the three-street tree, do not look like a different regime from three.** The four-seat curve runs beside the three-seat one at like responder effort (0.39% against 0.35% untrained, 0.59% at half the solve's deals against 0.47% at a quarter, 0.78% against 0.85% at the solve's own), on a solve that got 3.8 deals a cell where the three-seat one got 10. If the three-seat tree's share at the solve's own deals carried over (42%), 0.78% would stand for about 1.9% of the pot. That is an extrapolation from one tree, not a measurement, and it is the most this rating can say.
- **The PLO figure is the loosest of the three and should be read that way.** A PLO flop is bucketed on the flop too, the responder shares those buckets, and a heads-up PLO flop's exact rating is 2.6% to 6% of the pot, much of it what the buckets hide (`docs/plo-plan.md`). The bound sees none of that. 0.64%, at the solve's own deal count and still rising, says the three-way PLO solve is not converged within its own layout; it says nothing about the layout.
- **It cannot be a number on a solve's page.** It needs the checkpoint (0.52, 3.28 and 1.19 GB here, which the worker does not keep), and a responder budget of at least the solve's own deals before it reads half the truth on the one tree where the truth is known. It is an offline instrument for reference trees.

**For the worker, the API and the seat ceilings** (nothing in them changed here).
A lower bound cannot clear a seat count: it can show a solve is bad, never that it is good.
What it adds to the ceiling decision: the default four-player tree, the one `HT_NLHE_MAX_SEATS = 4` would put in front of users, reads at least 0.05% of the pot, and its three-seat counterpart is 0.36% by the exact figure, against the 3.0% to 4.3% the three-way trees already offered were rated at. Nothing measured argues for holding the ceiling at three on accuracy grounds; the open questions are the ones the four-way section lists (what the unbet river costs the answer, and cost). The alternative three-street tree is at least 0.78% and tracks its three-seat counterpart, whose true figure is 2.0%; the extrapolated 1.9% would sit inside what the three-way trees ship at, and it is an extrapolation.
For PLO the bound gives `HT_PLO_MAX_SEATS` nothing: three seats are at least 0.64% within the buckets, and no four-seat PLO flop was rated.
The pages' "accuracy is not measured" stays true of every solve. If a reference rating is ever quoted, the field has to carry "at least", the responder's deals and the layout, and the API should refuse to print it as an accuracy.
Keeping checkpoints on the worker so that published solves could be rated is not worth its disk on these figures.

Not done: a four-seat PLO flop; a second board or seed for any of them; a responder that sees more than the solve's rows at a budget a flop can afford (a per-hand responder warm-started by broadcasting each bucket's row to its hands is the obvious next thing, and is what would make the PLO figure mean something); the rating's memory estimate; and a responder checkpoint, without which every longer curve trains again from the solve.

### Work-based forking, and the parallel export encode. Landed 2026-11-22.

**A flop solve was not bound by memory. It had stopped forking.**
Measured on the deployment server (2 x Xeon E5-2630 v4, 20 cores / 40 threads, two NUMA nodes), where the recorded-hand flop spot took the same wall clock at 4 threads as at 40.
The traversal forked under a fan-out budget of `threads * 4`, divided among the children at every fork and capped at 4 levels.
Integer division exhausts that a few actions into the flop betting, and the budget knows nothing about subtree size: on `hh_small` the line check, bet, raise, call reached its turn chance node with a budget of 1, so all 49 turn cards and everything under them ran as ONE serial task, as did every deeper line.
One iteration was about 3.6 s on one thread, 0.97 s on four, and 0.85 s on ten, twenty and forty alike - a critical path, not a shared resource.
"Thread scaling is nearly flat", "one solve is bound by memory, not cores" and "next step is a profiler" above were all this, and the earlier attempt that raised only `kMaxSplitLevels` moved nothing because the budget ran out first.

`src/solver/fork_plan.hpp` replaces the budget: a node forks when one traversal of its subtree costs at least `clamp(tree total / 32, 1e4, 1e6)` hand-visits (nodes x hands, scaled by `Game::visit_cost`).
Fork placement cannot change a result - siblings write disjoint storage and fold back serially in child order - and every number below is bit-identical to the old build's (same iterations, same nashconv to the last printed digit, node blobs byte for byte).

The same script that measured the box before (`watcher/deploy/bench.ps1`, 0.2% of pot):

| spot, threads | solve before | solve after | export before | export after | process wall before | after |
|---|---|---|---|---|---|---|
| hh_small, 4 | 250.6 s | 220.7 s | 32.6 s | 9.8 s | 287.7 s | 234.1 s |
| hh_small, 8 | 215.1 s | 115.0 s | 29.4 s | 6.5 s | 249.0 s | 125.4 s |
| hh_small, 10 | 213.0 s | 94.7 s | 30.4 s | 6.3 s | 247.4 s | 104.7 s |
| hh_small, 20 | 222.5 s | 55.5 s | 30.4 s | 6.1 s | 256.6 s | 65.8 s |
| hh_small, 40 | 222.8 s | 41.6 s | 32.8 s | 6.3 s | 260.0 s | **53.1 s** |
| hh_medium, 40 | 864.8 s | 167.0 s | 42.5 s | 7.4 s | 913.4 s | **180.2 s** |
| hh_small, two at once, 20 threads pinned per socket | 226.9 s | 75.8 s | 34.2 s | 6.5 s | 265.4 s each | **87.0 s each** |

275 and 375 iterations and 0.174% / 0.179% of pot in every row, before and after.
One iteration at 40 threads is about 20x one thread, on 20 physical cores.

**The three constants are measured, and each guards a different failure** (20 iterations of `hh_small`, 500 of the full-range turn tree, 2000 of a 15%-range turn tree, 20000 of a full-range river tree; seconds, 40 threads unless said):

| threshold (hand-visits) | flop, 4.65e8 total | turn, 3.65e6 | tight turn, 4.9e5 | river, 3.6e4 |
|---|---|---|---|---|
| old budget rule | 16.9 | 1.97 (11.8 at 8 threads) | 3.57 | 19.8 (11.1 on ONE thread) |
| 1e4 | - | - | 1.95 | 10.9 |
| 1e5 | - | 1.97 | 2.02 | serial, 11.9 |
| 2.5e5 | 3.25 | 1.90 | - | - |
| 3e5 | - | - | **11.2** | - |
| 1e6 | 3.19 | 1.94 | - | - |
| 4e6 | 3.50 | **serial, 29.2** | - | - |
| 1.6e7 | 3.49 | - | - | - |
| forced 0 (fork everywhere) | - | 20.5 | **90.1** | - |
| the rule | 3.21 | 1.96 (4.67 at 8) | 1.97 | 10.7 (4.50 at 8) |

The ceiling (1e6, about 3 ms of work) keeps tasks small against a big tree; a flop tree is flat across two orders of magnitude around it.
The share (total / 32) is what keeps a SMALL tree forking: a fixed 1e6 runs a tight-range turn tree entirely serially, and a threshold near a tree's own total is worse than either extreme because it forks the root alone.
The floor (1e4, about 30 us) stops a river tree being cut into tasks cheaper than the hand-off - the old rule did exactly that, and a river solve on 40 threads took nearly twice as long as on one.
Forking everywhere is 45x slower than the rule, so "more forks" is not the lesson; "fork by size" is.

Also measured there, so nobody re-derives it:

- **Deeper forking costs no stack.** Peak thread stack use is 22 KB on `hh_small` (7 fork levels), 68 KB with a fork forced at every node (8 levels), against a 1 MB limit.
- **NUMA costs about 7% on this box, not a multiple.** One iteration: 0.351 s on 10 physical cores of one socket, 0.189 s on 20 physical cores across both (ideal 0.175), 0.160 s with hyperthreads (1.2x from SMT). `regrets_` is first-touched by one thread and that is the whole penalty, so NUMA-aware allocation is worth at most that 7% for a solve spanning both sockets and nothing for the worker's pinned slots.
- **Two pinned solves still out-produce one wide one, by 21%:** 1.37 solves per minute against 1.13. A single 40-thread solve finishes in 53 s against 87 s. Which matters depends on whether the queue is usually deeper than one; that is a deployment setting (`HT_SOLVE_SLOTS`), not an engine property.
- **The pool's hand-off is what limits SMALL trees**, not the rule: a river tree gains 2.5x at 8 threads and nothing at 40, where every `parallel_for` wakes 39 sleeping workers. A brief spin before sleeping is the obvious experiment; it is not what a flop solve waits on.

**The export was serial where it looked parallel.**
With the fork rule its tree pass is 2.3 s on `hh_small`, and the other 36 s of a 38.7 s export (a 20-iteration artifact, 4.3 GB - less converged, so larger than the 3.0 GB the bench writes) was one thread encoding 312092 node blobs and writing them one `fwrite` at a time.
The encode now runs across the pool in windows of 4096 nodes and is written out in node order, so the file is byte-identical; the window is counted in `export_pass_bytes`.
Three measurements decided its shape (encode phase alone, 40 threads): a fresh buffer per node with records released as encoded 7.0 s; the window's buffers reused, records still released 5.0 s; buffers reused and records left for the end **0.6 s**.
The heap is what does not scale - forty threads handing ~11 small blocks per node back to it cost more than seven times the encoding.
A 4 MB stdio buffer on the artifact stream took the write itself from 6.0 s to 3.4 s for 4.3 GB.

What is left, in the order the numbers suggest:

1. **Flatten the export records. Done 2026-11-22, same day** (below). `NodeExportData` was ~11 heap blocks per decision node, 3.4 million on this tree, and freeing them when `write_artifact` returned was about 4 s that no timer in the artifact reports (process wall 53.1 s against a printed total of 48.9 s).
2. **The estimator was BELOW the measured peak on this tree. Fixed by item 1, and the guess about why was right**: 7.35 GB estimated against a 7.8-7.9 GB working-set peak on the old build, 7.67 GB against 7.9-8.0 GB with the fork rule (the "peak GB" column of the two bench reports). The export term was the one built from guessed heap overhead, and the heap was costing far more than the guess.

**The flat export store.**
The export pass now fills ONE float buffer with a prefix-sum offset table indexed by `Node::decision_index` (`ExportStore` in `src/io/artifact_writer.cpp`); a node's slice is reach per seat, conditional EV per seat, the actor's strategy, the per-action EVs, and the pass and the encoder address it through a small view.
The buffer is deliberately not zeroed: the pass writes every float of it, and a serial memset of 5.8 GB would be a new serial phase that also first-touches every page from one NUMA node.
Sibling subtrees write disjoint slices, so the parallel pass is exactly as race-free as it was.
The artifact is byte-identical outside its metadata: node table, hand dictionaries, every node blob and the index, on both solves below.

Same box, `hh_small`, 40 threads. The 20-iteration artifact is 4.26 GB and was solved four times per build, alternating; the bench solve (0.2% of pot, 275 iterations, 3.20 GB) once per build:

| | 20 iterations, before | after | bench solve, before | after |
|---|---|---|---|---|
| export, as printed | 7.0-7.3 s | 5.6-6.6 s | 6.25 s | 5.07 s |
| printed total | 11.1-11.4 s | 9.7-10.7 s | 48.7 s | 47.6 s |
| process wall | 14.8-15.5 s | 11.1-12.1 s | 52.5 s | **49.3 s** |
| process wall minus printed total | 3.6-4.3 s | 1.4-1.5 s | 3.8 s | 1.7 s |
| estimated peak | 7.67 GB | 7.50 GB | 7.67 GB | 7.50 GB |
| measured peak, commit | 7.80 GB | 6.91 GB | 7.99 GB | **7.09 GB** |
| measured peak, working set | 7.67 GB | 6.89 GB | 7.87 GB | 7.07 GB |

Three things in that table.
The frees were 2 to 3 s of the unprinted time, not all 4, and are gone; what remains after the printed total (1.4 to 1.7 s) is whatever else a 7 GB process does outside the three timers, start and teardown included, and was not broken down further (a `dry-run` of the same config is 0.25 s of process beyond its printed setup).
The export itself got faster by about a second, since the pass no longer takes ten blocks a node from a heap forty threads share - most of what is left is writing the file (3.4 s for 4.3 GB, above).
And **the peak fell by 0.9 GB while the estimate fell by 0.17 GB**: the old estimate charged 32 bytes a block and a vector header each, 0.17 GB in all, and 3.4 million blocks of 2 to 13 KB were really costing 0.9 GB over their payload.
That is the general lesson: a heap-overhead constant is a guess about an allocator, and the fix for a term built from one is to stop having the blocks.

**The estimate is now above the measured peak, by 0.41 GB on the bench solve (7.50 against 7.09 commit) and 0.59 GB on the 20-iteration one.**
It is honest about which terms carry that margin, because they do not all err the same way (20-iteration run, peak commit sampled between the export's phases):

| | estimated | measured |
|---|---|---|
| everything before the export (regrets, tree, showdown, recalc, workspace ceiling) | 1778 MB | 1142 MB |
| flat buffer + offset table | 5775 MB | 5783 MB at allocation |
| the tree pass's own transients | not counted | 8 MB |
| node table written (an 80-byte record per node, built in one buffer) | not counted | 61 MB |
| encode window, index, write buffer | 127 MB (the window ceiling) | 82 MB more |
| export term in total | 5902 MB | 5933 MB |

So the export term on its own is still **32 MB (0.5%) under** what `write_artifact` adds, and the total clears the peak only because the workspace ceiling over-reserves by several hundred MB.
The uncounted pieces are known and exact rather than guessed: the node-table record buffer (`tree.size() * kNodeRecordSize`, 67 MB here, alive between the pass and the encode), the blob index (24 bytes per decision node, 7 MB), the 4 MB write buffer, and the encode window's vectors, which grow geometrically and can therefore hold more than the largest blob they were charged at.
Counting the first two, or streaming the node table instead of building it, is the follow-up; it was left out here so that the export term stayed exactly "the allocation plus the window" while it was being measured.

**Would a better starting strategy help? Measured answer: not from a heuristic.**
The question was whether seeding each node with a studied guess ("the top X% of the range bets") gets a solve done sooner.
This solve's own trace says where the iterations go:

| iteration | 25 | 50 | 75 | 100 | 150 | 200 | 250 | 275 |
|---|---|---|---|---|---|---|---|---|
| exploitable, % of pot | 9.00 | 2.58 | 1.23 | 1.02 | 0.48 | 0.31 | 0.203 | 0.174 |

A warm start can at best skip the iterations CFR would have spent reaching the guess's own accuracy (Brown and Sandholm 2016, and that is the lossless case).
A guess as good as 9% of pot exploitable saves 25 iterations of 275; to save half the solve it has to be within about 0.6% of pot at every one of 312092 decision nodes, which is not a heuristic, it is a solution.
Two properties of DCFR make it worse than that bound: the state is cumulative regrets rather than a strategy, so a guess has to be turned into regrets of some magnitude (too small and one iteration erases it, too large and a wrong guess holds the solve back), and the average is weighted by t^3, so the first 25 iterations carry under 0.01% of it either way.
Where a warm start does pay is from a previous SOLVE of nearly the same tree - a range tweak, a node lock, a coarse bet-size tree refined - and that has a price here that is not speed: a river is re-solved on demand pinned to the original iteration count and must come back byte-identical, so any warm source would have to be part of the solve's identity.

**PLO, first pass: an exact heads-up river (landed 2026-12-04).**
`game: "plo"` solves a heads-up Pot-Limit Omaha river on the vectorized core, writes artifact format 2 and is read with `engine spot`; `docs/plo-plan.md` ("What landed") has the pieces, the gates and the decisions.
The four-card showdown is the hold'em sweep with inclusion-exclusion over cards, pairs and triples, O(H) and measured flat from 707 hands to 178,365 (`tools/plo_showdown_bench`): 8.4 ms a showdown at full range, 47 ns a hand against hold'em's 11.
A full-range river (`configs/plo_river_fullrange.json`, 178,365 hands a seat, 27 nodes) reaches 0.3% of the pot in 50 iterations and 3.5 s on 16 threads at 0.42 GB, and 0.018% in 300 iterations and 17 s; a 99-node tree reaches 0.20% in 15 s on 40 threads at 1.84 GB.
The estimator's workspace ceiling had put those two at 2.77 GB and 14.12 GB (refused by the default limit); it now also bounds the arenas by the tree's forked children, which gives 1.05 GB and 5.42 GB and changes nothing on a flop tree.
Not done in that pass, and done since: one river compared with MonkerSolver, which it matches once solved to 0.02% of the pot, and a river queued from `/solver`, published by the worker and read on `/plo` (`docs/plo-plan.md`).

**PLO, an exact heads-up turn (landed 2026-12-04, engine only).**
A four-card board solves on the vectorized core with no sampling and no bucketing: one hand universe fixed at the root, one showdown table per river card built over it with the blocked hands invalid, and the core's ordinary chance node dealing the 48 cards (`docs/plo-plan.md`, "An exact turn").
At full range (194,580 hands a seat, 5,739 nodes) it reaches 0.21% of the pot in 100 iterations and 441 s on 20 threads and 0.023% in 460 iterations and 25 minutes, at 12.8 GB while solving and 33.5 GB during the export, for an artifact of 7 to 12 GB.
Two fixes made that possible, and both are about per-hand buffers a hundred times hold'em's width: the PLO terminals take their scratch from one buffer per thread, and the fork plan's ceiling grows with the hand count past a hold'em universe - at the fixed 1e6 a PLO turn forked at every node and ran 3.7 times slower (13.8 s an iteration against 3.7) in three times the memory.
`engine capabilities` lists the turn; the worker and the API still rule it out, so nothing a browser reaches has changed.
Not done: the turn's way through the worker, the API and the pages; a MonkerSolver comparison on a turn and an accuracy target for one; suit isomorphism; a flop, which stays the sampled core's with bucketing (`docs/plo-bucketing.md`).

**PLO, a flop on the sampled core, a faster exact turn and a batch read (2026-12-05, engine and benchmarks).**
A heads-up PLO flop solves from a config on the sampled core - pinned hero, external sampling, the `monker_plo` buckets (equal-width E[HS] levels with equal-count E[HS^2] tiers inside them, the tiers an approximation of Monker's unknown cut points) - and is graded by the exact best response over all 1,176 river boards (`docs/plo-plan.md`, "A flop on the sampled core").
On a 100bb single-raised-pot proxy spot (`configs/plo_flop_srp.json`, BTN 46% against BB 42% of hands, two sizes a street and one raise) it is 29.9% of the pot exploitable after 27M deals, 13.5% after 97M and 8.5% after 280M, which is 10.4 minutes of a quiet socket at 450k deals a second, at 2.3 GB to solve and 7.9 GB with the best response's tables.
That is ten minutes to 8.5%, not to anything publishable: by the curve's own slope 5% is about 35 minutes and 2% about five hours, forty threads deal only 1.34 times what twenty do, and the levers that would move the curve rather than the rate (suit-symmetric runouts, the batch, a coarser early abstraction, depth-limiting) are named there and not yet tried.
The exact turn computes the same bits 1.21x sooner on a worker slot: a fold and a showdown below the hero's own river decision share one sweep, a fold is one pass, and a terminal clears only what its board blocks (`docs/plo-plan.md`, "A faster exact turn").
The default turn's 200 iterations went from 723.7 s to 598.5 s on twenty threads pinned to one socket, and the 5,739-node turn's 100 from 600.0 s to 492.1 s, every artifact byte for byte the deployed engine's.
The sweep was profiled and kernel-benched first, and it is bound per core by its arithmetic and its L2 reads of 17,343 running totals: pairing at the opponent's decision (two reaches on one sweep) was slower, halving the tables bought no time, a larger DCFR gamma saved no checkpoint, and twenty threads one to a core across both sockets (391.7 s) beat both twenty on one socket and forty (424.9 s).
Five minutes on a turn is therefore not an engine number alone: one thread a core for a turn that runs alone and a 0.2% target would put the default turn at 310 s.
`engine spot --batch` reads a list of requests from one open artifact, byte for byte the single form's documents; the worker reads a turn back a breadth-first level at a time through it, and with a dense subset table for the range report the default turn's 6,360 documents read back in 60 s instead of 133 s.
Not done: a PLO flop past the engine, Monker's tier cut points and a check against its feature tables, suit symmetry on PLO runouts, a MonkerSolver comparison on a flop or a turn, the worker's thread layout for a lone turn, and the upload concurrency the worker's publish now spends most of its time in.

**PLO, the abstraction's floor, measured on exact turns (2026-12-05, engine tooling and measurements).**
A flop cannot be solved exactly, so the cost of `monker_plo`'s buckets with unlimited compute was measured on four exact turns - three turns of the flop proxy spot with the flop checked through (2s, 7h, Kd) and the full-range default turn - by solving the abstract game itself to convergence and rating it with the exact best response (`docs/plo-plan.md`, "The abstraction's floor").
The instrument is `CfrSolver::tie_rows`: one strategy a bucket on the vectorized core, every chance outcome enumerated, DCFR's discount picked by the sign of the bucket's summed regret; `tools/bucket_probe.cpp --tied` drives it, no config can, and with no ties set the solver is unchanged.
`monker_plo`'s turn and river layout levels off at 3.51%, 3.63%, 2.30% and 1.37% of the pot where the exact solves are at 0.1%, so a `monker_plo` flop of the proxy spot has a floor of roughly 3% (an estimate: its flop buckets add to it and are unmeasured), and the flop curve's extrapolated 2% is out of reach at any compute.
Four times the levels on both streets takes it down by a third to a half (3.51% to 2.16% on the 2s turn, 1.37% to 0.74% on the default turn); the river's buckets cost about as much as the turn's (2.43% against 1.79% alone on the 2s turn, 0.81% against 0.66% on the default turn); Monker's equal-width levels and the engine's quantiles cost the same at equal counts; and Monker's hand classes are near-lossless (exact on a rainbow turn, 0.37% on the 2s turn) at ninety times the rows.
**The reach-weighted projection, M8e's ranking tool, is not the floor and ranks the streets backwards here**: it put turn buckets alone at 6.94% on the 2s turn where the tied solve reaches 1.79%, overstated the whole layout 1.4 to 1.5 times, and understated the near-lossless classes.
Ruled out on the way: tying the regrets with each cell's own DCFR sign and falling back to alpha = beta, which made the tied solves converge several times more slowly (Monker's layout 4.98% after 250 iterations and still falling, the near-lossless classes 3.48% after 100 where exact was at 0.46%) - it measured the schedule, not the floor.
Not done: a floor on a flop tree, Monker's own tiers, more than four spots, and a finer PLO layout cheap enough for a sampled flop's store.

**PLO, re-solving below a bucketed street, measured on the same exact turns (2026-12-06, engine tooling and measurements).**
The question: a bucketed flop whose turns and rivers are re-solved exactly against the ranges it sends them - how much of the floor does that give back? Measured one street down, on the floor test's four turns (`docs/plo-plan.md`, "Re-solving below a bucketed street").
The instrument is `CfrSolver::freeze_rows`, which holds chosen decision nodes at a given strategy and learns nothing there; `tools/bucket_probe.cpp --resolve` freezes the tied solve's turn and solves every river below it exactly, ranges taken as given (the unsafe re-solve), and the exact best response rates the whole. No config reaches it, and with nothing frozen the solver is unchanged.
`monker_plo`'s turn frozen with its rivers re-solved keeps 2.75%, 2.39%, 1.66% and 0.78% of the pot, against 3.52%, 3.63%, 2.30% and 1.37% fully bucketed and 0.1% exact: 22% to 43% of the floor back.
Two controls name the rest. The exact turn frozen the same way ends at 0.039%, 0.058% and 0.032% on the 2s, 7h and default turns, below the exact solves' own 0.1%, and at 0.129% on the paired Kd turn (exact 0.094%, still falling), so re-solving with the ranges taken as given costs next to nothing here when the street above is right. A turn bucketed knowing its rivers will be near-exact (river per class), frozen and re-solved, keeps about its tied value (1.82% to 1.91% on the 2s turn, 0.66% to 0.64% on the default turn). So what stays is the bucketed street itself - its buckets, and proportions chosen against the bucketed rivers' values (0.84 points on the 2s turn, 0.14 on the default turn).
For a flop that means re-solving its turns would keep the flop buckets' cost and the cost of a flop chosen against bucketed turns: nearer 2% to 3% than the 1% to 2% guessed beforehand on the proxy spot, an estimate.
Not done: a safe re-solve (a gadget), a flop, more spots.

**PLO, a flop solved to its floor, timed (2026-12-06, an engine speed-up and measurements).**
The question: how long does a PLO flop take to reach its exploitability floor, and does memory buy time? Measured rather than extrapolated, on the proxy spot and one more flop (`docs/plo-plan.md`, "A flop solved to its floor, timed").
Each solve ran to six billion deals (three on the second flop) in segments that resume one checkpoint, so it is one uninterrupted solve, and each segment's checkpoint was rated afterwards by the exact best response; the proxy spot's first mark reproduced the earlier run's rating to the digit.
`monker_plo` on the proxy spot: 8.5% of the pot at 10 minutes of one socket, 6.4% at 37, 6.0% at 75 and 5.9% at 112, and no lower at 4.5B and 6B deals (5.84%, 6.06%) - a floor of about 6%, not the 3% the turns had suggested, reached in about 75 minutes.
Four times the rows (120 levels x 4 tiers on the flop and turn, 120 on the river; 6.0 GB to solve against 2.4) is behind for the first half hour (11.1% at ten minutes), level at about 38 minutes, and ahead after: 5.2% at 78 minutes, 4.8% at two hours, 4.3% at four, still falling. It is the one lever measured that lowers the floor.
A second flop, `Qs 7d 2c`, solved the same way to three billion deals, is lower on both layouts - `monker_plo` 13.9%, 6.9%, 5.5% and 5.1% at 97M, 500M, 1.5B and 3B deals (4, 19, 59 and 119 minutes), the fine layout 22.7%, 7.9%, 5.0% and 4.2% (4, 20, 62 and 125 minutes) - so the floor is the board's as well as the layout's, and four times the rows passes `monker_plo` within the hour and is again about a point lower at two hours.
The engine change: a sampled walk finds a chance node's child by index - the betting tree lays the children out one per undealt card in ascending order - instead of scanning up to 49 of them, 7% to 9% more deals a second with every number bit for bit the same.
The whole machine deals 1.35 times what one socket does on both layouts (671k against 498k deals a second on `monker_plo`, 657k against 485k on the fine layout, the committed build), as before the change, so a flop on both sockets reaches a deal count in three quarters of the time and takes both worker slots.
Ruled out by measurement: smaller batches (4096, 1024 and 256 rate 29.89%, 29.69% and 29.63% at 26.9M deals), and a per-street memo of the hero's storage row (no faster).
Not done: a layout finer than four times `monker_plo`, a seed spread, suit-symmetric runouts and depth-limiting on a PLO flop.

**PLO flop, time to the floor: a compact walk, and pruning ruled out (2026-12-07, an engine speed-up and measurements).**
The question: with the floor left where the layout puts it, how much sooner can a flop reach it? Two ways were measured on the proxy spot (`docs/plo-plan.md`, "Time to the floor").
Reading less per node landed: the pinned walk reads its own 24-byte `WalkNode` per node instead of the shared tree's 136-byte `Node` and two per-decision arrays, 12% more deals a second (491.6k and 485.5k against 543.1k and 549.0k on one socket, alternated twice) with every number bit for bit the same; the unpruned curve on that build reaches 280M, 500M and 1B deals in 9.4, 16.9 and 33.8 minutes of one socket, where the floor run took 10.2, 18.4 and 37.0.
Walking fewer nodes was ruled out: negative-regret pruning on the pinned walk (Pluribus's, with the updates below a pruned action lifted on the full iterations so every expectation is the unpruned walk's, and bitwise across thread counts) dealt 1.4 to 3.3 times as fast and was behind at equal solver time at every setting rated.
Its best, a cut at 3 or 10 times the row's positive regret at probability 0.8, rated 12.7% and 11.5% of the pot at 280M deals (5.1 and 6.0 minutes; the unpruned solve is at 11.1% and 10.3% by then) and 7.9% and 7.6% at 1B (16.9 and 19.5 minutes; unpruned 7.3% and 7.1%): a pruned deal is worth 0.37 to 0.50 of an unpruned one, so it reaches each accuracy about a quarter later. A cut in pots, the first one built, was far worse (25.4% at 280M deals, 13.8% at 1B).
Leduc did not predict it (every cut there cost little per iteration), and the reading is that the other seat's play below a pruned action trains on a fraction of the deals while the best response goes exactly there. The code was taken out; the commits that built it are named in the plan.
Also ruled out: prefetching the rows the walk reads next (1% and 3% on the A/B, inside its spread).
Not done: another pruning schedule (late, by street, or falling), overlapping several walks' store reads on one thread, and a solve on both sockets rated to the floor - forty threads deal 1.35 times what twenty do and remain the largest lever on the time.

**PLO flop, the way to a browser (2026-12-07, worker, API and frontend; the engine unchanged).**
`/solver` queues a PLO flop and `/plo` walks it (`docs/plo-plan.md`, "A flop's way to a browser"; the monorepo `CLAUDE.md`, "A Pot-Limit Omaha flop").
Half an hour for two sizes a street with leads and a pot raise at an SPR of about 13 was judged acceptable, so the worker solves a flop on the configuration "Time to the floor" timed - pinned hero, external sampling, `monker_plo`, the bucketed export - to one billion deals or 45 minutes, whichever comes first, and labels it with the deals it ran, never with an accuracy: the exact best response that would measure one costs more than the solve.
A flop tree has hundreds of thousands of decisions or more (the default flop 393,676, the proxy spot 1,072,228, against the default turn's 1,590), so only the flop is published at solve time, with the artifact beside it; a later street is a 202 from `api/plo` and a message on the node-request queue, and the worker reads it from the artifact through `engine spot --batch` the first time somebody deals its card - 5.4 to 5.8 s for a street of ten decisions from the proxy spot's 641 MB artifact with eight readers. Since 2026-12-25 a street is read in one process (`engine spot --street`, and an artifact reader that opens without reading the file through): 0.67 s for a street of ten, and 0.41 s for a three-way hold'em street of 33 that took 11.8 s (`docs/plo-plan.md`, "Reading a street in one process").
The page's default flop (every hand, a 20bb pot with 80bb behind, 393,676 decisions) ran through the worker's own code: one billion deals in 22.6 minutes on one socket, 23.5 minutes for the whole job, 2.91 GB at the peak, a 0.67 GB artifact, and 5.7 to 5.9 s for each street read.
The engine estimated 0.97 GB for that solve, a third of the measured peak; the next entry accounts for the gap.
Not done: a running accuracy for a flop, a flop's turns published ahead of the first deal, and a MonkerSolver comparison on a flop.

**The sampled flop's memory estimate (2026-12-07, engine).**
The estimate for the page's default flop was 0.97 GB against a peak of 2.90 GB of commit, and for the proxy spot 1.30 GB against 2.43 GB (`docs/plo-plan.md`, "The sampled flop's memory estimate").
Measured phase by phase, it left out four things: the abstraction's hand -> row maps (743 MB on the default flop, three bytes per board and hand over 1,226 boards), the sampled core's other per-node arrays (71 and 194 MB), the fit pass's scratch (93 MB), and an export that built the bucket map whole in memory and set the peak (1,058 MB above the solve's plateau on the default flop, 479 MB on the proxy spot).
The first three are now counted from the allocations' own arithmetic: a new `index` term, and the fit pass inside the workspace term.
Three were removed rather than counted: `fit()` allocates the maps, not the `plan()` the estimator also runs; every export section except the blobs goes through a 1 MB buffer, and the files hash identical; a pinned lane no longer allocates the block index it never reads (30 and 82 MB).
Both spots now estimate 1.89 GB, against peaks of 1.86 and 1.90 GB that came down by 36% and 22%.
Ruled out as the rest of the gap: the freed nodes of `plan()`'s hash map (a flat table moved neither peak by a megabyte).
Not done: about 30 to 40 MB of the solve's plateau, under 2%, that no term counts yet and that sits inside the fit term's margin.

- **M10 - Bayesian unknown-collusion**: chance root over team type with probability p - now precisely the p-interpolation between M9's two awareness modes (p=0 is unaware, p=1 is aware); opponents' infosets span branches; honest branch keeps seats independent (the coordination-failure trap). Own pass with LP-verifiable toy games.

Out of scope, permanently (do not build speculatively): TMECor / coordination-without-card-visibility, cloud SDKs inside the engine.
Hand abstraction/bucketing became a PER-CORE rule with M8c and LANDED on the sampled core as M8e: still permanently out of the vectorized core as a way to solve (its one reader there, `CfrSolver::tie_rows`, measures a layout's floor for `tools/bucket_probe.cpp`), in scope for the sampled core as the route to multiway postflop and PLO (the `InfosetIndexer` seam is where it lives).

**"GPU" moved off that list and needs splitting, because the depth-limiting direction above touches it.** The boundary that still holds is the *engine binary*: `engine.exe` stays a headless CPU-only CLI with no cloud SDK, and a value network it consults would be a local file it reads, with inference on the CPU. What is no longer forbidden is a **separate, offline training tool** that produces that file - training a value network is the one part of the Ruse approach that plausibly wants a GPU, and it is not part of the solver. Keep them apart: if a GPU dependency ever appears inside `engine.exe`, that is the line being crossed, not training hardware.

Hand abstraction stays out for the same reason it always was, and note that this is consistent rather than in tension with copying GTO Wizard: **they are abstraction-free too.** Depth-limiting is what makes them fast; bucketing is not something they do. See `docs/perf-plan.md`.

## Working agreements

- Correctness before speed, speed before scale. Every solver change re-passes Kuhn/Leduc CI and a Pio cross-check on at least one spot.
- The artifact format is a versioned contract; changes move the spec, both readers, and the fixture in one commit.
- The 32 GB dev box is the memory budget (it was 16 GB when this was written); the estimator must not drift from reality.
