# PLO support - plan

How to get Pot-Limit Omaha solving in htsolver, what already supports it, what has to be built, and in what order.
Written 2026-12-03 from a read-only review of the engine.
**Steps 1 to 3 of the suggested order landed on 2026-12-04**: an exact heads-up PLO river solves from a config, writes an artifact and can be looked at.
An exact turn followed the same day, in the engine only.
"What landed" below says what was built for the river, what it measured and what was decided on the way, and "An exact turn" does the same for the turn; the sections after those are the original plan, corrected where a measurement replaced an estimate and otherwise still estimates.

The companion document is `docs/plo-bucketing.md` (added 2026-12-04): how MonkerSolver's PLO `.ser` tables are laid out, how it turns hands into buckets, and what is still a guess.
Read both before starting.
This plan was adjusted on 2026-12-04 where that analysis contradicted it; those places say so.

The tools that go with it are in `engine/tools/`:

- `monker_ser.py` decodes the hold'em tables and the PLO flop tables (`plo`, `plo-verify`, `summary`, `board`).
- `plo_streets.py` decodes the PLO turn and river tables (`board`, `verify`, `rules`, `turn-index`, `turn-board`).
- `fetch_monker_tables.py` copies the tables into `engine/reference/monker/` and checks each one's sha256 against `monker-tables.json`, the manifest beside it (names, sizes, hashes and where the files are kept; no table data).

Each has a `--self-test` that needs no tables.

## What landed (2026-12-04)

A heads-up PLO river, exact, on the vectorized core: `game: "plo"` in a config, a `.hta` out, and `engine spot` to read it.
A turn tree came next ("An exact turn"); flop trees, the sampled core and bucketing are still the plan below.

| Piece | Where | Gate |
|---|---|---|
| Four-card hands, the 270,725 canonical order, masks and names | `src/cards/plo_hands.hpp` | `tests/test_plo_cards.cpp`: the index round-trips over every hand |
| Compact universe with 32-bit ids | `src/ranges/plo_universe.hpp` | same file |
| Range format | `src/ranges/plo_range.hpp` | same file: counts for each construct |
| Strength on a five-card board (exactly two hole cards, three board cards) | `src/eval/plo_strength.hpp` | same file: against the brute-force best of the 60 two-plus-three hands |
| The showdown sweep with the four-card blocker correction | `src/eval/plo_terminal.{hpp,cpp}` | `tests/test_plo_terminal.cpp`: against the O(H^2) walk, and 123,410 opponents for every hand at full range |
| Pot-limit sizing in the tree builder | `src/game/betting_tree.cpp` (`PostflopTreeParams::pot_limit`) | `tests/test_tree.cpp`: no bet in the tree exceeds pot plus the call; the hold'em `tree_hash` digests did not move |
| The game | `src/game/plo_river.{hpp,cpp}` (`PloPostflopGame`) | `tests/test_plo_river.cpp`: root EVs sum to the pot, exploitability falls, 1 and 8 threads agree bit for bit |
| Config and capabilities | `src/config/config.cpp`, `capabilities.cpp` | `tests/test_capabilities.cpp`: the parser accepts exactly what the document claims |
| Artifact format 2 (32-bit hand-dictionary ids, PLO only) | `src/io/artifact_*`, `docs/artifact-format.md`, the C# reader | `tests/test_plo_artifact.cpp`, `backend/Tests/EnginePloArtifactReaderTests.cs`, fixture `tiny_plo_river.*` |
| `engine spot` | `src/io/spot.{hpp,cpp}`, `engine/README.md` | `tests/test_spot.cpp`: every number against the artifact |

### What it measured

On this server (two Xeon E5-2630 v4, 20 cores and 40 threads between them; the AVX2 build), board `Ah Kd 7c 4s 2d`.

**One showdown** (`tools/plo_showdown_bench`, one thread):

