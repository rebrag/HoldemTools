# PLO support - plan

How to get Pot-Limit Omaha solving in htsolver, what already supports it, what has to be built, and in what order.
Written 2026-12-03 from a read-only review of the engine.
**Steps 1 to 3 of the suggested order landed on 2026-12-04**: an exact heads-up PLO river solves from a config, writes an artifact and can be looked at.
An exact turn followed the same day, in the engine only, and reached the browser the next ("The turn's way to a browser").
On 2026-12-05 a flop solved on the sampled core, the exact turn got faster, and the worker's read of a turn went to one process a batch ("A flop on the sampled core", "A faster exact turn", "Reading a turn back in one process").
On 2026-12-06 and 2026-12-07 a flop was solved to its floor and timed, and the time to it measured against two ways of shortening it ("A flop solved to its floor, timed", "Time to the floor").
On 2026-12-07 the flop reached the browser, solved to a number of deals and labelled with it rather than with an accuracy ("A flop's way to a browser").
On 2026-12-08 a sampled flop got EVs, its deals began to follow the tree's size, and one tree was laid out for a MonkerSolver comparison ("EVs for a sampled flop, and deals that follow the tree", `docs/plo-flop-vs-monker.md`).
On 2026-12-10 the pinned walk's fold changed: the root street's rows are summed a batch at a time before the master sees them (`engine/CLAUDE.md`, the pinned hero's invariants; `docs/roadmap.md`, M8g). Every sampled flop number in this file was taken with the per-visit fold, whose float sums lose additions once a row has taken more than about ten million visits, and none has been re-run. A billion-deal flop whose root holds a hundred or more occupied rows is inside that; the six-billion-deal floor runs are past it at the root, so read their last marks as lower bounds on what the layout reaches.
The same day a flop took a third seat: two to six players on the sampled core, from a recorded hand to `/solutions/plo` ("A flop of three players").
On 2026-12-25 the artifact's opening was measured and cut, and a street is read in one process (`engine spot --street`): a Pot-Limit Omaha street of ten decisions in 0.7 s where the worker's walk took 6.0 s ("Reading a street in one process").
"What landed" below says what was built for the river, what it measured and what was decided on the way, and the dated sections after it do the same for each later pass; the sections after those are the original plan, corrected where a measurement replaced an estimate and otherwise still estimates.

The companion document is `docs/plo-bucketing.md` (added 2026-12-04): how MonkerSolver's PLO `.ser` tables are laid out, how it turns hands into buckets, and what is still a guess.
Read both before starting.
This plan was adjusted on 2026-12-04 where that analysis contradicted it; those places say so.

The tools that go with it are in `engine/tools/`:

- `monker_ser.py` decodes the hold'em tables and the PLO flop tables (`plo`, `plo-verify`, `summary`, `board`).
- `plo_streets.py` decodes the PLO turn and river tables (`board`, `verify`, `rules`, `turn-index`, `turn-board`).
- `plo_flop_report.py` tabulates a solved flop through `engine spot` for a side-by-side with another solver (flop decisions, a few turns, named hands).
- `fetch_monker_tables.py` copies the tables into `engine/reference/monker/` and checks each one's sha256 against `monker-tables.json`, the manifest beside it (names, sizes, hashes and where the files are kept; no table data).

Each of the three table tools has a `--self-test` that needs no tables.

## What landed (2026-12-04)

A heads-up PLO river, exact, on the vectorized core: `game: "plo"` in a config, a `.hta` out, and `engine spot` to read it.
A turn tree came next ("An exact turn"), and a flop on the sampled core with bucketing after that ("A flop on the sampled core").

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

- **A batch mode for `engine spot`.** The read is a process per document, each one opening the artifact; a mode that answers a list of spots from one open file is the obvious lever on the two minutes. Done 2026-12-05 ("Reading a turn back in one process"), where the process turned out not to be the cost.
- **A comparison with MonkerSolver on a turn.**
- **A flop**, for the reason above. In the engine since 2026-12-05 ("A flop on the sampled core").

## A flop on the sampled core (2026-12-05)

Step 6 of the suggested order: a heads-up PLO flop solves from a config, on the sampled core with the pinned hero, external sampling and Monker-shaped hand buckets, and writes an artifact `engine spot` reads.
The vectorized core still refuses a flop (every four-card hand under 1,176 runouts is terabytes there), and a turn or a river is still the vectorized core's alone: the parser sends each street to its one core.

| Piece | Where | Gate |
|---|---|---|
| The deal: both seats' four cards and a two-card runout from the 49 cards the flop leaves, seat 1 by its range conditioned on seat 0's cards (card, pair and triple masses by inclusion-exclusion), the runout uniform | `PloPostflopGame`'s `DealGame` face (`src/game/plo_river.*`) | `tests/test_plo_flop.cpp`: card-disjoint deals, a clean runout, and seat 1's conditioned mass against a direct count |
| A deal's showdown: two strengths read from a per-river-board table of the best two-card pair (1,176 boards x 1,326 pairs, 6.2 MB), six reads a hand | same | same file: against the slow two-plus-three evaluation on every hand of a sample |
| The exact best response, over 1,176 river tables and 49 turn card-removal tables built on first use (`prepare_exact_terminals`), so a solve that never measures itself does not pay their memory | same | same file: a checked-down flop's exact values and its sampled ones agree within five standard errors, and both sum to the pot |
| Features: E[HS] and E[HS^2] per hand against one uniformly random opponent hand, the river's per board and the turn's and flop's as means over the cards to come | same | same file: in [0, 1], and E[HS^2] at least E[HS] squared |
| Buckets: `method: "levels"`, preset `"monker_plo"` | `src/solver/infoset_indexer.cpp` (`bucket_levels`) | same file: levels x tiers rows on the flop and the turn, levels on the river, no blocked hand valid, the same map at 1 and 8 threads |
| Monker's lossy hand classes, as an alternative to buckets (`flop`/`turn`/`river: "classes"`) | `abstraction_classes` | same file |
| Determinism and conservation | the sampled core, unchanged | same file: a solve's regrets and strategy sums are bitwise equal at 1 and 8 threads, and the root EVs sum to the pot |
| The config, `engine plan` and `engine capabilities` | `config.cpp`, `plan.cpp`, `capabilities.cpp` | same file and `tests/test_capabilities.cpp`: the sampled core names `starting_streets: ["flop"]` for PLO and the parser takes exactly that |

### How it is laid out

- **`monker_plo`**: 30 strength levels x 4 tiers on the flop and on the turn (120 buckets a board), 30 levels on the river.
  A level is an equal-width bin of E[HS], over the board's own range of values on the flop and over [0, 1] on the turn and river, which is the rule `docs/plo-bucketing.md` read off Monker's tables.
  The tiers are equal-count cuts of E[HS^2] inside each level, ties kept whole.
  **That last part is an approximation**: Monker cuts its tiers on E[HS^2] inside each level too, but at points that are not known (bucketing doc, open question 1), so the preset matches Monker's strength levels and only approximates its tiers.
  The opponent behind E[HS] is one uniformly random hand, which is also the doc's reading and also unconfirmed.
- **Buckets are per public board and per runout order**, as every sampled abstraction is (`engine/CLAUDE.md`), and a flop's per-hand features are built once in the constructor.
- **The pinned hero and external sampling**, the sampled core's product path since M8g: every seat is dealt, the hero walks one storage row a node, the opponent samples one action. The vectorized hero is refused: a deal's showdown here reads two strengths, not a strength per universe hand.
- **The deals and showdowns are on real cards**, so chips conserve on every deal and the root EVs sum to the pot whatever the buckets.
- **Measured against the exact game**: the best response is the vectorized core's own, over the whole flop tree and every runout, against the bucketed strategy expanded per hand. It is the gate, and it is not cheap (below).

### The spot

`configs/plo_flop_srp.json`: a 100bb single-raised pot, BTN raises pot and BB calls, flop `Kh 9h 4c`, pot 7.5bb (750 chips at 100 a big blind) and 96.5bb behind.
**The ranges are proxies** in the engine's PLO syntax, not a solved preflop: BTN 46.3% of hands by weight (125,340 of 270,725), BB 41.8% (113,223); 97,425 hands in the shared universe.
The MEDIUM tree: flop bets 33% and 75% of the pot, turn and river bets 50% and 100%, a pot raise on every street, `max_raises: 2` (a bet and one raise), a size that would put two thirds of the stack in made all-in where the pot limit allows the all-in (`allin_threshold: 0.67`), and pot-limit throughout, so an all-in is offered only where the stack fits under the cap.
That tree is 2,794,350 nodes, 1,072,228 of them decisions; under `monker_plo` its store is 79,136,160 cells in 1,072,228 groups, and the engine estimates 11.52 GB for the solve with its exact best response.

### What it measured

**The proxy spot** (`monker_plo`, pinned hero, external sampling, `batch 4096, lanes 20`, seed 1, twenty threads pinned to CPUs 0-19, the exact best response at solver-time marks 60, 150 and 300 s and again where the run stopped). Solver time leaves the measurements out: each took about 26 minutes on the same twenty threads, so the run was 2 hours of wall clock for 17 minutes of solving.

| solver time | deals | exploitable, % of pot |
|---|---|---|
| 61 s | 26.9M | 29.9 |
| 151 s | 51.6M | 20.1 |
| 300 s | 97.1M | 13.5 |
| 1,020 s | 280.0M | 8.5 |

- **Rate**: the run averaged 274k deals a second, with turn solves on the other socket for most of it. Quiet, the same configuration deals 450k a second on one socket's twenty threads (72.3M deals in 160.7 s with no best response), and the 25% and 100% runs below held 400k to 413k across their whole runs, so the rate does not fall as the store fills. The deal counts are the part that carries over: the deal sequence is fixed by the seed, the lanes and the batch, so the same deals give the same strategy at any speed, and 280M deals is 10.4 minutes on a quiet socket.
- **Forty threads need forty lanes**: on all forty CPUs with the lanes at 20 it dealt 388k a second, slower than one socket's twenty, because the lanes are what run in parallel and the other twenty threads only add reads across the socket link. With 40 lanes it dealt 602k a second, 1.34 times a socket, but that is a different deal sequence (the lanes decide which deals fold together), so its curve is a statistically equal one, not the same one.
- **Memory**: 7.94 GB peak RSS with the best response's tables built (the estimate said 11.52 GB); the solve alone is about 2.3 GB.
- **Chips**: root EVs 349.86 / 400.14 by the best response and 349.37 / 400.63 by the sampled pass, each summing to the 750-chip pot.
- **The curve**: in deals, exploitability fell as deals to the power -0.61, -0.63 and then -0.44 between the marks, so it is flattening but has not flattened; the abstraction's own floor is not in sight yet.

**Other widths**, the same tree and settings with both seats on one range (`AA,KK,QQ,JJ,TT,Axx:RR,Axx:AK,Axx:AQ,Axx:AJ,xxyy:AK,xxyy:KQ,xxyy:QJ,AKQ:xx,KQJ:xx,QJT:xx,JT9:xx` for 25.6% of the hands, `*` for all of them), each with turn solves or a best response on the other socket for most of it. Root EVs sum to the pot in every row (25%: 334.21 / 415.79 by the best response at 600 s; 100%: 330.62 / 419.38).

| ranges | hands in the universe | 150 s | 300 s | 600 s | deals a second | one best response | peak memory |
|---|---|---|---|---|---|---|---|
| 25.6% both | 55,255 | 17.2% (61M deals) | | 9.5% (248M) | 413k | 14 min | 4.1 GB |
| the proxies, 46% and 42% | 97,425 | 20.1% (52M) | 13.5% (97M) | 8.5% at 280M deals (1,020 s under its load, 10.4 min quiet) | 450k quiet, 274k in the run | 26 min | 7.9 GB |
| 100% both | 211,876 | | 11.8% (121M) | 8.2% (240M) | 400k | about an hour | 10.2 GB |

Width barely moves the curve in percent of the pot: at equal deals the full range is about a tenth less exploitable than the proxies (8.2% at 240M deals against about 9.1% on the proxies' curve) and the quarter range about a twentieth more (9.5% at 248M against 8.9%). It makes the flop dearer to measure instead: the best response grows with the universe, and a 100% curve point costs an hour of twenty threads.

`engine spot` reads the artifact: `next-actions` names the flop's actions (`X`, `R2.48`, `R5.63` at the root), a wrong line is refused with the list of what is there, and the strategy and range documents carry `ev: null` for every hand, because a bucketed solve has no per-hand EV to report (the README says so).

### What it would take to reach ten minutes

Not ten minutes to anything worth publishing.
Ten minutes on a quiet worker slot is about 270M deals, 8.5% of the pot exploitable on the proxy spot, where a hold'em flop is published at 0.2% of the pot and a PLO turn at 0.1%.
The table counts deals, because the curve in deals is the same at any speed.
Between 97M and 280M deals exploitability fell as deals to the power -0.44 (it was -0.6 before that, so the curve is flattening), and the deals below extrapolate that slope - a lower bound, since it is still flattening.

| exploitable, % of pot | deals | twenty threads at 450k a second | rate needed for ten minutes |
|---|---|---|---|
| 13.5 (measured) | 97M | 3.6 min | |
| 8.5 (measured) | 280M | 10.4 min | |
| 5 | about 0.94 billion | 35 min | 1.6M a second, 3.5 times a socket |
| 3 | about 3 billion | 1.9 h | 5.0M a second, 11 times |
| 2 | about 7.6 billion | 4.7 h | 12.7M a second, 28 times |

So ten minutes on one worker slot is about 8.5% of the pot on this spot, and more cores do not close the rest: the whole machine deals 1.34 times what a socket does, while a 5% flop in ten minutes needs 3.5 times and a 2% one 28 times.
The 3% and 2% rows are not reachable on these buckets at any rate: `monker_plo`'s turn and river layout alone costs 2.3% to 3.6% of the pot on this spot's checked-through turns, solved to convergence ("The abstraction's floor", below), so the curve has to flatten near 3% whatever the slope says.
**Measured since, it flattens near 6%** (2026-12-06, "A flop solved to its floor, timed", below): 6.4% at 1B deals, 6.0% at 2B and no lower at 6B, so the 5% row is not reached either; four times the rows passes it at about 38 minutes and reaches 4.3% at 6B deals.
What could change the curve itself rather than the rate, none of it built or measured here:

- **Suit symmetry on the runouts.** `Kh 9h 4c` is fixed by swapping spades and diamonds, which pairs most runouts with a mirror image: 36 classes of the 49 turn cards and 721 of the 1,176 river boards. Sharing their storage (`board_isomorphism`; PLO does not report its symmetries yet) would pool each pair's samples into one row and cut the store below the flop by about 40%.
  On hold'em's 3-way flop the shared runouts were part of the configuration that reached 2.5% of the pot in half an hour.
- **The batch.** Every flop number here is at `batch 4096`, the setting every pinned-hero measurement in the roadmap used; a smaller batch is more regret-matching steps for the same deals, and has not been tried on this core. (Tried since: 1024 and 256 rate the same as 4096 at 26.9M deals, "A flop solved to its floor, timed".)
- **A coarser abstraction early.** On hold'em's flop the monker preset led a store 6.5 times larger for the first half hour and fell behind it by the hour (`docs/roadmap.md`, M8g); classes, or fewer levels, may well lead here at ten minutes. (The other direction was measured since: four times the rows trails for the first 38 minutes and leads after, with a lower floor.)
- **Depth-limited solving** (`docs/perf-plan.md`, "The fork"), the only one that changes the exponent rather than the constant.

### What this did not do

- **Monker's tier cut points**, and a check of the features against Monker's feature files.
- **A solved preflop**: the ranges are proxies.
- **The worker, the API and the pages**: a flop is the engine's alone. `engine capabilities` names it for the sampled core only, and the worker reports only the vectorized core, so `/solver` does not offer it.
- **A seed spread**: every number here is seed 1.

## The abstraction's floor, measured on exact turns (2026-12-05)

The flop's curve (8.5% of the pot after 280M deals, still falling) mixes two errors: the solve has not converged, and the buckets cannot say what the exact answer says however long it runs.
The second is the floor, and a flop curve cannot separate it, because a flop has no exact solution to compare with.
A turn has one, so the floor is measured there: the same buckets on the turn and the river of an exactly solved turn, where the abstraction is the only error left.
It is a floor for those two streets only; a flop tree adds its own flop buckets above them.

### How it is measured

Two ways, against the same exact solve (`tools/bucket_probe.cpp`, which now takes a PLO turn or river: `--preset monker_plo`, a hand-class grid point `c`, and `--tied N`):

- **The projection**: average the exact strategy inside each bucket, weighted by reach, and rate that with the exact best response. Seconds a point, so it ranks a grid.
  It is not the floor: the best strategy the buckets can play is not the average of the exact one. On hold'em's 3-way turn the bucketed solve reached 0.98% of the pot where its projection said 2.17% (`docs/roadmap.md`, M8g), and below the projection misses in both directions.
- **The tied solve**: CFR on the abstract game itself, on the vectorized core (`CfrSolver::tie_rows`). At a decision node the hands of one bucket play one strategy: regret matching reads the sum of the bucket's members' regrets, and the strategy sums are summed per bucket when the strategy is read.
  Every chance outcome is enumerated, so there is no sampling noise, and the curve settles at the best the buckets can do, rated by the exact best response. Recalc is off and the schedule is the exact solve's DCFR.
  It is an instrument for the probe: no config reaches it, and with no ties set the solver is bit for bit what it was (`tests/test_plo_turn.cpp` holds a tied solve to the same bits at 1 and 8 threads, and a tied solve on near-lossless classes to the exact solve's accuracy).

DCFR needed one change to run on buckets: a cell's discount is picked by the sign of its BUCKET's summed regret, not its own, which discounts the bucket's regret exactly as DCFR discounts one row (`pay_discount`).
The first version kept the per-cell rule and fell back to alpha = beta, the one DCFR setting where the sign does not matter. It converged several times more slowly - Monker's layout at 4.98% of the pot after 250 iterations and still falling, against 3.51% with the bucket's sign, and Monker's near-lossless classes at 3.48% after 100 iterations where the exact solve was at 0.46% - so it was measuring the schedule, not the floor, and it is gone.
CFR+ clamps per cell, which breaks the sum, and is refused.

### The spots

- **`srp_turn_2s`, `srp_turn_7h`, `srp_turn_Kd`**: the flop proxy spot (`configs/plo_flop_srp.json`: its two ranges, a 750-chip pot, 96.5bb behind) with the flop checked through and a turn of the 2s (a blank), the 7h (a straight card) or the Kd (pairs the board).
  The turn and the river are sized as the flop spot's are: bets of 50% and 100% of the pot, a pot raise, `max_raises: 2`, an all-in past two thirds of the stack. 11,115 nodes, 4,138 decisions, 87,220 to 91,978 hands.
- **`default_turn`**: the default turn `/solver` queues (`Ah Kd 7c 4s`, every hand for both seats, pot 2000, stacks 8000). 4,047 nodes, 1,590 decisions, 194,580 hands.

Each was solved exactly, twenty threads on one socket: 300 iterations to 0.099% of the pot (2s), 300 to 0.095% (7h), 350 to 0.094% (Kd), 200 to 0.097% (default).
The configs and the artifacts were kept out of the repository (7 to 8 GB each).

### What it measured

The tied solves, `monker_plo`'s turn and river layout (30 levels x 4 tiers on the turn, 30 levels on the river), percent of the pot:

| spot | 25 | 50 | 100 | 200 | 300 | projection | exact |
|---|---|---|---|---|---|---|---|
| 2s | 8.89 | 4.15 | 3.62 | 3.52 | **3.51** | 4.89 | 0.099 |
| 7h | 10.28 | 4.67 | 3.69 | **3.63** | | 4.90 | 0.095 |
| Kd | 10.03 | 3.29 | 2.44 | **2.30** | | 2.64 | 0.094 |
| default turn | 3.48 | 1.66 | 1.40 | **1.37** | | 2.12 | 0.097 |

Each street's share, and finer buckets, tied the same way (the last measured point; `c` is Monker's hand classes, about lossless):

| turn | river | 2s, tied | 2s, projection | default turn, tied | default turn, projection |
|---|---|---|---|---|---|
| c | c | 0.37 (300) | 0.25 | lossless (not run) | 0.097, the exact solve's |
| c | 30 | 2.43 (300) | 2.06 | 0.81 (200) | 0.80 |
| 30x4 | c | 1.79 (300) | 6.94 | 0.66 (200) | 2.67 |
| 30x4 | 30 | 3.51 (300) | 4.89 | 1.37 (200) | 2.12 |
| 120x4 | 120 | 2.16 (300) | 3.74 | 0.74 (200) | 1.35 |

Root EVs sum to the pot at every point (the 2s turn's tied Monker layout: 357.19 + 392.81 = 750). A tied curve flattens by 100 to 150 iterations and costs what an exact iteration costs; past that the points move by hundredths, and not always down (river buckets alone on the 2s turn: 2.417% at 200, 2.429% at 300), since an abstract game's equilibrium is not obliged to be less exploitable in the real game the longer it is solved.

The projection grid on all four (percent of the pot; `c` is Monker's hand classes, about lossless, and a turn count is levels x 4 tiers):

| turn | river | 2s | 7h | Kd | default turn |
|---|---|---|---|---|---|
| c | c | 0.25 | 0.10 | 0.33 | 0.097 (lossless) |
| c | 30 | 2.06 | 2.36 | 1.64 | 0.80 |
| c | 120 | 1.35 | 1.77 | 1.06 | 0.51 |
| 30x4 | c | 6.94 | 7.17 | 2.85 | 2.67 |
| **30x4** | **30** | **4.89** | **4.90** | **2.64** | **2.12** |
| 30x4 | 120 | 4.84 | 4.61 | 2.35 | 1.99 |
| 120x4 | 30 | 4.01 | 4.55 | 2.20 | 1.55 |
| 120x4 | 120 | 3.74 | 4.20 | 1.81 | 1.35 |
| moments 30x4 | 30 | 4.88 | 5.16 | 2.68 | 2.14 |
| moments 120x4 | 120 | 4.16 | 4.30 | 2.04 | |

What that says:

- **`monker_plo`'s turn and river layout cannot get below 1.4% to 3.6% of the pot on these turns, however long it is solved**: 3.51% on the blank, 3.63% on the straight card, 2.30% on the paired board, 1.37% on the full-range default turn at a stack-to-pot ratio of 4 (the proxy turns are at 13).
  The exact solves of the same turns are at 0.1%, and a turn is published at 0.1% of the pot, a hold'em flop at 0.2%.
- **So a `monker_plo` flop of the proxy spot has a floor of roughly 3% of the pot, an estimate rather than a measurement**: its checked-through turns are these, at the same pot, and cost 2.3% to 3.6% on their own, with the flop's own buckets above them and turns after a flop bet (deeper in the pot, a lower ratio of stack to pot, like the default turn's 1.4%) beside them.
  The flop curve's 8.5% at 280M deals is therefore still mostly convergence, but its extrapolated 3% (about 3 billion deals) is at the floor and its 2% below it: past an hour or two of a socket, more deals buy nothing on these buckets, and only finer buckets go further.
- **Finer buckets lower the floor slowly**: four times the levels on both streets (120 x 4 / 120, 4x the rows) takes the default turn from 1.37% to 0.74% and the 2s turn from 3.51% to 2.16%, still twenty times the exact solve's error there.
  Monker's hand classes are near-lossless - exact on a rainbow turn, where no flush can come, and 0.37% on the two-tone 2s turn against the exact 0.10% - but they are 29 million rows on that turn against `monker_plo`'s 323 thousand.
- **The river's buckets cost about as much as the turn's, and the two do not add**: on the 2s turn, river buckets alone (the turn per class) leave 2.43% and turn buckets alone 1.79%, together 3.51%; on the default turn 0.81% and 0.66%, together 1.37%.
- **The projection misranks the streets and misses the floor in both directions.** It put turn buckets alone at 6.94% on the 2s turn (tied: 1.79%) and at more than three times the river's cost (tied: less than the river's), overstated the whole layout by 1.4 to 1.5 times (4.89% for 3.51%, 2.12% for 1.37%), and understated the near-lossless classes (0.25% for 0.37%) and the river alone (2.06% for 2.43%).
  It is furthest off with the turn bucketed and the river exact, most likely because the exact river strategy answers the ranges the exact turn delivers, which an averaged turn no longer does. Rank a grid with it; quote a floor only from a tied solve.
- **Equal-width levels and equal-count quantiles cost the same at equal counts** (projection, 30 x 4 / 30: 4.89% against 4.88%, 4.90% against 5.16%, 2.64% against 2.68%, 2.12% against 2.14%; tied solves of the quantile method were not run). Matching Monker's binning rule is not the lever; the count is.

### What this did not do

- **A floor on a flop tree**: there is no exact flop to rate one against. The flop's own buckets are unmeasured, and the 3% above is an estimate.
- **Monker's own tiers**: `monker_plo`'s tiers are an approximation of cut points that are not known, so this is `monker_plo`'s floor; Monker's may differ, by an amount this cannot say.
- **More spots**: four turns, three of them of one proxy spot. The spread between them (1.4% to 3.6%) says the floor is a property of the spot, not of the layout alone.
- **A finer layout that is cheap**: a sampled flop's store grows with the rows, and the hold'em histogram k-means that beat moments at equal counts (`docs/roadmap.md`, M8e) has no PLO form yet.

## Re-solving below a bucketed street, measured on exact turns (2026-12-06)

The floor above is what `monker_plo` costs with every street below the flop bucketed.
The question here is what is left when the later streets are solved again exactly, against the ranges the bucketed strategy sends there - a bucketed flop whose turns and rivers are re-solved exactly, say when a user opens one.
A flop has no exact solution to rate that against, so it is measured one street down on the same four exact turns: the turn is the bucketed street and its rivers are the re-solved ones.

### How it is measured

- **The re-solve**: `CfrSolver::freeze_rows` holds a decision node at a given strategy - it plays those rows on every iteration and learns nothing - and `bucket_probe --resolve M` freezes the tied solve's average strategy on every turn decision and runs M iterations of plain CFR below it.
  That solves every river at once against the reach the frozen turn sends it: every river re-solved with the ranges taken as given, the unsafe re-solve (no gadget, nothing bounding what an opponent's hand may earn by arriving with a range the turn did not send).
  The exact best response then rates the whole, bucketed turn above and exact rivers below.
- **Two controls** split what is left by cause.
  `--resolve-from exact` freezes the exact solve's turn instead, so what remains is what re-solving with the ranges taken as given costs by itself.
  And a tied solve with the river per class (`--turn 30 --river c`, near-lossless; the floor table's "turn buckets alone") is a turn bucketed in the knowledge that its rivers will be played near-exactly; frozen and re-solved, it says how much of the gap is the turn having been chosen against bucketed rivers.
- The tied solves are the floor test's, reproduced to the same numbers at 200 iterations on the exact solve's DCFR schedule. Every re-solve ran 300 iterations, rated every 50, and flattens by 150 to 200.
  Twenty threads a turn, pinned to one socket, two turns at a time; the worker took no job during the runs.
- `tests/test_plo_turn.cpp` holds the instrument: a solve with every node frozen is the blueprint whatever is run, a frozen node returns its rows as given from both accessors, a re-solve is bitwise equal at 1 and 8 threads and conserves chips, and `freeze_rows` refuses a call after the first iteration, a row of the wrong width and QRE.
  With no rows frozen the solver is bit for bit what it was.

### What it measured

Percent of the pot at the last point (200 tied iterations, 300 re-solve iterations; the 2s turn's "turn buckets alone" is 1.79% at 300 in the floor table); `monker_plo` is 30 levels x 4 tiers on the turn and 30 levels on the river:

| turn | `monker_plo`, tied | its turn frozen, rivers re-solved | exact turn frozen, rivers re-solved | turn buckets alone, tied | that turn frozen, rivers re-solved | exact solve |
|---|---|---|---|---|---|---|
| 2s | 3.52 | **2.75** | 0.039 | 1.82 | 1.91 | 0.099 |
| 7h | 3.63 | **2.39** | 0.058 | | | 0.095 |
| Kd | 2.30 | **1.66** | 0.129 | | | 0.094 |
| default turn | 1.37 | **0.78** | 0.032 | 0.66 | 0.64 | 0.097 |

The re-solve curves (`monker_plo`'s turn frozen), percent of the pot:

| turn | 50 | 100 | 150 | 200 | 300 |
|---|---|---|---|---|---|
| 2s | 3.04 | 2.82 | 2.77 | 2.76 | 2.75 |
| 7h | 2.54 | 2.44 | 2.40 | 2.39 | 2.39 |
| Kd | 1.92 | 1.74 | 1.69 | 1.67 | 1.66 |
| default turn | 0.98 | 0.83 | 0.80 | 0.79 | 0.78 |

Root EVs sum to the pot at every point (the 2s turn re-solved: 358.62 + 391.38 = 750).

What that says:

- **Re-solving the rivers exactly gives back 22% to 43% of the floor, not most of it**: 3.52% to 2.75% on the blank, 3.63% to 2.39% on the straight card, 2.30% to 1.66% on the paired board, 1.37% to 0.78% on the default turn.
  The river's buckets alone cost 2.43% and 0.81% on the 2s and default turns (the floor table), and re-solving them removes less than that (0.77 and 0.59 points), because the turn above them stays where it was.
- **The re-solve itself costs almost nothing when the strategy above it is right.** The exact turn frozen, with its rivers re-solved from scratch against the ranges it sends them, ends at 0.039%, 0.058% and 0.032% of the pot on the 2s, 7h and default turns, below the exact solves' own 0.1% since its rivers get 300 more iterations, and at 0.129% on the paired Kd turn, 0.035 points above its exact solve and still falling (0.146% at 200).
  So the blind spot of taking the ranges as given, which a safe re-solve's gadget exists to close, does not show up on these spots when the frozen street is near equilibrium.
- **What remains is the bucketed turn, in two parts.** Its own buckets: a turn bucketed knowing the rivers would be near-exact, frozen and re-solved, keeps about what its tied solve had (1.82% to 1.91% on the 2s turn, 0.66% to 0.64% on the default turn). And having been chosen against the bucketed rivers' values: `monker_plo`'s turn keeps 0.84 points more than that on the 2s turn and 0.14 points more on the default turn.
  The frozen turn bets, checks and calls in the proportions that were right against the rivers the buckets played, and the re-solved rivers do not play those.
- **So for a flop, one street up (an estimate, not a measurement):** a `monker_plo` flop whose turns and rivers are re-solved exactly would keep its flop buckets' own cost and the cost of a flop chosen against bucketed turns - on these turns those two together were 2.75 of the 3.52 points and 0.78 of the 1.37.
  The 1% to 2% guessed before this measurement is optimistic for the proxy spot; something nearer 2% to 3% is what the turns suggest, with the flop's own buckets unmeasured.
  The lever the controls point at is the blueprint's later streets rather than the re-solve: a flop solved against near-exact turns and rivers would keep only its own buckets' cost, and near-exact later streets are what a flop's store cannot hold (Monker's classes are 29 million rows on one turn).

### What this did not do

- **A safe re-solve** (a gadget at the root of each re-solved street bounding the opponent's values by the blueprint's). The exact-turn control says the unsafe one loses next to nothing when the frozen street is good (0.035 points at most, on the Kd turn); whether a gadget would keep the re-solved rivers from following a bad frozen turn's ranges is not measured, and it can only bound the result by the blueprint's, which is worse.
- **A re-solve of the turn itself**: the frozen street here is the turn and only the rivers move. On a flop the re-solved street would be the turn and the river together, which is the exact turn solve the worker already runs, fed the flop's ranges.
- **The flop**: everything above is one street down, on four turns, three of them of one proxy spot.

## A flop solved to its floor, timed (2026-12-06)

"What it would take to reach ten minutes" above extrapolated the proxy spot's curve past 280M deals, and "The abstraction's floor" estimated `monker_plo`'s flop floor at roughly 3% of the pot from turns.
This section measures both on the flop itself.
The proxy spot was solved to six billion deals twice, once on `monker_plo` and once on a layout with four times its rows, each rated by the exact best response along the way; a second flop, `Qs 7d 2c`, was then solved the same way on both layouts to three billion.

### How it is measured

- **One solve, in segments.** The sampled core resumes its own checkpoint and `budget.iterations` is a total, so a solve run to one deal mark, then to the next, is one uninterrupted solve: resume is bitwise at a batch boundary and every mark is a multiple of the batch (`engine/CLAUDE.md`, checkpoint / resume). After each segment the checkpoint is copied aside.
- **Rated afterwards.** Each copy is resumed with `budget.iterations` equal to its own count, which iterates nothing and runs one exact best response ("measured on re-export"), so the solve never waits on a 27-minute measurement. It is the number `measure_at_seconds` would have printed: the proxy spot's 26.9M mark rated 29.894% of the pot, the earlier run's 29.8943% at the same deals.
- **Solver time is the engine's own** ("iters/s over X s in the solver"), summed over the segments. It leaves out loading and saving the checkpoint (0.6 GB on `monker_plo`, 2.5 GB on the fine layout), the export and the sampled EV pass, which one uninterrupted solve would not repeat.
- **The earlier run's points stand.** 51.6M, 97.1M and 280M deals are the same deals (seed 1, 20 lanes, batch 4096), so their ratings (20.1%, 13.5%, 8.5%) are used as measured, placed at this run's rate.
- **Two solves at once, one per socket** (CPUs 0-19 and 20-39, twenty threads each, as the worker's slots are pinned). A solve on the other socket costs about 3% of the rate and a best response there about 1%. The worker took no job during the runs.
- The chance-node change below landed before these runs, and every segment but `monker_plo`'s first (26.9M deals, on the build before it) ran on it, in a build that also carried the row memo ruled out below; that memo deals the same deals to the same bits (sampled EVs 362.841 / 387.159 on all three builds of the A/B) and no faster, so the times stand for the engine as committed.

### The layouts

| layout | flop | turn | river | cells on the proxy spot | checkpoint | memory while solving | with the best response |
|---|---|---|---|---|---|---|---|
| `monker_plo` | 30 levels x 4 tiers | 30 x 4 | 30 levels | 79,136,160 | 0.63 GB | 2.4 GB | 5.4 GB |
| fine (`method: "levels"`, 120 / 120 / 120, `tiers: 4`) | 120 x 4 | 120 x 4 | 120 | 316,544,640 | 2.53 GB | 6.0 GB | 7.8 GB |

The fine layout is the floor test's "120x4 / 120" on the turn and river (3.51% to 2.16% on the 2s turn, 1.37% to 0.74% on the default turn), with the flop refined the same way.

### What it measured

**The proxy spot** (`configs/plo_flop_srp.json`, `Kh 9h 4c`), percent of the pot, solver minutes on one socket's twenty threads:

| deals | `monker_plo` minutes | `monker_plo` | fine minutes | fine |
|---|---|---|---|---|
| 26.9M | 1.0 | 29.89 | 0.9 | 42.62 |
| 51.6M | 1.9 | 20.10 | | |
| 97.1M | 3.5 | 13.54 | 3.6 | 21.73 |
| 280M | 10.2 | 8.51 | 10.5 | 11.05 |
| 500M | 18.4 | 7.30 | 19.0 | 8.14 |
| 1B | 37.0 | 6.42 | 38.8 | 6.24 |
| 2B | 74.6 | 5.98 | 78.4 | 5.20 |
| 3B | 112.4 | 5.86 | 118.3 | 4.81 |
| 4.5B | 169.6 | 5.84 | 178.3 | 4.50 |
| 6B | 227.2 | 6.06 | 238.3 | 4.32 |

Rates: `monker_plo` 434k to 462k deals a second, falling slowly as the run went on; the fine layout 416k to 481k. Root EVs sum to the 750-chip pot at every mark (`monker_plo` at 6B: 350.97 + 399.03 by the sampled pass).

**A second flop**, `Qs 7d 2c`, rainbow and dry where the proxy flop is two-tone, on the same ranges, tree, pot and settings (`configs/plo_flop_srp.json` with the board changed), to three billion deals:

| deals | `monker_plo` minutes | `monker_plo` | fine minutes | fine |
|---|---|---|---|---|
| 97.1M | 3.6 | 13.91 | 3.7 | 22.73 |
| 500M | 19.4 | 6.86 | 20.0 | 7.88 |
| 1.5B | 58.9 | 5.46 | 62.0 | 5.01 |
| 3B | 118.8 | 5.11 | 125.0 | 4.18 |

Rates: `monker_plo` 445k falling to 418k deals a second, the fine layout 437k falling to 397k. Root EVs sum to the pot at 3B deals (305.06 + 444.94 on `monker_plo`, 308.11 + 441.89 on the fine layout, by the sampled pass), and the memory is the proxy flop's (2.4 GB and 6.0 GB peak while solving).

What that says:

- **`monker_plo` reaches its floor on the proxy flop in about 75 minutes of one socket, and the floor is about 6% of the pot, not 3%.** It is within a tenth of it at 1B deals (6.42%, 37 minutes) and on it from 2B to 3B (5.98% and 5.86%, 75 and 112 minutes); 4.5B and 6B deals (5.84%, 6.06%) buy nothing more, and the last point is above the one before, which is the curve's sampling noise (`engine/CLAUDE.md`: a sampled solve's exploitability is not monotone).
  The turns' tied solves (2.3% to 3.6%) were the turn and river buckets alone on checked-through turns; the rest is what that estimate left out - the flop's own buckets, and the turns reached after a flop bet.
- **So the extrapolated rows of "What it would take to reach ten minutes" do not happen on these buckets**: 5% of the pot is not reached in six billion deals, where the slope had put it at 0.94 billion.
- **Four times the rows is worse for the first half hour and better after it, and lowers the floor**: 11.05% against 8.51% at ten minutes, level at about 38 minutes (6.24% against 6.42% at 1B deals), and ahead from there: 5.20% at 2B deals (78 minutes), 4.81% at 3B, 4.50% at 4.5B and 4.32% at 6B (four hours), still falling where `monker_plo` had stopped.
  Fitted the same way (floor + a x deals^-b, from 97M deals on), the fine layout's floor is near 3.8% and `monker_plo`'s near 5.8% - extrapolations, not measurements.
  It costs 2.5 times the memory (6.0 GB against 2.4 GB while solving, 2.53 GB of checkpoint against 0.63) and about 5% of the rate, and it is the first lever measured here that moves the floor rather than the time to it.
- **The second flop says the same at different numbers, so the floor is the board's as well as the layout's.** `monker_plo` is lower on `Qs 7d 2c` - 5.11% at three billion deals against the proxy flop's 5.86%, still falling a little at two hours, a fitted floor near 4.7% from four points - and the fine layout again trails early (22.7% against 13.9% at 97M deals, 7.9% against 6.9% at 500M), passes it between 500M and 1.5B deals (20 and 60 minutes; 5.01% against 5.46% at 1.5B), and ends a point lower at three billion deals and two hours, 4.18% against 5.11%, with a fitted floor near 3.2%.
  On both flops four times the rows is about a point lower at three billion deals (4.81% against 5.86%, 4.18% against 5.11%).

### Rate, and what bought it

- **A chance node's child by index, 7 to 9% more deals a second** (the one engine change here). A sampled walk found a chance node's child by scanning up to 49 children for the dealt card, each child on its own cache line, at every chance node of every walk. The betting tree lays a chance node's children out one per undealt card in ascending card order, so the child's index is the count of undealt cards below the dealt one (`chance_child` in `src/solver/sampled_cfr.cpp`): one read. On the same 20.5M-deal solve, alternated twice on socket B with a best response on socket A: 457.7k and 459.5k deals a second before, 490.7k and 500.1k after, sampled EVs identical to the last digit (362.841 / 387.159); the engine suite, the sampled digests included, is unchanged.
- **Where the rest goes** (xperf, one socket): `traverse_pinned` is about 61% of the solve's CPU - one row read per node from a store that does not fit in cache, latency-bound - and the lane-log fold about 22%; the deal and the showdown are small.
- **The whole machine is 1.35 times a socket, on both layouts** (the committed build, a 120-second solve from scratch with nothing else running): `monker_plo` 498k deals a second on twenty threads and twenty lanes pinned to one socket and 671k on forty threads and forty lanes across both; the fine layout 485k and 657k, at 4.0 GB and 4.1 GB that early in the solve. That is the 1.34 times measured before the chance-node change, so the change sped both alike and the second socket still adds a third, not a double, which fits a walk bound by reads from a store that does not fit in cache: a second socket adds reads across the socket link as well as cores. A flop given the whole machine would reach a deal count in three quarters of the time (`monker_plo`'s floor on the proxy flop in under an hour rather than 75 minutes) and take both of the worker's slots.
- **A short run from scratch overstates the long-run rate**: the store fills and the reads miss more as a run goes on. The A/B above is 490k to 500k at 20.5M deals; the long runs held 434k to 462k with a solve on the other socket.

### Ruled out, each by a measurement

- **The batch**, which "What it would take to reach ten minutes" named: at 26.9M deals, batch 4096, 1024 and 256 rate 29.89%, 29.69% and 29.63% of the pot, so more regret-matching steps buy nothing measurable on a pinned PLO flop, where batch 4096 is already 6,575 steps by then; the smaller batches dealt no faster (458k at 1024, 415k at 256 on the build before the chance-node change). Pinned-hero regrets are frozen per batch like the vectorized hero's, but the vectorized hero's 42x from a small batch (M8f) came from very few steps over very few deals, which this is not.
- **A memo of the hero's storage row per street** in each lane, looked up once per street rather than once per node: 492.7k and 493.6k deals a second against 490.7k and 500.1k without it. Reverted.

### What this did not do

- **A whole-machine solve to its floor**: only its rate was measured (above). Forty lanes deal a different sequence from twenty, so their curve is a statistically equal one, not the one measured here, and it was not rated.
- **A finer layout than four times `monker_plo`**: the trend says more rows lower the floor further at more memory and a later crossover, and this machine has the memory (a layout sixteen times `monker_plo` would be about 10 GB of store), but it is not measured.
- **A seed spread**: every number here is seed 1, and the 6B point's rise says the plateau's last digit is noise.
- **Suit symmetry on the runouts and depth-limiting**, the two levers left from "What it would take to reach ten minutes".

## Time to the floor: a compact walk, and pruning ruled out (2026-12-07)

"A flop solved to its floor, timed" found where `monker_plo`'s floor is on the proxy flop (about 6% of the pot) and that the layout and the board set it, not the engine.
This pass is about the time to get there, with the floor left where it is, two ways: read less memory at each node of the walk, and walk fewer nodes per deal.
The first landed: the pinned walk reads its own 24-byte copy of the tree, 12% more deals a second with every number bit for bit the same.
The second, negative-regret pruning (Pluribus's), deals 1.4 to 3.3 times as fast and was behind at equal solver time at every setting rated, about a quarter slower to the same accuracy at its best, so it was taken out again.

### How it is measured

- **The proxy spot as before** (`configs/plo_flop_srp.json`, `monker_plo`, seed 1, twenty lanes, batch 4096), solved in segments to deal marks on socket A (CPUs 0-19, twenty threads), each mark's checkpoint rated afterwards by the exact best response on socket B, as in "A flop solved to its floor, timed". Solver time is the engine's own, summed over the segments.
- **The unpruned curve is the floor run's.** The compact walk changes no bit, so a mark's rating is the floor run's rating at the same deals; only its time axis was taken again, on the compact walk's build, to 1B deals.
- **"At equal time" is read off that curve**: its deals at a pruned solve's solver time from the measured segment rates, its rating on the log-log line between the two marks around them. Those are interpolations; the marks are measurements.
- Every solve ran with a best response on the other socket, as the floor runs did; the engine's own build and test suite also ran on socket B, pinned there, during some segments, which costs the other socket a few percent. The worker took no job during the runs.

### The compact walk (landed)

The pinned hero's walk read the shared tree's 136-byte `Node` at every node it visited, and at a decision also the per-decision store-offset and map-index arrays: on the proxy flop 2.8M nodes and 1.1M decisions, none of it cache-resident, read on a walk that is bound by its reads (61% of the solve's CPU, "Rate, and what bought it").
It now reads one 24-byte `WalkNode` (`src/solver/sampled_cfr.hpp`) carrying the node's kind, actor and child range, where its storage rows start, which hand-to-row map it reads, and for a chance node the board its child index is a popcount of; the chance-node layout is checked once at construction, with the scan kept for any other. Terminals still read the full `Node`.

- **Measured**: on the same 20.5M-deal solve, alternated twice on socket A with a best response on socket B, 491.6k and 485.5k deals a second before, 543.1k and 549.0k after (12% more), sampled EVs identical to the last digit (362.841 / 387.159).
- **Bit for bit**: four digests of the pinned walk (Leduc, the hold'em flop, a bucketed PLO flop, and Leduc pruned) were recorded on the walk before the change and are unchanged by it (`tests/test_sampled_digest.cpp`, "the pinned hero's walk"; the pruned one left with pruning).
- **On the proxy flop**, unpruned on the compact walk's build: 0.85, 3.2, 9.4, 16.9 and 33.8 minutes at 26.9M, 97.1M, 280M, 500M and 1B deals, against 1.0, 3.5, 10.2, 18.4 and 37.0 on the floor run's build. The long run gains less than the short A/B (the 1B mark in 9% less time, where the A/B dealt 12% faster): a short run from scratch overstates the long-run rate ("Rate, and what bought it"), and parts of this one shared the machine with the engine's build and tests.
  The floor run's 6.0% at 2B deals (75 minutes) is therefore about 68 minutes of one socket now, by that factor - an estimate, not a run to 2B.

### Pruning (measured, taken out)

What was built, on the pinned walk only: on a pruning iteration - a coin per iteration with probability `p`, drawn from a counter keyed on the iteration alone, so every thread and lane agrees - the hero does not walk an action whose regret is below a negative cut.
Such an action has probability zero, so the node's value is unchanged; what is skipped is its subtree.
On the other iterations it is walked and every update below it is multiplied by 1 / (1 - p), the **lift**, so each update's expectation is the unpruned walk's.
Without the lift the average strategy leans toward the other seat's weaker iterates (an action is cut exactly when that seat's play below it is strong) and Leduc's exploitability grew with iterations (0.128 -> 0.133 -> 0.170 at 0.1M / 0.8M / 3.2M iterations); with it every cut converged on Leduc, and every solve stayed bitwise identical across thread counts.

Two cuts were tried:

- **A number of pots** at the node, scaled by the iteration and the opponents' reach: the first one built, and the closer copy of Pluribus's fixed threshold. It ignores that regret noise grows like the square root of the iterations, so on rows visited millions of times it cut actions an equilibrium mixes.
- **A ratio of the row's own positive regret** (an action is cut when its regret is below -ratio x the row's summed positive regret): scale-free, so an action is cut only when the row's own measure says it is dominated.

The proxy flop, unpruned against four rated settings (minutes of one socket; "unpruned then" is the unpruned curve at the pruned solve's time):

| cut | p | deals a second at 97M deals | to 280M | rated | unpruned then | to 1B | rated | unpruned then |
|---|---|---|---|---|---|---|---|---|
| none | | 1.00x | 9.4 | 8.51 | | 33.8 | 6.42 | |
| 10 pots | 0.95 | 2.85x | 3.0 | 25.44 | 14.2 | 10.2 | 13.79 | 8.3 |
| ratio 3 | 0.8 | 1.71x | 5.1 | 12.73 | 11.1 | 16.9 | 7.88 | 7.3 |
| ratio 10 | 0.8 | 1.49x | 6.0 | 11.54 | 10.3 | 19.5 | 7.59 | 7.1 |

Timed and not rated (deals a second at 97M deals, against unpruned): ratio 1 at 0.8 2.03x, ratio 10 at 0.95 1.63x, ratio 30 at 0.8 1.36x, and 10 pots at 0.8 2.2x (on the build before the compact walk, against that build's unpruned time).
The 10-pot rows are two solves that deal the same bits, rated on the build before the compact walk and timed on the compact walk's.

What that says:

- **The speed is real and grows as the regrets settle** (ratio 3: 1.71x the deals a second at 97M deals, 1.84x at 280M and 2.0x at 1B), **and a pruned deal is worth less than an unpruned one.** Read off the unpruned curve, ratio 10's 1B deals rate what about 0.43B unpruned deals do, and ratio 3's what about 0.37B do (0.14B and 0.11B for their 280M). Multiplied out, both cuts make about three quarters of the unpruned solve's progress a second, at both marks: **a quarter slower to the same accuracy.**
- **The reading** (not a measurement): below an action the hero has stopped playing, the other seat's strategy trains only on the full iterations - a fifth of them at p = 0.8, a twentieth at 0.95 - so it learns from that many fewer deals. The lift keeps the expectation right and leaves the noise of the fewer samples, and a best response deviates into exactly those lines. Pluribus pruned a blueprint nobody graded by exploitability, and searched its postflop play in real time.
- **The pot-based cut was far worse**: 25.4% of the pot at 280M deals and 13.8% at 1B, where the unpruned solve is at 14.2% and 8.3% at the same times.
- **Leduc did not predict the flop.** There every ratio cut cost little per iteration (ratio 10 at 0.8: 0.138 -> 0.054 -> 0.021 at 0.1M / 0.8M / 3.2M iterations, against 0.120 -> 0.048 -> 0.020 unpruned), which is why the flop runs were made at all.
- **It is out of the engine.** The commits that built it stay in the history - `065e7ac` (the walk and the pot cut), `318af70` (the lift), `2208493` (the ratio cut) - and the one after them takes it out, keeping the compact walk. Start from `2208493` to try a different schedule; the table above is what it has to beat.

### Ruled out on the way

- **Prefetching the rows the walk reads next** (every child's row at the hero's own node, so their misses overlap, and the drawn child's at the other seat's): 541k and 546k deals a second without, 547k and 561k with, on the same 20.5M-deal A/B - 1% and 3%, inside the A/B's spread. One walk's reads are a dependent chain (node, then its map entry, then its row), and the siblings a hero node prefetches are read only after the first one's subtree has been walked. Reverted.

### What this did not do

- **A pruned solve to the floor.** The rated marks stop at 1B deals; at 280M and at 1B both ratio cuts made the same three quarters of the unpruned progress a second, and nothing in that says the curves cross later.
- **Another pruning schedule**: starting late (Pluribus pruned from 200 minutes on), pruning only some streets, or a probability that falls as the solve goes on. The cost per pruned deal did not shrink from 280M to 1B deals, which a late start would not change; the rest are untried.
- **Overlapping the store reads of several walks** (two or more deals in flight on one thread, the one way left to hide the walk's read latency): a restructuring of the walk, not tried.
- **The whole machine**, still the largest lever for the time to the floor: forty threads on forty lanes deal 1.35 times what one socket does ("Rate, and what bought it"), at the cost of both worker slots.

## A flop's way to a browser (2026-12-07)

`/solver` queues a PLO flop, the htsolver worker solves it on the sampled core and publishes its flop, `api/plo` serves it and `/plo` walks it; a turn or a river is published the first time somebody deals its card.
The engine did not change in this pass.
"Time to the floor" put the proxy spot (two sizes a street with leads, a pot raise, an SPR of about 13) at 6.4% of the pot after one billion deals and 33.8 minutes of one socket, about 6% being the layout's floor; half an hour was judged an acceptable wait for a flop, so the worker solves to that point.

### The choice: publish the flop, and a street when it is dealt

A turn is published whole when it is solved ("The turn's way to a browser"). A flop cannot be: the proxy tree has 1,072,228 decisions and the page's default flop 393,676, where the default turn has 1,590. At the turn's rate of reading (1,590 decisions in 130 s) and its size per decision (27.4 MB for the 1,590), all of them would be about a day of reading and about 18 GB of documents - estimates from the turn's numbers, not measured - for a tree whose reader opens a handful of streets.

So the flop is published at solve time, and the rest on request:

- **At Done** the worker publishes the flop's own decisions, uploads the artifact beside them (`plosolutions/{job_id}/artifact.hta`) and keeps its copy under the disk budget the hold'em artifacts use.
- **A decision on a street nobody has dealt** is a `202 {pending, street, retry_after_ms}` from `api/plo`, which puts `{kind: "plo", job_id, flop_actions, turn_card, turn_actions, river_card}` on `noderequests-htsolver`, at most once per street per five minutes.
- **The worker reads that one street** through `engine spot --batch`, uploads its documents and, last of all, `block.json` beside the street's first decision: `{decisions}`, or `{error}` for a street it could not publish, which the API then answers as a 400 with that reason. A worker that does not hold the artifact fetches it from storage; a sampled flop is half an hour to solve again and a few hundred megabytes to download, which is the reverse of a hold'em river's trade.
- **Nothing made up becomes worker work**: before queueing, the API checks the line against the documents already published - the action that closes a street must be one the previous decision offers and must end the street there (`next_street`), the card must not be on the board, and a river behind a turn that is not up asks for the turn first.
- **The page asks again** every `retry_after_ms` (two seconds), never while its tab is hidden, and after three minutes stops with an "Ask again" button.

### Decisions taken on the way

- **A flop is solved to a number of deals, not to an accuracy**: `HT_PLO_FLOP_DEALS` (one billion) or `HT_PLO_FLOP_MAX_SECONDS` (2,700), whichever comes first, on the configuration "Time to the floor" timed (pinned hero, external sampling, `monker_plo`, the bucketed export). The exact best response that grades a flop costs about 26 minutes on twenty threads, more than the solve, so none runs and no accuracy is promised: the pending card shows elapsed time only, the capabilities response gives the flop `deals`, `maxSeconds`, `core` and `abstraction` where a turn gives a target, and the list row's `sampled` object says how many deals ran and why it stopped.
- **No EVs.** A bucketed export keeps a strategy per bucket and no value per hand, so `engine spot` writes `ev: null` and lists a strategy's hands by how often they take the action; `/plo` drops the EV columns rather than printing zeros.
- **OOP's lead on the turn and the river is a box of its own** on the form (the engine's `donks`); an empty box sends none, and OOP then checks to the bettor. `preflop_aggressor: "none"` makes OOP's flop bet an ordinary bet.
- **The form's defaults are the sizes the time was measured on** - a third and three quarters of the pot on the flop, half and pot with the same leads on the turn and the river, a pot raise - over the pot and stack the turn and river forms already used (2000 and 8000 chips, an SPR of 4) and every hand for both seats.
- **A draft whose street the capabilities switch off falls back to the quickest street that is on** (river, then turn, then flop), never to the first the API lists, which since this pass is the flop.

### What it measured

The `/solver` form's default flop, through the worker's own code with the real engine and an in-memory store (2026-12-07): `Kh 9h 4c`, every hand for both seats, a 20bb pot with 80bb behind (2000 and 8000 chips, an SPR of 4), the default sizes. Twenty threads pinned to one socket, as a worker slot runs, with the queue idle.

| | |
|---|---|
| Tree | 393,676 decisions; 27,345,120 storage cells under `monker_plo` |
| Solve | one billion deals in 1,354 s (22.6 minutes), 739k deals a second; stopped by its deal budget |
| Whole job | 1,410 s, from claim to Done |
| Memory | 2.91 GB of commit at the peak, 2.68 GB resident (1.99 GB at the end of the solve loop) |
| Engine's memory estimate | 0.97 GB: a third of the peak, see below (1.89 GB since "The sampled flop's memory estimate") |
| Root EVs | 901.36 and 1,098.64, which sum to the 2,000-chip pot |
| Artifact | 0.67 GB |
| The flop at Done | 10 decisions read in 5.9 s, 40 documents, 133 KB gzipped |
| A street on request | the turn after a checked flop (`2s`): 10 decisions in 5.8 s; a river below it (`7d`): 10 in 5.7 s; about 140 KB each |

The upload times are not measured: the store was in memory, so the artifact's upload to storage at Done (0.67 GB) is still to be timed on the server.
The deep proxy spot is a larger tree (1,072,228 decisions at an SPR of about 13) and deals slower: one billion deals in 33.8 minutes ("Time to the floor").
Reading one street of ten decisions from the proxy spot's 641 MB artifact with eight readers took 5.4 to 5.8 s, the same as the default's, so the page says about ten seconds with the upload and the poll.

**The engine's memory estimate was below the measured peak on this flop** (0.97 GB against 2.91 GB of commit). It was harmless under the worker's PLO limit (`HT_PLO_MEMORY_LIMIT_GB`, tens of gigabytes), but an estimate below reality is not a ceiling; the same day it was accounted for and fixed, and the peak came down with it ("The sampled flop's memory estimate", next). The proxy spot's estimate (11.52 GB) includes the exact best response's tables, which this solve does not build.

### What this did not do

- **A running accuracy for a flop.** It needs the exact best response, which costs more than the solve.
- **A flop's turns published ahead of the first deal**, which would trade storage and worker time for the ten-second wait on the streets most often dealt.
- **A MonkerSolver comparison on a flop.**
- **The upload of a flop's artifact to storage**, timed on the server.
- **Deleting a solve**: its documents and its artifact stay under `plosolutions/` with the job row, as every PLO solve's do.

## The sampled flop's memory estimate (2026-12-07)

The engine estimated 0.97 GB for the page's default flop, which peaked at 2.90 GB of commit, and 1.30 GB for the proxy spot, which peaked at 2.43 GB.
Both now estimate 1.89 GB, above peaks that came down to 1.86 and 1.90 GB.

### Where the gap was

Both spots were run with temporary probes reading the process's commit at each phase: 20 million deals on twenty threads, `best_response: false`, the bucketed export, the queue idle.
The peak at 20 million deals is the peak at a billion: on the default flop it was 2.90 GB here and 2.91 GB in the worker's billion-deal job.
Four things were left out of the estimate, and none was small:

| (MB, as the engine prints them) | default flop | proxy spot |
|---|---|---|
| The abstraction's hand -> row maps: a u16 and a validity byte per board and hand, 1,226 boards | 743 | 342 |
| The sampled core's arrays beside the store: the layout, the per-decision offsets and rows, the frozen-row slots, the pinned walk's tree, the fold shards' map | 71 | 194 |
| Each pinned lane's block index, which only the sparse deltas read | 30 | 82 |
| The fit pass's scratch while it clusters, one board per worker | 93 | |
| The export over the solve's plateau: the bucket map built whole in memory and grown by doubling, the node table's 80 bytes a node, the index copied into bytes | 1,058 | 479 |

The first three are resident for the whole solve.
The export's share is what set the peak on both spots, and on the default flop the bucket map alone did it: 0.49 GB of bytes, which raised commit by 1.03 GB at the moment the vector last grew.
The maps were also allocated by the estimator itself, which runs `InfosetIndexer::plan` to size the store: a 743 MB transient before anything was solved.

### What changed

- **Counted, each from the allocation's own arithmetic.** `InfosetIndexer::fitted_bytes` and `SampledCfrSolver::index_bytes` are a new `index` term in the estimate's line. `InfosetIndexer::fit_workspace_bytes`, with the game's own share through `DealGame::abstraction_feature_bytes`, goes in the workspace term as the larger of it and the best response's arenas, because the fit runs in the constructor and is done before any arena is checked out. `bucketed_export_bytes` replaces the export term's old guess.
- **Removed rather than counted.** `plan()` no longer allocates the maps; `fit()` does, at exactly the size `fitted_bytes` counts. The export writes every section except the blobs through one 1 MB buffer, and reserves its rows, blob and index buffers once. A pinned lane no longer allocates the block index.
- **The files are byte for byte the same.** The node table, the dictionaries, the bucket map, every blob and the index hashed identical before and after on both spots; only the metadata's timings and memory figures moved.
- `tests/test_plo_flop.cpp` holds the arithmetic to the allocations: the maps' capacity after `fit()`, a planned indexer's `fitted_bytes` equal to the fitted one's, and each term equal to the function that sizes it.

### What it measured

| | default flop | proxy spot |
|---|---|---|
| Estimate, before and after | 968 -> 1,934 MB | 1,329 -> 1,939 MB |
| Peak commit, before and after | 2,900 -> 1,862 MB | 2,426 -> 1,903 MB |
| Where the peak is now | the fit pass, in the solver's constructor | the export |
| Estimate over the peak | 72 MB (3.9%) | 35 MB (1.8%) |

Ruled out: the freed nodes of `plan()`'s group registry (an `unordered_map`, a heap block per group) as a share of the peak. It was replaced by one open-addressing table and both peaks moved by under a megabyte, so the map stayed.

Not counted yet: about 30 to 40 MB of the solve's plateau (12 MB of it the game's, on the proxy spot, against what `auxiliary_bytes` reports; the rest the solver's).
Today that sits inside the margin, which is mostly the fit term: that scratch is gone before the solve starts, so the margin is not a property of the estimate.
It is under 2% of either total, but it grows with the tree, and a larger flop could put the estimate under its peak again.

## EVs for a sampled flop, and deals that follow the tree (2026-12-08)

A flop solved on the sampled core now carries an EV for every bucket and action, `/plo` shows them, and the worker asks for deals in proportion to the tree instead of a billion for every flop.
The page's default flop was rated exactly for the first time on the way, and a second tree (pot or check at SPR 4, the one set up for a MonkerSolver comparison) beside it.

### What the EV is

`algorithm.sampled.row_ev` (pinned hero only) keeps, for every storage row the hero walks, the sum of the node's value and the sum of the weight it arrived with.
The actions' values are not stored: a regret entry is `value(action) - value(node)` folded at the same weight, and a regret sum is never floored or rescaled on this core, so `EV(row, action) = (value sum + regret sum(action)) / weight sum`.
It observes and does not steer - regrets and strategy sums are bitwise what they are without it, at any thread count and across a checkpoint.

The number is the value of taking the action and then playing as the solve was playing, averaged over the solve's iterations and over the hands that share the row.
Two things follow, and the page says the first:

- **Hands in one bucket print one EV.** Aces with no draw and top pair with a weak kicker share a row on `Kh 9h 4c` and read the same 7.19bb.
- **It is not the per-hand export's EV.** That pass values the final average strategy. The two agree where the actor's own strategy goes (within 0.6% of the pot on average and 2% at worst, on the cells both seats reach at least 5% of the time; `tests/test_row_ev.cpp`), and differ off that path, where the exact pass plays an average strategy nothing has trained. The seat EVs differ a little for the same reason: the SPR 4 tree's root reads 9.13 / 10.87 from the rows and 9.16 / 10.84 valued exactly.

The first form logged an entry per action and cost 15% of the deal rate (766k to 650k deals a second on the default flop). One entry per hero node visited, with the identity above, costs 8%:

| default flop, twenty threads on one socket, nothing else running | off | on |
|---|---|---|
| Deals a second (two runs each, 20.48M deals) | 778k, 783k | 717k, 719k |
| Estimate | 1.89 GB | 2.10 GB |
| Peak resident | 1.86 GB | 2.07 GB |
| Artifact | 670 MB | 820 MB |

A billion deals is 21.4 minutes of solving without and 23.2 with.

### What `engine spot` prints

A bucketed blob of kind 2 holds the row EVs and each row's share of the solve's weight (`artifact-format.md`); readers from before it see a bucketed blob and no EVs.

- **A hand's EV is printed once its row has 100 deals behind it**, and is null before: the mean of a handful of all-in pots is not a number to print to two decimals.
- **A seat's EV is the mean over every row a deal reached**, thin ones included, and needs 1,000 deals at the decision. Averaging only the rows thick enough to print is biased toward the hands that get there most: a river caller read 0.83bb that way at a decision worth about 7.
- **The seat not to act gets the pot minus the actor's EV**, since row EVs are the actor's alone.

How much of a range has an EV (share of the actor's range weight whose row cleared the floor):

| | flop and turn decisions | a river's first two decisions | deeper on a river |
|---|---|---|---|
| Default flop, 983M deals, checked to the river | 100% | 100% | 100% facing a bet and facing a raise |
| Default flop, 123M deals | 100% | 100% | 37% to 64% facing a bet |
| SPR 4 pot or check, 137M deals | 100% | 100%, and 90% after the flop bet is called | 98% facing a bet on a checked flop; none, and no seat EV, facing a river bet after bet-call, check-check (477 deals reached it) |

So EVs are everywhere a user will look first, and thin out on rivers behind unlikely lines, where the page falls back to listing hands by how often they take the action.

### The default flop, rated exactly

`Kh 9h 4c`, every hand, pot 2000 and 8000 behind, the page's default sizes: 393,676 decisions, 27,345,120 storage cells. Solved once in four segments from a checkpoint; each mark rated afterwards by the exact best response (22 to 37 minutes a mark on twenty threads).

| deals | deals a cell | exploitable, % of the pot | flop frequencies against the last mark: mean, worst | root: check / bet 33% / bet 75% |
|---|---|---|---|---|
| 122.88M | 4.5 | 4.67 | 1.49, 7.27 points | 57.0 / 29.9 / 13.1 |
| 245.76M | 9.0 | 3.55 | 0.85, 5.02 | 59.0 / 27.7 / 13.4 |
| 491.52M | 18.0 | 2.95 | 0.38, 2.54 | 60.7 / 25.2 / 14.1 |
| 983.04M | 36.0 | 2.63 | | 62.6 / 22.7 / 14.7 |

Two readings. The default flop sits lower than the proxy spot ever got (6.4% at a billion deals, a floor near 6%): the floor is the spot's as well as the layout's. And a billion deals is not excess here: the root's check frequency is still moving two points a doubling at the last mark, so the published flop is a strategy 2.6% of the pot from unexploitable whose frequencies have not finished settling. Root EVs are settled long before (9.10 / 10.90 at the first mark, 9.04 / 10.96 at the last).

### The SPR 4 tree, and deals per cell

`configs/plo_flop_spr4_pot.json`: 52,436 decisions, 3,423,840 cells, an eighth of the default flop.

| deals | deals a cell | exploitable, % of the pot |
|---|---|---|
| 16.4M | 4.8 | 5.64 |
| 32.8M | 9.6 | 3.97 |
| 65.5M | 19.1 | 2.98 |
| 131.1M | 38.3 | 2.43 |
| 262.1M | 76.6 | 2.11 |

Put beside the default flop's column of deals per cell, the two curves are within a point of each other at every mark and within a fifth of a point from 18 a cell on. A storage cell is a bucket's action at a decision, which is what the deals have to fill, and it is the measure on which trees eight times apart in size agree.

**So the worker asks for forty deals a cell** (`PLO_FLOP_DEALS_PER_CELL`, `Settings.plo_flop_deals_for`), which is what the default flop gets from a billion: never fewer than 20 million, never more than `HT_PLO_FLOP_DEALS`. The cell count is the engine's own, read off the dry run the worker already makes.

- The default flop, and anything larger, runs as before: a billion deals.
- The SPR 4 tree runs 136,953,856 deals: 71 s of solving and 85 s for the whole `engine solve` on a quiet socket, at 1.93M deals a second, where a billion would be 8.6 minutes. Its flop is within 0.6 points of the 262M solve's at every decision.
- What it costs is the last table of "What `engine spot` prints": fewer deals reach the rare rivers, so fewer of them have EVs.

That is the whole gain in time to a result from this pass, and it is for trees smaller than the default one. Nothing here made the default flop itself faster.

### Ruled out by a measurement

- **Weighting the average strategy by the square of the deal count** (DCFR's gamma of 2, regrets kept linear): on the SPR 4 tree, from the same seed, 5.64% / 4.14% / 3.20% at 16M / 33M / 66M deals against linear's 5.64% / 3.97% / 2.98%. Worse at every mark past the first; the option was taken back out.

### A config rule that cost a first run

A street's sizing block that has an `oop` or an `ip` key reads only those blocks. The first SPR 4 config put `donks` under `oop` beside street-level `bets`, which made turns and rivers nobody could bet: 28,925 nodes, "converged" in seconds, and every number from it was thrown away. The config now spells both seats on every street and says why.

### What this did not do

- **MonkerSolver's half of the comparison.** `plo-flop-vs-monker.md` has the tree, the settings to build it there and this solver's tables; nothing here can drive MonkerSolver's window.
- **A faster default flop.** Forty lanes across both sockets deal 1.35 times what one socket does ("A flop solved to its floor, timed"); the worker runs twenty lanes in one slot, and that is a deployment choice left alone.
- **An accuracy on each solve.** The exact best response is still 22 minutes and more for the default flop. The two curves above are what a flop's deals can be expected to buy, not a number a solve reports.
- **EVs for the seat not to act, per hand**, and EVs on a bucketed export from the vectorized hero.
- **A re-publish of flops solved before this.** They have no row EVs and `/plo` shows them as it did.

## A flop of three players (2026-12-10)

A recorded Pot-Limit Omaha hand that went to the flop three-handed is solved and read a decision at a time, as a heads-up one is.
The engine's part is the game; everything above it was a limit to widen (the monorepo `CLAUDE.md`, "A multiway Pot-Limit Omaha flop").

### What the game needed

`PloPostflopGame` was two seats in four places, and each has a rule now (`engine/CLAUDE.md`, "A Pot-Limit Omaha flop takes two to six seats", for what must stay true).

- **The deal.** Heads-up, seat 1 is drawn from its range conditioned on seat 0's four cards and the deal is weighted by the mass that conditioning divides out, by inclusion-exclusion over those cards. That does not extend: seat 2's mass is off eight dead cards, 162 terms a deal. Past two seats every seat is drawn from its own range and the whole deal is thrown back when two seats share a card (`sample_ev_deal_multiway`), which keeps exactly the product of the ranges over card-disjoint profiles and so needs no weight at all. The heads-up form is kept bit for bit.
- **The showdown.** A dealt showdown among N hands is `showdown_share`, hold'em's layered rule, over each hand's PLO strength. Side pots come with it, so three seats may have three stacks; heads-up PLO keeps its one-pot vectorized showdown and equal stacks.
- **The chance weight** counts four cards a seat.
- **What is absent.** `vectorized_terminals()` is false past two seats: no best response, no nashconv, no per-hand EV. Three or more seats on a turn or a river are refused at config validation, since those streets are the vectorized core's.

`kMaxPloSeats` is 6. Rejection is what a seat costs: three seats of 42% to 46% ranges keep most tries, and six seats of tight ranges that share their big cards keep few.

### How it is known to be right

There is no solver to compare a three-seat PLO flop with and no best response in the engine to rate one, so each new piece is checked the slow way (`tests/test_plo_multiway.cpp`):

- the deal's distribution against the product of three ranges over card-disjoint profiles, enumerated, on fifteen hands chosen to collide;
- four and six seats: every deal card-disjoint, every seat's hand from that seat's own range, and each dealt hand's strength the two-plus-three best;
- every showdown of every deal against the side-pot rule applied one chip at a time;
- **a three-seat flop small enough to enumerate** (fifteen named hands, a short stack that is all-in on a raise, betting on the flop only): the average strategy's value and each seat's best response computed over every deal with none of the game's own showdown code. The trained strategy's nashconv is under a quarter of the untrained one's, the sampled EVs are within 0.35 chips of the enumerated values, the three EVs sum to the pot, and one thread and eight agree bit for bit;
- `engine spot` on a three-seat bucketed flop with row EVs, read back as the worker reads it.

Two seats: `tests/test_sampled_digest.cpp` and `tests/test_plo_flop.cpp` did not move.

### The tree a hand is solved on

A four-card range makes every decision wide, and a third seat multiplies the decisions.
Sized by `dry-run` on a three-way single-raised pot (pot 10bb, 96.5bb behind, the stand-in ranges, half the pot on the flop and two thirds on the turn and river, a pot raise):

| raises after a bet (flop / turn / river) | first seat's leads | decisions | cells | estimated memory |
|---|---|---|---|---|
| 0 / 0 / 0 | no | 562,728 | 32.3M | 1.43 GB |
| 0 / 0 / 0 | yes | 751,280 | 45.0M | 1.72 GB |
| 1 / 0 / 0 | yes | 1,220,721 | 74.0M | 2.41 GB |
| 1 / 1 / 0 | yes | 2,399,514 | 144.9M | 4.04 GB |
| 1 / 1 / 1 | yes | 3,286,218 | 213.2M | 5.54 GB |

The recorder's default is the third row (`ploMultiwayFlopSizes` in the frontend).
The fourth would fill the 45-minute budget at ten deals a cell and the fifth would not finish.

### Measured through the worker

The recorder's upload for a three-handed hand (`frontend/e2e/fixtures/handhistory-plo-multiway-upload.json`: SB / BB / BTN, 42% / 42% / 46% stand-in ranges, `Kh 9h 4c`, pot 9bb, 97 / 77 / 97bb behind, the button's two-thirds bet in place of the default for everyone but the first seat), through the worker's own code with an in-memory store, twenty threads on one socket with a hold'em solve on the other:

| | |
|---|---|
| decisions / cells | 1,237,185 / 74,626,200 |
| deals (ten a cell) | 746,262,528, all of them run |
| solve | 1,347 s, 554k deals a second |
| whole job | 24.5 minutes (a 30 s dry run, 9 s setup, 13 s export, 16 s to read the flop) |
| memory | 2.42 GB at the peak, 2.42 GB estimated |
| artifact | 1.07 GB |
| the flop's 33 decisions | 16.3 s |
| a later street (12 decisions) | 8.0 to 9.7 s |
| documents, the flop and four streets | 410, 15.9 MB gzipped |

The sampled EV pass's values sum to the pot (277.189 + 295.049 + 327.762 = 900.000), and `engine spot`'s EV for the first seat at the root is 2.76bb against the pass's 2.77bb.
On `/solutions/plo` the walk is a heads-up flop's: three seats in the table, a street that ends when the third has acted, an EV for the seat to act and a dash for the others.

### What this did not do

- **An accuracy.** It would take a three-seat PLO best response (the vectorized showdown past two seats, on ranges of ninety thousand hands) or a tree small enough to enumerate, and the recorder's is neither. Hold'em's three-way flops rate 4.3% of the pot at ten deals a cell on the exact three-seat best response (`docs/roadmap.md`, M8g); that is the nearest measured thing and it is not a measurement of this.
- **More deals.** The budget would carry about 1.45 billion on that tree, nineteen a cell. A heads-up flop goes from 3.55% to 2.95% of the pot between nine and eighteen deals a cell ("EVs for a sampled flop, and deals that follow the tree"); what a three-way one does is not known.
- **A finer layout.** Heads-up, four times `monker_plo`'s rows lose for the first half hour and win after it ("A flop solved to its floor, timed"), so inside 45 minutes more memory buys a PLO flop nothing; a three-way tree at ten deals a cell is further from that crossover, not nearer.
- **A row a hand on the flop.** Hold'em's three-way flops gained a point of the pot from it the same day, at no memory (`docs/roadmap.md`, M8g). Here it is a seat's ninety thousand hands at each of the flop's 33 decisions, about a tenth more cells on this tree; the abstraction takes `flop: 0`, it can be rated heads-up, and it has not been.
- **Four and more seats on the server**, a turn or a river past two seats, and unequal stacks heads-up.

## A flop of four players (2026-12-25)

The engine has dealt a PLO flop to six seats since the three-player work, and every layer above it takes four; the worker's ceiling (`HT_PLO_MAX_SEATS`) stayed at 3 until a four-way flop had been measured on the server.
This is that measurement. Nothing in the engine changed for it.
Hold'em's half, and the reasoning the two share, is `docs/roadmap.md` (M8g, "Four-way flops").

### The tree a fourth seat leaves room for

A single-raised pot four ways: SB / BB / CO / BTN, the stand-in ranges (the cutoff's 46% open, 42% for each of the three who called), `Kh 9h 4c`, pot 12bb, 97bb behind each, the three-way default's sizes (half the pot on the flop, two thirds on the turn and the river, a pot raise).
Sized by `dry-run` through the worker's composer (`_compose_plo_flop_config`: `monker_plo`, row EVs, ten deals a cell); "leads" are the first seat's on the turn and the river, and the longest street is in decisions between two deals.

| streets bet | raise after a bet (flop / turn / river) | leads | behind | decisions | cells | longest street (flop / turn / river) | estimate |
|---|---|---|---|---|---|---|---|
| all three | 1 / 1 / 1 | yes | 97bb | 16,195,146 | 1,023.2M | 156 / 156 / 156 | 24.11 GB |
| all three | 1 / 1 / 1 | no | 97bb | 13,488,239 | 839.6M | 156 / 156 / 156 | 19.92 GB |
| all three | 1 / 1 / 1 | yes | 47bb | 12,488,394 | 787.2M | 156 / 156 / 156 | 18.87 GB |
| all three | 1 / 1 / 0 | yes | 97bb | 12,269,658 | 744.4M | 156 / 156 / 32 | 17.97 GB |
| all three | 1 / 0 / 0 (the three-way default) | yes | 97bb or 47bb | 7,928,356 | 480.8M | 156 / 32 / 32 | 11.83 GB |
| all three | 1 / 0 / 0 | no | 97bb or 47bb | 6,493,587 | 386.8M | 156 / 32 / 32 | 9.71 GB |
| all three | none | yes | 97bb or 47bb | 5,015,574 | 296.8M | 32 / 32 / 32 | 7.42 GB |
| all three | none | no | 97bb or 47bb | 3,588,204 | 204.8M | 32 / 32 / 32 | 5.37 GB |
| all three | none | no | 30bb or 20bb | 1,396,140 | 84.3M | 32 / 32 / 32 | 2.67 GB |
| all three | none | no | 12bb | 841,068 | 52.7M | 32 / 32 / 32 | 1.96 GB |
| all three | 1 / 1 / 1 | yes | 20bb | 1,794,830 | 112.8M | 156 / 156 / 156 | 3.44 GB |
| flop and turn | 1 / 1 | no | 97bb | 3,480,479 | 123.5M | 156 / 156 / 4 | 4.18 GB |
| flop and turn | 1 / 0 | yes | 97bb | 2,361,172 | 84.8M | 156 / 32 / 4 | 3.12 GB |
| flop and turn | 1 / 0 | no | 97bb | 2,104,755 | 74.7M | 156 / 32 / 4 | 2.81 GB |
| **flop and turn** | **none** | **yes** | **97bb** | **1,555,782** | **49.8M** | **32 / 32 / 4** | **1.96 GB** |
| flop and turn | none | no | 97bb | 1,306,764 | 41.8M | 32 / 32 / 4 | 1.76 GB |
| flop and river | none | no | 97bb | 831,856 | 50.2M | 32 / 4 / 32 | 1.83 GB |
| flop only | 1 | no | 97bb | 960,556 | 30.6M | 156 / 4 / 4 | 1.51 GB |

The three-way default with a seat added is twice the worker's 4 million decisions.
As in hold'em, the only tree that bets three streets at a real depth and stays under the ceiling is the one with no raise and no leads, and it is 205 million cells: the 2,700 s deal those about four times each (hold'em's rate on that shape, 305k deals a second; the PLO one was not timed).
Leaving the river unbet is what brings a tree back under the ceiling: it is checked down.
Which of those trees then runs its ten deals a cell in 2,700 s had to be timed (below), and it is the bold row: the flop and the turn bet, the first seat's turn lead, no raise.
It is the tree `/solver` and the recorder open on with four players (`ploMultiwayFlopSizes(4)` in the frontend; the river's boxes are there, empty, and the raise counts are on the form), and it is hold'em's four-player tree too.
### Which of them the budget deals ten times

The worker asks for ten deals a cell and stops at 2,700 s, and the deal rate is the tree's shape as much as its size, so two trees were run through the worker's own code with an in-memory store, twenty threads pinned to one socket of the server, another session's solve on the other.

| tree | cells | deals asked | deals/s | what 2,700 s carry |
|---|---|---|---|---|
| flop and turn, a flop raise, leads | 84.8M | 848M | 293k over the first 225 million of a full run; 310k over a 210 s probe | about 790M, nine a cell |
| **flop and turn, no raise, leads** | **49.8M** | **498M** | **323k over the run, about 400k while the socket was quiet** | **all of them, in 1,540 s** |

The first was the default until its full run showed the rate: it was stopped at 325 million deals and 1,208 s, where it would have reached the budget short of its deals even before another session's engine tests slowed it further.
A flop raise costs PLO less than it costs hold'em (about a quarter of the rate against more than half; hold'em's flop is a row a hand), but 85 million cells at ten deals each is 848 million and that is past the budget either way.
The same tree without its lead is 74.7 million cells and would be within a few percent of the budget at that rate; it was not run.

### Measured through the worker

The upload `/solver` emits for four players (`frontend/e2e/fixtures/solver-plo-multiway4-upload.json`: SB / BB / CO / BTN, 87,497 / 87,497 / 97,425 / 87,497 combos of the stand-in ranges, `Kh 9h 4c`, pot 12bb, 97bb behind each):

| | |
|---|---|
| decisions / cells | 1,555,782 / 49,799,520 |
| deals (ten a cell) | 497,995,776, all of them run |
| solve | 1,540 s: 323k deals a second over the whole run |
| whole job | 28.2 minutes (a 36 s dry run, 11 s setup, 53 s for the sampled EV pass, 13 s export, 19 s to read the flop) |
| memory | 1.90 GB at the peak, 1.96 GB estimated |
| artifact | 0.99 GB |
| the flop's 32 decisions | 18.6 s |
| a turn (32 decisions) / a river (4) | 16.9 to 17.1 s / 6.1 to 6.4 s |
| documents, the flop and four streets | 525, 18.5 MB gzipped |

Twenty-five million deals took 61 to 66 s each for the first 150 million, 70 to 125 s for the next 200 million while an unrelated session ran engine tests across both sockets, and mostly 60 to 66 s after; alone the solve is about 1,250 s and the job about 23 minutes.
The sampled EV pass's values sum to the pot (302.033 + 290.800 + 278.931 + 328.236 = 1,200.000), and `engine spot`'s EV for the first seat at the root is 3.05bb against the pass's 3.02bb.
The 240 s probe of the tree with a flop raise read the same way: its four values sum to 1,200.0, its peak was 3.04 GB against 3.12 GB estimated, its artifact 1.59 GB, and its flop of 156 decisions took 42.7 s to read (685 documents, 20.2 MB).

### What this did not do

- **An accuracy.** There is no PLO best response past two seats and no hold'em one past three, so nothing rates a four-way flop exactly; ten deals a cell is the three-way figure, which is itself unrated in this game. A trained best response gives a lower bound (`engine rate`, `docs/roadmap.md`, "A trained best response"): the three-way PLO flop reads at least 0.64% of the pot, which is convergence within `monker_plo`'s buckets and says nothing about the buckets, and no four-way PLO flop has been rated.
- **What the missing raise and river cost the answer.** A tree with neither is a flop and a turn of bet, call or fold played for a showdown. Whether the larger tree at nine deals a cell, or the three-street one at four, is nearer the truth on the flop was not compared, and cannot be without the rating.
- **Five and six seats.** The four-player shape at five seats is 7.4 million decisions and 235 million cells by `dry-run` (6.62 GB), which the worker refuses; a five-way tree that fits was not looked for.
- A clean timing: the box was shared all night, so the rates above are a floor for a quiet socket and about right for a busy one. More deals a cell (the budget would carry about a billion on the default, twenty a cell), a row a hand on the flop, and a job of four queued from the deployed page.

## A faster exact turn (2026-12-05)

The same exact turn, cheaper: the same iterations to the same numbers, bit for bit, in less time.
Nothing about what a turn solve computes changed: every artifact below holds byte for byte the deployed engine's node data at the same iteration count, with the same exploitability at every checkpoint.

### Where the time went

Profiled first, on the code before this pass (Windows Performance Recorder, the 25-iteration default turn on twenty threads): of the engine's own CPU time, the showdown sweep was 44.5%, the card-removal pass that pays a fold 17.5%, regret matching 10.2%, copies and fills 6.3%, the traversal itself 6.1%, the regret update 4.8%, folding children in 3.7% and the deferred discount 2.8%.
So the terminals are 62% of a turn solve, and a kernel bench over a turn's 48 river tables (`plo_showdown_bench --turn-load`, 194,580 hands, twenty threads on one socket) says what one costs on a thread's share of the socket:

| call | ms |
|---|---|
| showdown | 15.96 |
| card removal (`compat_reach`) | 7.74 |
| a fold's values (`fold_2p`: card removal and its scaling in one pass) | 8.18 |
| a fold and a showdown against the same reach, one sweep | 15.20 |
| a fold and a showdown against two different reaches, one sweep on two lanes | 25.43 |

The sweep is bound per core by its arithmetic and by its reads of the 17,343 running totals in L2, not by the table it streams: ten threads, one a core, do 1,107 showdowns a second where twenty do 1,253 (hyperthreading is worth 13%), and halving the table did not move a showdown.

### What landed

- **A fold and a showdown below the hero's own decision are one sweep.** Facing a bet on the river, the hero's fold and call face the same opponent reach, and the showdown's last pass reads every hand's compatible reach, which is the whole of a fold. `CfrSolver` values the pair when it reaches the first of the two (`Game::fold_and_showdown_values`); the fold's values are bit for bit what the separate call writes (`tests/test_plo_terminal.cpp`, by memcmp).
- **A fold is one pass** (`fold_2p`): the card removal and the scaling by the fold's utility, which were two passes over 194,580 hands.
- **A terminal zeroes only the hands its board blocks**, from a list built with the table, instead of clearing every output first.
- **A table stores a hand's four live-card numbers, not its fourteen running-total positions**: one packed u32 where there were fourteen 16-bit offsets, the positions computed when the sweep reads them (`PloSlotMath`). The default turn's 48 tables went from 382 MB to 186 MB.

### What it measured

Against the deployed engine (835333c), the same iterations, twenty threads pinned to CPUs 20-39 like a worker slot.
The node data of every pair of artifacts is byte for byte the same; only the metadata's timings and build id differ.

**With a flop solve's best response running on the other socket**, back to back under the same load:

| spot | iterations | deployed | this pass | |
|---|---|---|---|---|
| the 5,739-node turn (`3d 4s 9c Qs`, every hand, 2,218 decisions) | 100, a checkpoint every 20 | 600.0 s | 492.1 s | 1.22x, every checkpoint 18% sooner |

**Quiet** (nothing else on the machine, the worker idle):

| spot | iterations | deployed | this pass | |
|---|---|---|---|---|
| the default turn (`Ah Kd 7c 4s`, every hand, 1,590 decisions) | 200, a checkpoint every 25, to 0.097% | 723.7 s | 598.5 s | 1.21x, every checkpoint 17 to 18% sooner |
| the 5,739-node turn | 100 | | 493.1 s | the same as beside the best response, so the table above was effectively quiet |

Exploitability at the checkpoints, the same in every run of the default turn: 2.62, 0.82, 0.44, 0.26, 0.22, 0.15, 0.12 and 0.097% of the pot.
Memory did not move: 8.96 GB while solving and 26.7 GB for the run, against 9.05 and 26.8 GB.

Runs of the default turn beside other work moved with whatever ran there (this pass 640 s and 697 s, the deployed engine 725 s), which is why the comparison above is the quiet one.

### Ruled out, each by a measurement or a fact about the spot

- **Two reaches on one sweep.** At the opponent's decision the fold and the call face different reaches (the opponent's strategy splits them), so pairing them means carrying a second lane of running totals: 25.4 ms a pair against 23.7 ms for two sweeps, because a hyperthread pair's doubled totals (2 x 2 x 139 KB) no longer fit the core's 256 KB L2.
- **The table layout as a speed lever.** Packing it halved its memory and moved no time, which is how the L2 bound above was found.
- **Suit isomorphism.** A suit permutation can fix a four-card board only by swapping two suits the board does not hold, so a turn with three or four suits has nothing to collapse (the default turn has four, `3d 4s 9c Qs` three); and `IsoRef::map` is 16-bit.
- **Hyperthreading as headroom**: 13% (above).
- **A larger DCFR gamma.** gamma is the one iteration lever that changes nothing per iteration, so it was tried on the default turn before anything else: at 5 instead of 3 every checkpoint from the 125th is 5 to 20% less exploitable (0.110% against 0.117% at 175 iterations, 0.088% against 0.097% at 200), but the solve still first reads under 0.1% at the 200th, so at the worker's cadence of 25 it saves nothing. The hold'em measurement that set 3 (`src/solver/updates.hpp`) stands.

### Where the threads go

The same pass and the same bits, the quiet default turn on three layouts of the machine:

| threads | CPUs | 200 iterations |
|---|---|---|
| 20 | one socket, two to a core (CPUs 20-39, a worker slot) | 598.5 s |
| 40 | all of them | 424.9 s |
| 20 | one to a core, both sockets (every even CPU) | **391.7 s** |

Twenty threads one to a core beat forty, which is the L2 bound again: two threads on one core share its 256 KB, and the sweep's 139 KB of running totals is most of what each needs.
So the layout the worker gives a turn - a slot pinned to one socket, two threads to a core, so that two jobs can run side by side - costs a lone turn 1.53x.
The recorded 537 s for this turn ("The turn's way to a browser") was taken through the worker's code outside its Scheduled Task, which is what pins a slot, and records no pinning, so it is not comparable with the 723.7 s above; unpinned, Windows is free to spread twenty threads over both sockets.

### What it would take to reach five minutes

Not this pass alone.
The queued job the target was set against (`1ff82ada`, `3d 4s 9c Qs`, 1,686 decisions, 275 iterations in 919 s on a worker slot) should take about 750 s with it: the 1.22x measured on the 5,739-node turn on the same board.
Five minutes is 300 s, so another 2.5x, and these are what is left, in the order they would pay:

| lever | measured | the default turn | |
|---|---|---|---|
| this pass, on a worker slot | yes | 723.7 s -> 598.5 s | landed |
| one thread a core over both sockets, for a turn that runs alone | yes | 598.5 s -> 391.7 s | a worker change (its slots and their pinning), out of this pass |
| a looser target, 0.2% of the pot instead of 0.1% | yes, from the curve | 150 iterations instead of 200: 391.7 s -> 309.6 s | a product decision; 0.2% is where a hold'em flop is published |
| the opponent's fold paid by linearity, where the opponent can only fold or call (the fold's card removal is the whole reach's minus the call's, and the call's sweep already has the call's) | no | at most the card removal left, which was 17.5% of the time before the hero's own folds became free | changes the last bits |
| float running totals (half the L2 footprint) | no | unknown | changes every bit, and loses precision in sums over 194,580 hands |

The first three together put the default turn at 310 s, just over five minutes, and the queued job at about 390 s (919 s / 1.22 / 1.53 x 0.79, the default turn's own ratio for the looser target). The last two are the engine work that remains for the rest, and each is a guess until it is built.

## Reading a turn back in one process (2026-12-05)

The worker reads a solved turn back one `engine spot` process per document, 6,360 of them for the default turn, and that was about two minutes of an eleven-minute job ("The turn's way to a browser").
`engine spot --batch` answers a list of requests against one open artifact and writes each document to its own file, byte for byte what the single form prints (`engine/README.md`); `watcher/plo_spots.py` asks for a breadth-first level of the tree at a time, split into as many batches as it has readers.

**Measured first, and the process was not the cost.**
On the 25-iteration default turn (1,590 decisions, 6,360 documents), eight readers, with another twenty-thread solve running on the other socket:

| | one process a document | `--batch` |
|---|---|---|
| `engine spot` before this pass | 231 s | 239 to 242 s |
| after: a dense subset table for the range report, and a decision's blob decoded once for its four documents | 107 s | 81.5 s and 90.2 s |

Every run of the four published the same bytes (one sha256 over every document).
Batching alone bought nothing because a document's time was its own work, not the process: the range report (`players`) was 1.09 s of every decision's 1.3 s, most of it a hash map of each hand's card subsets.
That map is now a dense table indexed by the subset's position (0.68 s a report on its own, about 0.29 s inside a batch, where the blob is already decoded).
**On the artifact a job actually reads**, the default turn solved to the worker's target (200 iterations, 0.097% of the pot; 6,360 documents, 27.4 MB gzipped), eight readers on CPUs 20-39 with a flop's best response on the other socket:

| | run 1 | run 2 |
|---|---|---|
| the deployed engine, one process a document | 134.4 s | 132.2 s |
| this pass, `--batch` (43 batches, 6.3 of the 8 readers busy on average) | 60.1 s | 59.8 s |

All four published the same bytes (one sha256 over every document), and the deployed engine's time matches the 130 s the worker logged reading that turn on a real job ("The turn's way to a browser").
The last real turn job (`94fe5523`, 1,688 decisions) read back in 179 s on the deployed engine, so its read should fall to about 80 s; that is an estimate until a job runs the new engine.

**The upload is now the larger part, and it is not measured here.**
That job uploaded 6,752 documents (43.5 MB gzipped) in 273 s with eight uploaders: a document is a few kilobytes, so the upload is round trips, not bandwidth, and it scales with concurrency until the storage client's connection pool caps it (the Azure SDK's transport keeps ten connections a client by default).
Raising `HT_UPLOAD_WORKERS` needs a measurement against the real storage account, which this pass did not have the credentials for, so the default stays 8; the worker's publish line now prints the upload's time and the uploader count, so the next turn job measures it.

### What this did not do

- **Raise the upload's concurrency.** Measure 16 and 32 uploaders against the storage account (and the transport's pool size with them) on a real job first.
- **Read the turn's rivers in parallel inside one process.** A batch is serial; the parallelism is the eight batches side by side. (One STREET is read that way since 2026-12-25, below; a whole turn tree is still batches.)

## Reading a street in one process (2026-12-25)

Steps 0 and 1 of the plan for one read-and-publish path for both games (`docs/shared-solution-path-plan.md` in the monorepo, written the same day and not committed when this was): measure where `engine spot` spends its opening and what a heads-up hold'em flop costs as documents, then read a street in one process.
Nothing here changes a document, the storage layout, the API or a page.
Hold'em is in this file because it is the same reader and the same path: the tables below are both games'.

The complaint behind it: a turn of a sampled flop takes about ten seconds to appear, and a heads-up hold'em river, read by the other reader over the same queue, a tenth of one.
The worker read a street by walking it a tree level at a time (`plo_spots.walk_street`), each level split across up to eight `engine spot --batch` processes, each of which opened the artifact.

**Every time below is on the worker server (2 x Xeon E5-2630 v4), file cache warm, medians of five runs after one discarded, with no other `engine.exe` running** - checked before and after each set; the live worker was idle throughout.
"Deployed" is the engine the live worker runs (build `6cc8947cec8a`); "new" is this pass's.
The artifacts are the live worker's kept ones, read and never written, and one from the 2026-12-10 measurement's scratch directory: the worker's registry holds no multiway hold'em flop.

| | Game and export | Size | Nodes (decisions) | Hands a seat |
|---|---|---|---|---|
| `TcJc4d__99e4cffc66` | heads-up PLO flop, bucketed, row EVs | 0.69 GB | 586,413 (227,910) | 211,876 |
| `Ah9h9s__80a7743902` | heads-up PLO flop, bucketed, row EVs | 1.12 GB | 3,088,050 (1,165,326) | 76,041 |
| `Ks7d2c__bf795d51f5` (scratch) | three-way hold'em flop, bucketed, row EVs | 1.56 GB | 5,304,081 (2,119,381) | 643 |
| `JcAd2h__88d77b18fa` | heads-up hold'em flop, per hand | 5.38 GB | 1,231,054 (444,244) | 546 |

### Where an artifact's opening goes

`engine spot --response next-actions` at the root reads no blob, so all it costs is the opening.
The reader's constructor was timed a phase at a time (a build of this branch's base with a clock between phases, since removed; the reader's source is the deployed engine's); the last row is the unmodified deployed engine, a whole process.
The two were run one after the other, seven times each, and the hold'em artifact's process ran between 0.24 and 0.35 s on both, which is why its rows do not add up to its last one.

| Phase, ms | PLO flop 0.69 GB | Three-way hold'em flop 1.56 GB | Heads-up hold'em flop 5.38 GB |
|---|---|---|---|
| Header and metadata | 0.4 | 0.5 | 1.1 |
| Node table: read | 32 | 266 | 82 |
| Node table: decode into records | 22 | 202 | 58 |
| Hand dictionaries | 2.4 | 0.3 | 0.3 |
| Blob index: read, and build a `std::map` | 44 | 477 | 119 |
| Bucket map: read the section | 358 | 56 | - |
| Bucket map: decode the hand-to-row maps | 377 | 1.2 | - |
| Bucket map: groups, per-decision numbers; root ranges | 5 | 13 | - |
| Freeing what was read | 28 | 2 | 0 |
| Resolving the line, the document, tearing the reader down | 76 | 248 | 57 |
| **In the process** | **944** | **1,266** | **317** |
| **Deployed engine, the whole process** | **983** | **1,296** | **256** |

- **The 0.9 s of the plan is the Pot-Limit Omaha flop's bucket map**: 1,227 hand-to-row maps of 211,876 hands, 0.52 GB of a 0.69 GB file, read and decoded by every process. A decision reads at most three of them, 0.4 MB each.
- **A three-way hold'em flop opens slower, for other reasons**: its node table is 0.42 GB (5.3 million nodes at 80 bytes), and its blob index is 2.1 million entries put into a `std::map` one at a time and freed the same way.
- **A per-hand hold'em flop is a quarter of a second however many gigabytes its blobs are**: the node table and the index, nothing else.

**What a street needs of it** is a few dozen node records, a few dozen index entries and at most three maps.
So the reader now opens by reading the header, the metadata and the hand dictionaries, and reads the rest when it is asked for (`src/io/artifact_reader.hpp`; `engine/CLAUDE.md` has the invariants):

| Was read at the opening | Now |
|---|---|
| The node table, decoded whole | a record by the 512-record page that holds it; whole only for `nodes()` |
| The blob index, into a map | its bytes, at the first blob, searched in place (the writer lists keys ascending; a file that does not is read into the map) |
| Every hand-to-row map | one map when a node on its board is read |
| The per-decision group and map numbers, the root ranges | their bytes, at the first per-hand read of a bucketed artifact |
| A dense decision index for every node | a count of decisions before each page: one pass over the table's bytes at the first per-hand read of a bucketed artifact, across a pool where one is given |

One document, one process, at the root decision, deployed against new (the same bytes in every cell):

| Seconds | PLO flop 0.69 GB | Three-way hold'em flop 1.56 GB | Heads-up hold'em flop 5.38 GB |
|---|---|---|---|
| `next-actions` | 1.04 -> 0.018 | 1.28 -> 0.011 | 0.31 -> 0.015 |
| `players` | 1.40 -> 0.55 | 1.34 -> 0.43 | 0.27 -> 0.031 |
| `plo`, top 200 | 1.12 -> 0.18 | 1.36 -> 0.43 | 0.32 -> 0.023 |
| `range` | 1.57 -> 0.55 | 1.29 -> 0.38 | 0.30 -> 0.021 |

What is left of the three-way flop's 0.4 s is the pass over its node table on one thread; of the PLO flop's, the documents themselves (a range report is 0.5 s, a whole range 9.4 MB of JSON).

### A heads-up hold'em flop as documents

The table the plan's step 6 waits on: one flop, one turn and one river street of the 5.38 GB heads-up hold'em artifact (`Jc Ad 2h`, ten decisions a street), as the documents path would publish it and as the library path does.

| | Flop | Turn `7s` after X-X | River `2c` after X-X, X-X |
|---|---|---|---|
| **`range` of the street's first decision**: hands, actions | 464, 3 | 443, 3 | 439, 3 |
| ... bytes, gzipped | 20,336, 7,430 | 19,216, 8,993 | 19,110, 8,883 |
| ... one process: deployed, new | 0.32 s, 0.026 s | 0.33 s, 0.033 s | 0.31 s, 0.025 s |
| **The street as documents** (`next-actions`, `players`, `range` a decision; 30 files), gzipped | 93.7 KB | 93.5 KB | 94.7 KB |
| ... of which the ranges, the range reports, the trees | 60.2, 29.2, 4.3 KB | 60.2, 29.0, 4.3 KB | 61.5, 28.8, 4.3 KB |
| ... read with `--street`, eight threads | 0.047 s | 0.053 s | 0.050 s |
| **The library path**: `dump-streets --seed --equity`, deployed, new | 0.42 s, 0.28 s | 0.38 s, 0.20 s | 0.37 s, 0.22 s |
| ... its street document, and the schema-4 bundle built from it, gzipped | 579 KB, 153 KB | 558 KB, 143 KB | 580 KB, 147 KB |

- **As documents a street is about 94 KB gzipped and a twentieth of a second; as a bundle about 147 KB and a quarter of one** (plus 0.13 to 0.18 s of Python building the bundle from the dump).
- **The two do not hold the same things, so the bytes are not like for like.** A bundle has both seats' ranges at every decision and a per-hand equity and matchup count for both; a `range` document has the acting seat's weights, frequencies and EVs and no equity. The plan's step 5 adds equities to hold'em's document; this table is before that.
- `dump-streets` got faster without being touched: it no longer builds the index map, and still reads the node table whole.

### `engine spot --street`

`engine spot <file.hta> --street <documents.json> --out-dir <dir>` with the line and board of a street's first decision: the engine walks the street's decisions itself, breadth first, and writes every document of each, then `street.json`, the index (`engine/README.md` has the file shapes).
One opening, and the documents answered across a pool: a task is one document on its own copy of the view, a decision's per-hand data is read once for all its documents, and a bucketed tree's decisions are numbered across the pool before the first task.

**Every document is byte for byte what `--batch` writes for the same request, and the bytes do not depend on the thread count.**
`tests/spot_street_check.hpp` holds a street to a batch on every spot artifact the tests build, at one thread and at eight: nine streets of three per-hand artifacts in `test_spot.cpp`, and thirteen more across the three-seat and the bucketed ones in `test_spot_multiway.cpp`, `test_plo_multiway.cpp` and `test_row_ev.cpp`.
On the real artifacts below, every document of every street was also compared with what the deployed engine's `--batch` wrote through the worker's own walk: identical, in the same order.

**Before** is the worker's walk as it runs today: `plo_spots.walk_street` over `EngineCli.spot_batch` on the deployed engine, eight readers (`HT_SPOT_WORKERS`).
**After** is one `engine spot --street` process on eight threads, timed around the process as the worker would.
The documents are the worker's: for Pot-Limit Omaha the tree, two strategy listings, the range report and the whole range (five a decision, since 2026-12-09); for hold'em the tree, the range report and the range.

| Street | Decisions, documents | Gzipped | Before | After | |
|---|---|---|---|---|---|
| PLO turn (X-X, `2d`), `Ah9h9s` 1.12 GB | 10, 50 | 2.73 MB | 6.00 s | 0.67 s | 9x |
| PLO river after it (X-X, `7c`) | 10, 50 | 1.95 MB | 5.61 s | 0.50 s | 11x |
| PLO turn (X-X, `2d`), `TcJc4d` 0.69 GB | 8, 40 | 4.45 MB | 9.32 s | 0.98 s | 10x |
| PLO river after it (X-X, `7s`) | 8, 40 | 3.05 MB | 8.19 s | 0.77 s | 11x |
| PLO flop, `TcJc4d` | 11, 55 | 6.13 MB | 10.73 s | 1.49 s | 7x |
| Heads-up hold'em river (`7s`, `2c`), 5.38 GB | 10, 30 | 95 KB | 1.70 s | 0.14 s | 12x |
| Heads-up hold'em turn (`7s`) | 10, 30 | 94 KB | 1.58 s | 0.08 s | 20x |
| Heads-up hold'em flop | 10, 30 | 94 KB | 1.61 s | 0.08 s | 20x |
| Three-way hold'em turn (X-X-X, `5h`), 1.56 GB | 33, 99 | 165 KB | 11.79 s | 0.41 s | 29x |
| Three-way hold'em river after it (X-X-X, `9d`) | 33, 99 | 151 KB | 11.66 s | 0.32 s | 36x |
| Three-way hold'em flop | 33, 99 | 161 KB | 10.82 s | 0.32 s | 34x |

- **The plan's targets were under 2 s for a PLO street of ten decisions and under 0.5 s for a hold'em river street of a 5 GB artifact; measured, 0.67 s and 0.14 s.** The second is mostly the process: the engine's own clock reads 0.047 s for that street (opening 0.002 s, documents 0.038 s), and an earlier pass of five the same evening had the worker's call at 0.05 s with the walk at 1.36 s. Quote 0.05 to 0.14 s.
- **The walk's 5.4 to 5.8 s of 2026-12-07 is 5.6 to 6.0 s today** on a street of the same size: the whole range was added to the first sixty decisions of a street on 2026-12-09.
- **The three-way hold'em street is 10.8 to 11.8 s on a quiet box**, where the 2026-12-10 measurement, taken beside a solve, had 13.4 to 13.9 s.
- **Where a street's time is now.** Engine clocks, eight threads: the `Ah9h9s` turn opens in 0.10 s (numbering 1.17 million decisions across the pool, a 0.25 GB table) and answers its fifty documents in 0.55 s; the `TcJc4d` turn opens in 0.03 s and spends 0.92 s on forty documents that are 52 MB of JSON; the three-way hold'em turn opens in 0.16 s (its 0.42 GB table) and answers in 0.16 s.
- **Threads**, the `Ah9h9s` turn (ten decisions, fifty documents): 3.15 s on one, 1.06 s on four, 0.69 s on eight, 0.52 s on twenty and 0.49 s on forty. Past eight it is bound by the slowest single document and by writing 28 MB.

**The worker** asks `engine spot --street` for a street where the engine has the flag: the flop's decisions when a sampled flop is solved, and each later street when its card is dealt (`EngineCli.spot_street`, `Worker._street_reader`, `plo_spots.walk_street`'s `street_reader`).
What comes back is held to what the walk would have returned - the same keys in the same order, each with the same documents - and published by the same code.
An engine from before the flag exits 2 on it, is not asked again, and the walk reads the street as before, which is how `--batch` itself was introduced.
`watcher/tests/test_plo_flop.py` publishes a flop and two streets both ways and compares every upload, with the fake engine and, given `HT_ENGINE_EXE`, a real solve.

### What this did not do

- **Nothing is deployed.** The live worker runs the deployed engine and the worker code from before this pass; the numbers above are the kept artifacts read beside it. Going live is `watcher/deploy/update.ps1`, the owner's call.
- **One street on request, end to end on the real queue**: the queue wait, the upload, the page's poll. Only the read is measured, here as before. It needs the live worker.
- **A cold file cache.** Every number is warm. A first read of a street after a restart reads a few megabytes where the old opening read half a gigabyte, which should help more, and was not measured.
- **The pass over a bucketed artifact's node table.** The format numbers decisions densely and stores no index, so the first per-hand read counts them: 0.16 s of the three-way hold'em street across eight threads, 0.4 s of a single document on one. Removing it is a format change (an index in the node record or a section of its own), with the C# reader and both fixtures.
- **The documents themselves.** They are now all of a Pot-Limit Omaha street's time: a range report is half a second and a whole range 9.4 MB of JSON for a 211,876-hand seat. Nothing in how a document is computed or serialized was changed, which is what keeps every byte where it was.
- **The whole-tree read of an exact PLO turn or river** (`plo_spots.walk`) still goes a level at a time through `--batch`. It crosses deals, so it is not one street; it gets the cheap opening and nothing else.
- **`dump-streets`** still reads the node table whole.
- **Steps 2 to 7 of the plan**: a street published as one file, a flop's turns published when it is solved, the tree document's `history`, hold'em's `spot-solution` document, and anything that moves heads-up hold'em off the library path.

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
- **Flop, sampled with buckets: done in the engine, and memory is not the problem there either.**
  Measured ("A flop on the sampled core"): the proxy SRP spot under `monker_plo` is 79 million storage cells, 0.65 GB of regrets and strategy, about 2.3 GB to solve and 7.9 GB once the exact best response has built its 1,176 river tables.
  What it costs is time to an accuracy worth publishing.

So: **PLO rivers (and maybe turns) exact on the vectorized core; PLO flops on the sampled core with bucketing**, which is how MonkerSolver does it.
Monker's own numbers give the scale of the bucketed side: 120 buckets per flop board and per turn board, 30 per river board, assigned to hand classes rather than hands (12k to 67k classes per flop against 211,876 hands).
Depth-limited solving (`docs/perf-plan.md` "The fork", M8d) is the longer-term route to exact-feeling flops.
Suit isomorphism should buy more in PLO than in hold'em (more suit-symmetric holdings per board); measure it before counting on it.
It is still unmeasured: PLO reports no suit symmetries yet, so a flop shares no runouts (on `Kh 9h 4c` spades and diamonds could be swapped).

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
6. **Done 2026-12-05, in the engine.** Bucketed PLO flop on the sampled core ("A flop on the sampled core"): the features and the equal-width strength rule landed, the tiers are an approximation of Monker's unknown cut points, and the features are not yet checked against Monker's feature tables.
   What is left of it: the check against the feature tables, the tier cut points and suit symmetry on the runouts. The way past the engine landed on 2026-12-07 ("A flop's way to a browser"): a flop is published at a number of deals, labelled with it, because it cannot be published at a turn's accuracy.
   And a finer layout: `monker_plo`'s turn and river buckets alone cost 1.4% to 3.6% of the pot on exact turns solved to convergence, so its flop cannot be published at a turn's accuracy at any compute ("The abstraction's floor").
   Re-solving the later streets exactly does not rescue the layout either: one street down it gives back only a fifth to two fifths of the floor, because the bucketed street above keeps proportions chosen against bucketed values ("Re-solving below a bucketed street").
7. **Done 2026-12-08.** Hand categories in the range report: `engine spot` groups the acting seat's range by the made hand each hand has on the board, and before the river by its draw, and gives every group its own top hands an action, so `/solutions/plo` filters the strategy by kind of hand from documents it already has (`README.md`, "`engine spot`"; the rules are `src/eval/plo_categories.hpp`).
   Measured on the full-range river (`configs/plo_river_fullrange.json`, 178,365 hands a seat): the report takes 0.41 to 0.46 s where it took 0.36 to 0.38 s, and is 24 KB gzipped where it was 3 KB.
   A filter by an arbitrary expression is not done: it needs the artifact at request time, which a published river or turn does not keep.
8. Node locking, built once for both games.
