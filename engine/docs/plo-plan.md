# PLO support - plan

How to get Pot-Limit Omaha solving in htsolver, what already supports it, what has to be built, and in what order.
Written 2026-12-03 from a read-only review of the engine; nothing here has been built or measured yet.
Every size and memory figure below is a back-of-envelope estimate to be replaced by a measurement.

The companion document is `docs/plo-bucketing.md` (added 2026-12-04): how MonkerSolver's PLO `.ser` tables are laid out, how it turns hands into buckets, and what is still a guess.
Read both before starting.
This plan was adjusted on 2026-12-04 where that analysis contradicted it; those places say so.

The tools that go with it are in `engine/tools/`:

- `monker_ser.py` decodes the hold'em tables and the PLO flop tables (`plo`, `plo-verify`, `summary`, `board`).
- `plo_streets.py` decodes the PLO turn and river tables (`board`, `verify`, `rules`, `turn-index`, `turn-board`).
- `fetch_monker_tables.py` copies the tables into `engine/reference/monker/` and checks each one's sha256 against `monker-tables.json`, the manifest beside it (names, sizes, hashes and where the files are kept; no table data).

Each has a `--self-test` that needs no tables.

## Ground rules that apply

- MonkerSolver's `.ser` files are a third party's proprietary output: they live in `engine/reference/monker/` (gitignored) and are **never committed**, even though the repo is now private.
  Licensing is one reason; size is the other, and git history keeps a committed file forever.
  Document their format in code and docs, as `tools/monker_ser.py`, `tools/plo_streets.py` and `docs/plo-bucketing.md` do; small decoded examples are fine, bulk dumps are not.
  A new clone or worktree has an empty `engine/reference/monker/`; `tools/fetch_monker_tables.py` fills it (17 files, 6.6 GB), and `docs/plo-bucketing.md` section 1 says where the copies are.
- The engine stays a headless CPU CLI with no cloud, Firebase or GUI dependency (`engine/CLAUDE.md`).
- The per-core abstraction rule stands: hand bucketing is allowed on the sampled core and stays out of the vectorized core.
  PLO does not change that rule; it changes which core most PLO spots will run on (see "Which core").

## What already supports PLO

- **The solver cores do not assume 1,326 hands.**
  `Game::num_hands(seat)` (`src/game/game.hpp`) sizes every per-hand array in `CfrSolver` and `SampledCfrSolver`, and the toy games already run through the same cores with 3 and 6 hands.
- **The abstraction seam was written with PLO in mind.**
  `src/game/deal_game.hpp` says so directly: the game supplies per-public-state features (`abstraction_strengths`, equities), the `InfosetIndexer` clusters them, and "PLO supplies its own strengths and equities and the indexer is unchanged".
- **Bucketing is built and measured on the sampled core** (`algorithm.sampled.abstraction`, `src/solver/infoset_indexer.*`, M8e in `roadmap.md`), including the `"moments"` method and a `"monker"` preset that copies the 30 x 4 / 30 layout of Monker's hold'em tables.
  The preset copies the layout, not Monker's cut rule: see "What the bucketing analysis changed".
- **Monker's `.ser` tables are decoded for both games** (`tools/monker_ser.py`, `tools/plo_streets.py`): zlib-wrapped Java serialization of Trove maps, one inner map per board for hold'em and the PLO flop, an array of 16 maps per board for the PLO turn and river.
- **The capabilities contract is the rollout path.**
  A new game is a new entry in `engine capabilities` (`src/config/capabilities.cpp`, `known_games()`), and the API and `/solver` page learn about it from there; per `engine/CLAUDE.md`, adding a game is not a schema bump.

## What is hold'em-shaped today

The cores are generic; the layer under them is not.
Each of these needs a PLO counterpart or a generalization:

| Where | What assumes hold'em |
|---|---|
| `src/cards/combos.hpp` | `Combo` is two cards (`hi`, `lo`); `kNumCombos = 1326`; the canonical order is a two-card order |
| `src/ranges/universe.hpp` | compact universe ids are `u16` canonical combo indices |
| `src/ranges/range.hpp` | the range parser reads hold'em syntax ("AKs, QQ+") over the 1326 order |
| `src/eval/hand_eval.hpp` | `evaluate7` takes the best five of seven cards; PLO must use **exactly two hole cards and three board cards** |
| `src/eval/terminal.hpp` | the showdown sweep's blocker correction is inclusion-exclusion over two hole cards |
| `src/config/config.cpp` | `game` is `nlhe`, `nlhe_preflop` or a toy; bet sizing has no pot-limit cap |
| `docs/artifact-format.md` | hand dictionaries are `u16` universe ids; PLO's 270,725 hands do not fit, so this is a **format version bump** (spec, C++ writer and reader, C# reader, fixtures in one commit, per the spec's own rule) |
| `src/solver/infoset_indexer.hpp` | hand -> row maps are `u16`; fine for bucket rows, overflows for an identity (unbucketed) PLO map |
| `watcher/extraction.py`, frontend | schema 4 and the `/solutions` grid are 13x13 hold'em; PLO needs a different hand view |