| | hands | per showdown | per hand |
|---|---|---|---|
| PLO, full range | 178,365 | 8.41 ms | 47.2 ns |
| hold'em, full range | 1,081 | 12.1 us | 11.2 ns |

The time per hand is flat from 707 hands to 178,365, so the four-card sweep is O(H) as designed, at about 4.2 times the hold'em constant: fourteen running totals a hand (4 cards, 6 pairs, 4 triples) against two, and they no longer fit a cache line.
Building one board's evaluator is 37.5 ms.
A fold terminal's card-removal pass is 3.67 ms.

**One full-range solve** (`configs/plo_river_fullrange.json`: 100% ranges on both seats, a 20bb pot with 80bb behind, bets of half pot and pot, a pot raise; 27 nodes, 10 of them decisions; 16 threads):

| | |
|---|---|
| Iterations to 0.5% of the pot | 50 |
| Exploitable at the stop | 0.299% of the pot |
| Solve time | 3.50 s (14.3 iterations a second) |
| Whole run, with setup and the artifact export | 3.92 s |
| Peak memory (resident / commit) | 390 MB / 418 MB |
| Estimate from `dry-run` | 1.05 GB |
| Artifact | 65.4 MB |
| Root EVs | 940.45 / 1059.55 chips, summing to the 2,000-chip pot |

Other runs of the same spot.
To 0.02% of the pot it is 300 iterations and 17.4 s (0.0177% at the stop, root EVs 942.13 / 1057.87).
On one thread the 50 iterations take 9.9 s at 198 MB.
On all 40 threads they take 4.2 s, no faster than on 16: a 27-node tree has nothing left to fork.
A deeper tree (bets of 33, 66 and 100, raises of 50 and 100, four raises: 99 nodes, 34 of them decisions) reaches 0.20% in 100 iterations and 15.2 s on 40 threads, at 1.84 GB of commit.

**The memory estimate was the one thing that had to change.**
Its workspace term counted scratch arenas by the pool alone (threads x fork levels): 81 arenas of 33 MB for the 27-node tree, so 2.77 GB estimated against 0.42 GB measured, and 14.12 GB for the 99-node tree at 40 threads, which the default 12 GB limit refused although the solve peaks at 1.84 GB.
A traversal cannot hold more arenas than the tree has forked children plus its own, so the estimator now takes the lower of the two bounds (`src/solver/memory.cpp`, gated in `tests/test_memory.cpp` against the arenas a solve really allocates): 1.05 GB and 5.42 GB.
It is still a ceiling, about 2.5 to 3 times the measured peak, and it is unchanged on a flop tree, where the forked children run to thousands and the pool's bound still decides.

### Against MonkerSolver (2026-12-04)

One river, solved by both: board `3d 4s 9c Qs As`, every hand for both seats, a 20bb pot with 80bb behind, bets of half pot and pot, a pot raise, two raises after a bet (33 nodes, 12 of them decisions).
MonkerSolver 2.1.16 was paused after 13 seconds on 37 threads; its tree was built by hand in its own panel and was not read from here, so "the same tree" rests on the settings matching.
htsolver ran the tree `/solver` queues, on 20 threads, to three accuracy targets.

| | Exploitable, % of pot | Check | Bet 50% | Bet 100% | BB EV, bb | Solve |
|---|---|---|---|---|---|---|
| MonkerSolver | not stated | 75.0% | 22.7% | 2.3% | 9.440 | 13 s |
| htsolver, 100 iterations | 0.133 | 74.70% | 21.71% | 3.60% | 9.435 | 8.1 s |
| htsolver, 300 iterations | 0.019 | 74.93% | 22.73% | 2.34% | 9.438 | 19.9 s |
| htsolver, 875 iterations | 0.0029 | 74.91% | 22.71% | 2.38% | 9.437 | 52.2 s |

**They agree, and the first comparison did not look like it only because htsolver had stopped early.**
The worker's target then was the hold'em one, 0.2% of the pot.
At that accuracy the root value is already right to a hundredth of a big blind, but the root frequencies are a point or more from where they settle, and the per-hand EVs further: the best checking hands (the nut flush holding a pair of nines) read 33.7bb against Monker's 33.1 to 33.5.
At 0.02% the frequencies match Monker's to a tenth of a point and those hands read 33.18 to 33.38, each within 0.15bb of Monker's figure for the same hand and in nearly the same order.
Going on to 0.003% moves nothing by more than 0.05 of a point.

The tree with one raise after a bet has a different value (9.427bb at 0.003%), so the value also tells the two trees apart.

What this is and is not: one board, one tree, full ranges, and a reference that was itself stopped after seconds and states no exploitability.
A wrong showdown or a wrong pot-limit rule would be expected to move the value by far more than the 0.002bb the two differ by, so on this spot neither is likely.
It is not a gate, and narrow ranges, paired and monotone boards and deeper trees have not been compared.

**What it changed**: the worker solves a PLO river to 0.02% of the pot (`HT_PLO_ACCURACY_POT_PCT`), ten times further than a hold'em flop.
That is where the answer stopped moving, and it costs about twenty seconds on this spot instead of eight.

### Decisions taken on the way

- **Parallel PLO types, not a generalized `Combo`.** `PloHand`, `PloUniverse` and `PloRiverEvaluator` sit beside the hold'em ones. The hold'em hot paths and every hold'em artifact are byte-identical to before; the cost is that the two evaluators share an algorithm and no code.
- **The game is named `plo`.** Four cards, pot-limit, high only. A five-card or hi-lo game is a different name and a different entry in `engine capabilities`.
- **Pot-limit is a property of the game, not a config key.** `PloPostflopGame` sets `PostflopTreeParams::pot_limit`; a size in `bet_sizing` is still a percent of the pot and is capped at 100% of it. The cap is `bet + pot + call`, an all-in is offered only once the stack fits under it, and no hold'em `config_hash` moved because no key was added.
- **Artifact format 2 is format 1 with 32-bit hand-dictionary ids, written only for PLO.** A version rather than a flag, because neither reader refuses a flag it does not know. Hold'em artifacts stay format 1.
- **Equal stacks, for now.** `PloPostflopGame` refuses unequal stacks: the heads-up side-pot path was not traced for it. Heads-up they are equivalent to the effective stack anyway.
- **No suit isomorphism on PLO yet.** A river has no chance node to collapse. A turn has one, and landed without it: two river cards collapse only where their suits are interchangeable on the board and in both ranges, which a two-suit or one-suit turn offers and a three- or four-suit turn does not, so it is worth up to half the rivers on some boards and nothing on others.
- **The range format is a subset of GTO Wizard's filter syntax**, so it can grow into theirs: comma-separated entries, `:` for AND, `!` for AND-NOT, rank patterns by containment (`AA`, `AKQJ`), suit shapes over the variables `w x y z` (`xxyy` double-suited, `xx` at least one suit, `wxyz` rainbow), explicit hands (`AhKhQdJd`), `*` for everything, and a final `:weight`. Brackets, parentheses and `$` macros are refused as not supported yet rather than misread.
- **The result is read through `engine spot`, in GTO Wizard's response shapes** (`engine/README.md`). It is the document `api/plo` serves and `/plo` draws (below), which is why the shape was chosen then rather than later.

### What this pass did not do