## The size problem, and which core

PLO has 270,725 four-card starting hands against hold'em's 1,326, and 178,365 survive a five-card board.
Per-hand state scales with that count:

- **River, exact, vectorized core: feasible.**
  Rough figure: 178k hands x ~3 actions x 8 bytes (regret + strategy sum) is about 4 MB per decision node, so a river tree of a hundred-odd decision nodes is under a gigabyte.
- **Turn, exact: large but possibly feasible on a big box.**
  ~46 river subtrees per turn line multiplies the river figure; expect tens of gigabytes before suit isomorphism.
- **Flop, exact: not feasible.**
  A hold'em flop is 3-6 GB at ~1,000 compact hands; scaling by ~200x puts PLO in the hundreds of gigabytes to terabytes.

So: **PLO rivers (and maybe turns) exact on the vectorized core; PLO flops on the sampled core with bucketing**, which is how MonkerSolver does it.
Monker's own numbers give the scale of the bucketed side: 120 buckets per flop board and per turn board, 30 per river board, assigned to hand classes rather than hands (12k to 67k classes per flop against 211,876 hands).
Depth-limited solving (`docs/perf-plan.md` "The fork", M8d) is the longer-term route to exact-feeling flops.
Suit isomorphism should buy more in PLO than in hold'em (more suit-symmetric holdings per board); measure it before counting on it.

## New code needed

1. **PLO cards and universe.** A four-card holding type, a canonical order and index for the 270,725 hands, and a universe whose ids are `u32`.
   Decide early whether to generalize `Combo` / `HandUniverse` over hand size or add PLO-specific parallel types; the hot paths take raw arrays, so either can work.
2. **PLO hand evaluator.** Best of the 60 (2-from-4 x 3-from-5) five-card hands; on a fixed river board this is a precomputed strength per hand, so it is a setup cost, not a hot-path cost.
3. **PLO range format.** Hold'em syntax does not describe four-card hands.
   Look at what MonkerSolver and other PLO tools accept (ranks with suit patterns like `AAxx`, `ds`, `ss`, weights) and pick a subset; full ranges and simple filters first.
4. **Showdown blocker correction for four cards.**
   The two-card sweep subtracts per-card sums and adds back the same-combo term.
   With four hole cards the same inclusion-exclusion runs over every nonempty subset of the hero's four cards (4 singles, 6 pairs, 4 triples, 1 quad = 15 terms), so the sweep keeps accumulators indexed by card, card pair (1,326) and card triple (22,100).
   Still linear in hands; gate it against a brute-force showdown the way `terminal3` is gated against `showdown_share`.
5. **Pot-limit betting.** Bet and raise sizes capped at the pot; check how `src/game/betting_tree.cpp` expresses sizes and add the cap there.
6. **Config, capabilities, artifact.** A `game: "plo"` (name to be decided), its entry in `capabilities.cpp` and `tests/test_capabilities.cpp`, and the artifact version bump above.
7. **PLO bucketing** for the sampled core, in two parts (changed 2026-12-04; this item used to say the indexer stays unchanged).
   The features are what `docs/plo-bucketing.md` found: E[HS] and E[HS^2] per public board, two on flop and turn and one on the river, supplied through the existing `abstraction_*` hooks.
   Reproducing Monker's buckets also needs a clustering rule the indexer does not have; see the next section.

## What the bucketing analysis changed

`docs/plo-bucketing.md` section 4 has the evidence; these are the points that bear on this plan.

- **Monker's strength levels are equal-width, not quantiles.**
  On the flop, strength is 30 equal-width bins of E[HS] between that board's lowest and highest value; on turn and river it is `floor(30 * E[HS])` on a fixed 0..1 scale.
  The engine's `"moments"` method cuts E[HS] into quantiles, so the existing `"monker"` preset has Monker's bucket counts but not its buckets.
  Matching Monker means a new indexer method (or an option on `"moments"`); the populations are very uneven, about 0% to 8.5% of hands per level.