- **No comparison against MonkerSolver** in that pass. The river is gated on its own exact best response and on chip conservation, which is what "exact" needs. One spot has been compared since ("Against MonkerSolver" above) and agrees; more spots are still owed (see "Validation").
- **Nothing could be QUEUED from a browser** in this pass. Two later ones, both the same day, closed that:
  first a solved river could be READ in one - `api/plo` passes `engine spot`'s three documents through and `/plo` walks them, from a local directory of artifacts (`Engine:LocalArtifactsDir`). Measured there on the full-range river over HTTP: the tree in about 70 ms, the strategy with its top 200 hands in about 150 ms, the range report in about 650 ms.
  Then the production path: `/solver` builds a PLO river and queues it as a `SolveJobs` row, the htsolver worker solves it and publishes `engine spot`'s documents for every decision under `plosolutions/{job_id}/`, and the deployed API serves those stored bytes to `/plo` with no artifact and no engine on its side (the monorepo `CLAUDE.md`, "A Pot-Limit Omaha river" and "`/plo`").
  It rolls out behind `Solve:Plo:Enabled`, admins first.
  Two things that pass learned about this engine: `bet_sizing.<street>.max_raises` counts the opening bet (1 is a bet nobody can raise, so the page sends raises + 1), and the page's default spot - every hand for both seats, 20bb pot, 80bb behind, 50% and 100% bets, one pot raise - is the 27-node, 10-decision tree measured above at 1.05 GB.
- **`engine plan` refuses PLO**: it has no rate model for it. `dry-run` gives the memory estimate.

## An exact turn (2026-12-04)

A heads-up PLO turn, exact, on the vectorized core: a four-card board in the config, sizing for the turn and the river, the same format-2 artifact out, and `engine spot` reading it across the river card.
It is the engine's alone so far.
The worker, the API and both pages still carry a river only; `engine capabilities` now lists `["turn", "river"]` for the game, which is what makes `/solver` draw a Turn option that is off and name the worker and the site as what has to change.

| Piece | Where | Gate |
|---|---|---|
| A four- or five-card board, with `bet_sizing.turn` required for four | `src/config/config.cpp`, `capabilities.cpp` | `tests/test_capabilities.cpp`: two cells claimed, two accepted, a turn missing either street's sizing refused |
| One showdown table per river card, all over the root universe | `src/game/plo_river.{hpp,cpp}` | `tests/test_plo_turn.cpp`: 48 tables, each against `showdown_2p_slow` with the hands holding its card left out |
| A fold before the river (`PloCompat`) | `src/eval/plo_terminal.{hpp,cpp}` | same file: against the pairwise count |
| The deal | the vectorized core's own chance node, with 32-bit lists of blocked hands (`Game::hands_blocking_card`) | same file: a turn that is checked down is worth the pot times each hand's equity, hand by hand; a solved turn's root EVs sum to the pot; 1 and 8 threads agree bit for bit |
| A fork ceiling that follows the hand count | `src/solver/fork_plan.{hpp,cpp}` | same file: at full range nothing under the ceiling forks and every deal does |
| Reading it | `engine spot`, unchanged | `tests/test_spot.cpp`: the line stops at the deal until `--board` names the card, the river's reports hold no hand with that card, and the seats' EVs are the pot |

### How it is laid out

- **One universe, fixed at the root.** Every hand the four-card board leaves (194,580 at full range) keeps its index for the whole tree, so every reach vector has one length and nothing is re-indexed when a card comes.
- **One showdown table per river card, 48 of them**, each built over that same universe with the hands holding its card marked invalid: they score zero and the sweep skips them. The tables are keyed by board, shared by every line that reaches it, and built in parallel in the constructor (0.2 s at full range on 20 threads).
- **The deal is the core's ordinary chance node.** It zeroes the hands the card blocks in each child's reach and weights each child by `1 / (52 - board - 8)`, both seats' hole cards being out of the deck. The lists of blocked hands are 32-bit for every game now: 16,215 turn hands hold any one card, and their indices run past 65,535.
- **A fold on the turn has no river board**, so it is paid through `PloCompat`, the four-card card-removal count on its own.
- **Refused rather than left to behave**: a three-card board, suit isomorphism, chance sampling, unequal stacks.

### What it measured

Board `3d 4s 9c Qs`, a 20bb pot with 80bb behind, bets of half pot and pot and a pot raise on both streets, a bet and one raise a street (`max_raises: 2`): 5,739 nodes, of them 2,218 decisions, 9 deals and 3,512 terminals.
On this server, 20 threads, DCFR with the recalc schedule on and a checkpoint every 20 iterations.

**Every hand for both seats** (194,580 a seat, the largest universe a PLO turn has):

| | |
|---|---|
| 100 iterations | 441 s, 0.21% of the pot exploitable |
| 200 iterations | 741 s, 0.084% |
| 460 iterations, where a 25-minute budget stopped it | 1,527 s, 0.023% |
| Peak memory while solving | 12.8 GB |
| Peak memory of the whole run (commit), set by the artifact export | 33.5 GB |
| Estimate from `dry-run` | 89.24 GB |
| Artifact export | 17.3 s |
| Artifact | 6.8 GB at 460 iterations (9.1 GB at 200, 11.7 GB at 70: it shrinks as the strategy sharpens) |
| Root EVs | 902.85 / 1,097.15 chips, summing to the 2,000-chip pot |

So the accuracy a hold'em flop is solved to (0.2% of the pot) is about seven and a half minutes, and the one a PLO river is solved to (0.02%) is past twenty-five.
Which a turn should be solved to is not decided: the river's target was put where its answer stopped moving against MonkerSolver's, and no turn has been compared with anything yet.

**A quarter of the hands** (every double-suited hand plus the big pairs, about 49,000 a seat), 40 iterations with the recalc schedule off, before and after the fork ceiling changed (below):

| | fixed ceiling | ceiling by hand count |
|---|---|---|
| Solve | 182.3 s | 37.3 s |
| Peak memory while solving | 12.6 GB | 2.9 GB |
| Whole run (commit) | 16.9 GB | 9.3 GB |
| Estimate from `dry-run` | 28.34 GB | 22.21 GB |
| Exploitability at the four checkpoints | 687.076, 231.01, 103.946, 51.7355 chips | the same four numbers |

At full range the fixed ceiling ran 70 iterations in 964 s (13.8 s each, against 3.7 now) at 42.9 GB while solving and 59.2 GB for the run.

### The two things that made it slow

Both are costs that do not show at a thousand hands and decide everything at a hundred thousand.

1. **Scratch built per terminal visit.** The four-card sweep's running totals are a hundred kilobytes to a megabyte and a half. Building them in a vector inside each showdown and each fold was invisible on a 27-node river and, on a turn tree's thousands of terminals, put every thread in the allocator and in first-touch page faults at once: sixteen threads were no faster than one. They now come from one buffer per thread (`zeroed_totals` in `plo_terminal.cpp`).
2. **Forks far below the size worth forking.** A node forks when its subtree costs at least a threshold of hand-visits, capped at 1e6 - a figure measured on hold'em trees. One PLO showdown at these widths is worth more than that on its own, so every node with two children forked, down to the last call-or-fold of each of 48 rivers a line, and each fork copies every seat's reach for each child and wakes the pool. Half the cores sat idle. The cap is now 1e6 only up to a hold'em universe and grows with the hand count past it, which holds it at about 750 passes over the hands (`fork_plan.hpp`, with the table of thresholds tried):

   | threshold, hand-visits | 1e6 | 2e6 | 4e6 | 8.8e6 | 2e7 | 5e7 | 2e8 |
   |---|---|---|---|---|---|---|---|
   | passes over 49,000 hands | 20 | 41 | 82 | 179 | 408 | 1,020 | 4,080 |
   | 30 iterations and a best response, s | 61-98 | 58 | 28 | 24 | 25 | 25 | 25 |

   Where a node forks never changes a result, so the before and after agree to the last digit.
   No hold'em or toy plan moved, since none has more than 1,326 hands.
   A full-range river's threshold did move, and its time did not: 300 iterations of the 33-node tree in 15.3 s under the old threshold and 15.1 to 15.4 s under the new, 100 of a 75-node tree in 7.2 s and 7.1 s.

Ruled out on the way, each by an experiment: denormal floats (flush-to-zero changed nothing), the recalc schedule and the best response (the slowdown was there with both off), and another process taking the cores.