- **Monker's tiers are cut on E[HS^2] itself, inside each strength level.**
  The engine's tiers are global quantiles of the spread E[HS^2] - E[HS]^2; sorting Monker's flop classes by that spread gives thousands of tier inversions, sorting by E[HS^2] gives none.
- **The tier cut points are not known.**
  On the turn they are fixed per strength level and the same on every board tested; equal-width and equal-count within the board are both ruled out.
  Until they are found (bucketing doc, open question 1), a PLO preset can match Monker's strength levels exactly and its tiers only approximately.
- **Monker buckets hand classes, and the classes are lossy in two places.**
  A class is the four ranks plus flush-only suit information: an i32 key on the flop, a 4-bit mask plus four rank nibbles (20 bits) on turn and river.
  Rainbow flops merge some backdoor-flush holdings and 2-2 turns merge a flush draw with none.
  Computing features once per class is a real saving, but decide deliberately whether to copy the lossy classes; for hold'em the engine keeps exact per-board canonicalization and does not copy Monker's (`engine/CLAUDE.md`).
- **The same flop rule fits Monker's hold'em flop tables** (all but one key on three boards), so the hold'em `"monker"` preset has the same gap.
  The hold'em turn fits neither rule and is open.
- **Still guesses**: the opponent model behind E[HS] (assumed one uniformly random hand), and that the second feature is exactly E[HS^2].
  Both are cheap to check once a PLO evaluator exists: compute them for a few classes and compare with the tables.

## Validation

- **Toy-scale exactness first**: a PLO river with tiny ranges where a brute-force solve is cheap, checked for chip conservation and exploitability going to zero.
- **MonkerSolver is the external reference** for PLO (Pio does not do PLO).
  Compare root EVs and per-hand-class frequencies on identical spots; as with Pio, equilibria are not unique, so do not gate on per-hand strategy equality.
- **Bucketed solves are gated on their own exact best response** where one exists (rivers, small turns), per the M8e rule; never read a bucket count off a projection alone.
- **Monker's tables are a per-board check on the abstraction itself**, before any solve: `plo_streets.py board` and `monker_ser.py plo` print Monker's class -> bucket assignment for any board, so htsolver's PLO buckets can be scored against them, and the feature files check a PLO evaluator's E[HS] directly.

## Node locking (planned for both games)

Node locking (fixing one player's strategy at chosen spots so the other learns to exploit it) is game-agnostic and should be built once.

- **Mechanism.** In `CfrSolver::traverse_impl` the actor's current strategy comes from one call, `regret_matched_action_major`.
  A locked node overwrites that strategy with fixed rows and, when the locked seat is the traverser, skips the regret and strategy-sum update.
  The opponent branch only reads the strategy, so the exploiter adapts with no change.
  The sampled core already freezes whole seats (`freeze_seats_from` / `frozen_rows_`, used by unaware teams); per-node locks generalize that.
- **Read side unchanged.** Best response, the artifact writer and the exporters read strategies only through `StrategySource::average_strategy`; a locked node answers with its lock rows.
- **Accuracy stop must change.** NashConv sums every seat's best-response gain, and a locked seat's never shrinks, so a locked solve would never reach `target_exploitable_pct`.
  Measure only unlocked seats (`BrResult` already keeps `br_value` per seat).
  As with QRE, the lock's own exploitability is the feature and must never be reported as error.
- **Presets compile to per-hand rows from rules**, not stored rows: for example "folds too much" folds the weakest hands first until a target share of the reach-weighted range folds; "raises only strong hands" removes raises below a strength cutoff.
  Hand ranking comes from equity against the opponent's range, or from a baseline solve's per-hand EV (two-phase, like unaware teams).
  Rules defined by strength on the real board stay consistent with suit isomorphism; hand-typed combo locks need isomorphism off.
  Under bucketing, lock rows are per bucket, which strength-based rules map onto naturally.
- **Per-seat QRE `lambda` is a free "sloppy player" preset today** (`src/solver/updates.hpp`).
- **Validation.** Compare against Pio `lock_node` by root EVs (Pio's MES reads locked nodes as 0.000, per `roadmap.md` M5).

## Suggested order

1. PLO cards, universe, evaluator and range format, with unit tests against brute force.
2. Exact PLO river on the vectorized core: pot-limit sizing, four-card showdown sweep, config and capabilities entry.
   Gate on conservation and exploitability; compare with MonkerSolver on a few spots.
3. Artifact format bump and a minimal way to look at a PLO result (`dump-json` first; the frontend view later).
4. Bucketed PLO turn and flop on the sampled core, using `docs/plo-bucketing.md`: features first, checked against Monker's feature tables, then the equal-width strength rule, then the tiers.
5. Node locking, built once for both games.