One smaller thing came with the second: a forking node's per-child buffers (each child's copy of every seat's reach, and its output) are pooled and reused instead of built per visit (`ForkChild` in `cfr.hpp`).
Measured on its own under the new plan it is worth 9% at full range (741 s against 808 s for the same 200 iterations) and 2% at a quarter of it, for 1.2 GB more while solving and nothing on the run's peak.

### Reading it, and what that costs

`engine spot` reads a turn artifact as it reads any other: `--turn-actions` for the turn line, then `--board` with the river card added and `--river-actions` for the river's.
A hand holding the river card is absent from that river's documents, and the two seats' EVs sum to the pot on every board.
On the 11.7 GB full-range artifact one decision's documents take about 50 ms for the tree, 175 ms for the strategy with its top 200 hands (181 ms for 1,000) and 640 ms for the range report: about a second for the four the page asks for.
The tree has 2,218 decisions, nearly all of them on one of the 48 rivers of some turn line.
That is the first choice the turn's way to a browser has to make (see "Suggested order").

### The memory estimate

Unchanged, and loose here by the same factor it is on a river: 89.24 GB against a 33.5 GB peak at full range, 22.21 GB against 9.3 GB at a quarter.
A full-range turn therefore needs `memory_limit_gb` raised past the default 12 on any box, although it runs in 34 GB.
The loose term is the workspace ceiling (46.49 GB estimated, where the whole solve phase peaks at 12.8 GB with the 7.69 GB of regrets and strategy inside that): it sizes every scratch arena by the widest node of the tree, which on a turn is a deal's 48 children, and a deal holds no strategy.
It was left alone because the same formula has almost no slack on a hold'em flop (7.50 GB estimated against 7.09 GB measured, `engine/CLAUDE.md`), so tightening it means measuring those again first.

### What this did not do

- **Nothing past the engine.** That was the next pass: "The turn's way to a browser".
- **No comparison with MonkerSolver on a turn.** The worker's accuracy target for one was chosen in the next pass, from a measured curve.
- **No suit isomorphism** ("Decisions taken on the way").
- **`engine plan` still refuses PLO**; `dry-run` gives the estimate above.
- **A flop.** One more deal multiplies this by 49 boards and is out of reach of the exact core; that is still the sampled core's job.

## The turn's way to a browser (2026-12-05)

`/solver` queues a PLO turn, the htsolver worker solves and publishes it, `api/plo` serves it and `/plo` walks it across the river card.
The engine did not change in this pass.

### The choice: publish every decision

The worker publishes every decision of a turn tree when it is solved, each river's once per card, exactly as it publishes a river.
The alternative was hold'em's: keep the artifact and serve a river's decisions when one is opened.
Three things settled it.

- **It is how GTO Wizard addresses a spot** (`docs/reference/gtowizard-api/`): a line per street and a board, an action that ends a street marked `next_street`, and the client adding the card it picked to `board` before asking again. A client written against theirs reads ours.
- **The deployed API stays what it is for a river**: no artifact, no engine, a blob looked up behind a check on the job row.
- **It is small.** The default turn's whole publication is 27 MB.

What it costs is the read: about two minutes for the default turn, one `engine spot` process per document.

### What it measured

The `/solver` form's default turn: every hand for both seats, `Ah Kd 7c 4s`, pot 2000, stacks 8000, a 75% bet and one raise on the turn, 50% and 100% bets and one raise on the river.
Twenty threads on the server, through the worker's own code with the real engine.

| | |
|---|---|
| Tree | 4,047 nodes, 1,590 decisions |
| Engine's memory estimate | 77.05 GB (123.15 GB at forty threads, 49.39 GB at eight) |
| Solve | 200 iterations, 537 s, 0.097% of the pot |
| Reading it back | 1,590 decisions in 130 s, eight `engine spot` readers |
| Published | 6,360 documents, 27.4 MB gzipped (17.3 MB of it the top-1000 strategy documents) |
| Whole job | 686 s |
| Peak memory | 26.7 GB (9.0 GB at the end of the solve loop) |

Exploitability by iteration, percent of the pot: 2.62 at 25, 0.82 at 50, 0.44 at 75, 0.26 at 100, 0.22 at 125, 0.15 at 150, 0.12 at 175, 0.097 at 200.

### Decisions taken on the way

- **A turn is solved to 0.1% of the pot** (`HT_PLO_TURN_ACCURACY_POT_PCT`), where a river is solved to 0.02%. The curve above is why: 0.1% is nine minutes, and the river's target would be most of the thirty-minute budget (the 5,739-node turn of "An exact turn" took twenty-five minutes to reach 0.023%). A turn the clock stops is published and labelled, as any solve is.
- **PLO has its own memory limit** (`HT_PLO_MEMORY_LIMIT_GB`, by default three quarters of the machine's RAM divided by the solve slots). The estimate is the loose one of "The memory estimate" and grows with the thread count, so a hold'em flop's limit refuses every full-range turn while the solve itself runs in 27 GB.
- **A turn may have 6,000 decisions** (`plo_spots.MAX_TURN_DECISIONS`) against a river's 400, refused after `dry-run` and before the solve as a river's cap is. At the measured rate that is about eight minutes of reading.
- **The worker reports its targets per game and per street**, the API passes them on, and `/solver` prints the one for the form on screen; solve times are taken per street as well, by the board's length.
- **Blob keys**: `_root`, `_turn/{turn line}`, `_turn/{turn line}/{card}/_root`, `_turn/{turn line}/{card}/{river line}`. `_root` and `_turn` cannot be action codes, and a river tree's keys did not move.

### What this did not do

- **A batch mode for `engine spot`.** The read is a process per document, each one opening the artifact; a mode that answers a list of spots from one open file is the obvious lever on the two minutes.
- **A comparison with MonkerSolver on a turn.**
- **A flop**, for the reason above.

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

- **River, exact, vectorized core: done, and cheap.**
  Measured (above): 178k hands x ~2.5 actions x 8 bytes is 3.5 MB of regrets and strategy per decision node, so a river tree of a hundred-odd decision nodes is about 0.4 GB of solver state.
  The per-thread workspace is the larger term on a small tree.
- **Turn, exact: done, and it fits this box.**
  Measured ("An exact turn"): 48 river subtrees a turn line, 7.7 GB of regrets and strategy at full range on a 5,739-node tree, and a peak in the tens of gigabytes that the artifact export sets, not the solve.
  The estimate above was the right size; what it did not foresee is that time, not memory, is the cost - minutes where a river takes seconds.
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

1. **Done 2026-12-04.** PLO cards, universe, evaluator and range format, with unit tests against brute force.
2. **Done 2026-12-04.** Exact PLO river on the vectorized core: pot-limit sizing, four-card showdown sweep, config and capabilities entry.
   Gated on conservation and exploitability, and compared with MonkerSolver on one full-range spot ("Against MonkerSolver"); a few more spots are still to do.
3. **Done 2026-12-04.** Artifact format bump and a minimal way to look at a PLO result (`dump-json`, and `engine spot` for one decision in GTO Wizard's shapes; the frontend view later).
4. **Done 2026-12-04, in the engine.** An exact PLO turn on the vectorized core ("An exact turn"). It was not in this list when it was written, which sent every tree with a deal in it to the sampled core; a turn turned out to fit exactly.
5. **Done 2026-12-05.** The turn's way to a browser: the worker's limits and its walk of the tree across the river card, the API's validator, a turn form on `/solver`, and `/plo` dealing a card ("The turn's way to a browser"). The worker publishes every decision of every river at solve time, as it does for a river.
6. Bucketed PLO flop on the sampled core, using `docs/plo-bucketing.md`: features first, checked against Monker's feature tables, then the equal-width strength rule, then the tiers.
7. Node locking, built once for both games.
