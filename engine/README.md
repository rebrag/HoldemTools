# htsolver - the HoldemTools engine

A headless C++20 poker solver ("htsolver"): vectorized CFR over a public tree.
Reads a JSON config, writes a binary `.hta` artifact, exits.
No GUI, no cloud SDKs, no Firebase - the same binary runs on a dev box, a big-RAM server, or a batch job with only a recompile.

Differentiators over existing solvers (PioSolver, MonkerSolver):

- **QRE** (quantal response equilibrium) via entropy-regularized CFR, with per-player rationality (λ). *(Landed: M7. λ-fitting from observed frequencies is still scheduled.)*
- **3+ player support** from the ground up, with side-pot-correct terminal evaluation and NashConv as the convergence metric. *(Terminal evaluator landed; full multiway solving scheduled: M8.)*
- **Configurable cooperation/collusion**: a seat->agent partition plus payoff-weight matrix, with known (common-knowledge) and unknown (Bayesian) collusion modes. *(Scheduled: M9-M10.)*

Currently implemented: heads-up NLHE **river** solving in Nash mode, validated against Kuhn's analytic equilibrium, Leduc convergence curves, and PioSolver.

## Quickstart

```powershell
# Windows: always build through the wrapper (bootstraps MSVC + CMake + Ninja).
./build.ps1 -Test

# Estimate memory without solving. Also prints the tree's size (`tree: N nodes (D decision, ...)`)
# and, for a postflop tree, the longest street (`streets: at most F flop, T turn, R river
# decisions between two deals`), which a worker that publishes a tree one street at a time reads.
./build/engine.exe dry-run configs/example_river_hu.json

# Solve and write the artifact.
./build/engine.exe solve configs/example_river_hu.json

# Inspect an artifact.
./build/engine.exe dump-json out/example_river_hu.hta --node 0
```

`configs/example_river_hu.json` is the documented reference config - every key is commented there.

## Theory caveats, stated plainly

- **CFR has no Nash-equilibrium guarantee for 3+ players.** It converges to the coarse correlated equilibrium set, and multiway games can have many Nash equilibria with no principled way to pick one. Pluribus used CFR anyway and it worked empirically - that is the state of the art, not a theorem. Multiway artifacts carry `multiway_no_nash_guarantee: true` in their metadata; downstream consumers should not over-trust multiway results.
- **QRE** (λ-parameterized logit response: `P(a) ∝ exp(λ·u(a))`) models boundedly rational opponents: λ=0 is uniform random, λ→∞ recovers Nash. A QRE solve is deliberately *not* an equilibrium in the Nash sense, so the validation harness refuses to **gate** it against Pio (`--cross-check`). Pio may still solve the same tree for Nash alongside it, which is how you compare the two strategies by eye.
- **A fixed-λ QRE solve has a Nash-exploitability floor, and that is the design, not a bug.** Perturbing a payoff by at most ε makes the perturbed game's equilibrium a 2ε-Nash of the true one, so plain exploitability plateaus around `2·D·log(A)/λ` chips (D = a player's own remaining decision points, A = actions per node). It will never reach a tight accuracy target however long the solve runs. The engine therefore stops a QRE solve on the **QRE gap** - exploitability measured in the same entropy-augmented game the solve is minimizing, which does converge - and reports the plain number alongside so the plateau is visible rather than mistaken for a stall. Solve start warns when the configured λ cannot reach the configured target.
- **Collusion solving is a research/analysis capability.** Modeling information-sharing teams is standard published game theory and is how collusion-*detection* work is done. Using it against live real-money tables is cheating and bannable everywhere.

## Validation ladder

1. **Kuhn poker** - solved strategy must land in the analytic one-parameter equilibrium family, game value -1/18 (`tests/test_kuhn.cpp`).
2. **Leduc hold'em** - NashConv must fall monotonically (loosely) and beat a threshold within a fixed iteration budget; runs in CI (`tests/test_leduc.cpp`, `.github/workflows/engine-ci.yml`).
3. **HU NLHE river vs. PioSolver** - unabstracted, so any difference is an engine bug. Manual harness on the machine that has Pio:

   ```bash
   cd watcher
   python engine_compare.py --artifact ../engine/out/spot.hta --cfr path/to/spot.cfr
   ```

   Solve the spot in the engine with `"ev_float32": true` and `"strategy_quantize_u8": false`, build and solve the same tree in Pio to its usual accuracy (`max(pot * 0.002, 1e-4)` chips).
   The **primary gate is cross-exploitability**: the harness loads the engine's strategy into Pio (`set_strategy` + `lock_node`) and Pio's own evaluator reports how exploitable that profile is - the only metric that stays meaningful when the two solvers land on *different equilibria* (a 2p zero-sum game has a unique value but many equilibria, and indifference regions are huge in symmetric spots).
   Per-hand L1 on action frequencies and per-hand EV differences are reported as diagnostics with the worst-offending hands printed.
   `configs/validate_river_fullrange.json` is a validated reference spot: **passed 2026-08-25** - Pio rated the engine profile exploitable for 0.0 chips (vs 0.25 for Pio's own solve of the same tree) and reproduced the engine's root EVs to three decimals.

   With `--solve-pio` the harness needs no .cfr at all: it builds the engine's exact tree in Pio over UPI (add_line per showdown line, validated node-for-node against the artifact before solving), sets the same ranges, solves to `--pio-accuracy-pct` (default 0.02% of pot, PioViewer's default), and compares - fully unattended.
   The cross-check deliberately does NOT `lock_node` before `calc_results`: locked nodes are excluded from Pio's MES search, which silently reports 0.000 exploitability for any strategy (verified with a garbage-strategy negative control).

   For eyeballing the per-hand numbers, add `--ht-out a.ht.htc` (and `--pio-out a.pio.htc --pio-detail` if you want Pio's side too) and drop the files on the frontend's hidden `/compare` page (no nav entry): 13x13 strategy grids with EV-heat mode, per-action summaries and per-combo breakdown panels, side by side when both solvers are loaded, plus a per-combo table (frequencies, EVs, ΔEV, L1) for every node. The files load from disk in the browser, so the page works on the deployed site too.
   The gate itself is `--cross-check`, which is off by default: a run without it prints "no verdict" rather than a PASS that proves nothing.
   The queue path (`/compare` -> `POST /api/enginecompare` -> the compare watcher) is the normal way in and works from anywhere; the dev-only `POST /api/engine/compare` runs the same harness locally and returns the log plus both payload summaries.
4. **Turn and flop trees** - the engine solves any 3/4/5-card root board (chance nodes between streets; all-in calls run out as pure chance chains; per-street/per-seat sizing incl. OOP donks and a `preflop_aggressor` gate). `configs/validate_turn_fullrange.json` is the turn reference spot. The harness compares small trees in FULL mode (every node + cross-exploitability); trees past `--full-limit` decision nodes switch to deterministic sampled runouts (`--runouts` cards per chance node) where the gate is root-EV agreement - stated loudly in the output, since a partial strategy upload would make the cross-check meaningless. Pio's multistreet `add_line` token = the actor's hand-cumulative total after every action (checks repeat the current total; a mid-line 0 after chips are in crashes Pio - verified empirically).

## Artifact

The solve output is a single versioned binary file with a byte-offset node index, designed so a consumer can fetch one node without deserializing the file (and later, straight off ADLS Gen2 with HTTP Range requests).
Spec: [docs/artifact-format.md](docs/artifact-format.md).
Production reads happen through the C# reader in `backend/Services/EngineArtifacts/`; `engine dump-json` is a developer tool.

### `engine dump-streets`

```
engine dump-streets <file.hta> --out-dir <dir> (--through flop|turn | --seed <colon-id> [--seed ...]) [--equity] [--threads N]
```

The watcher's read path (`watcher/ht_bundles.py`): a heads-up postflop artifact as one JSON document per STREET.
A street is a seed decision node plus everything reachable from it without crossing a deal; the root street is seeded at `r:0`, every other street at a dealt card that leads to a decision.
`--through turn` writes the root street and every turn street; `--seed` writes exactly the named streets, which is how a river is served on demand.
Node ids are Pio's colon ids: `f`, `c`, `b<hand-cumulative chips>`, and the dealt card (`r:0:c:b30:c:Th`), resolved engine-side from the node table.
Only the blobs of the emitted decision nodes are read, so a river seed on a 3 GB flop artifact takes about 0.07 s.

`<dir>/streets.json` is `{metadata, hands, streets: [{seed, street, board, decision_nodes, file}]}`, where `hands` is the shared compact hand dictionary as combo strings and every `idx` below indexes it.
Each `<seed with ':' as '.'>.json` is `{seed, street, board, nodes}`, with `nodes` in node-id order and every child of an emitted decision present:

- every entry: `id`, `node_id`, `kind` (`decision` | `chance` | `terminal`), `pot`, `commit` (both seats);
- decision: `actor`, `actions`, `children`, `seats` (both seats: `idx`, `reach`, `ev`, and with `--equity` also `eq` and `mu`), `strategy` and `action_ev` as `[action][position in the actor's idx]`;
- chance: `has_decisions` (false for an all-in runout);
- terminal: `terminal` (`fold` | `showdown`).

`--equity` mirrors Pio's `calc_eq_node`: for hand h, `eq` = the sum over the remaining runouts and the compatible opponent hands of opponent reach x (win + tie/2), divided by the same sum of reach, and `mu` = that denominator divided by the number of runouts compatible with h (plain compatible opponent reach on the river).
`eq` is `null` where `mu` is 0.
It uses the engine's own `RiverEvaluator`, only on the boards the requested streets need, and the result does not depend on `--threads`.
Floats are rounded to 7 decimals.
Anything but a 2-seat `nlhe` per-hand vectorized export with per-hand EVs is refused.

### `engine spot`

```
engine spot <file.hta> --response next-actions|plo|players|range
            [--flop-actions L] [--turn-actions L] [--river-actions L] [--board CARDS]
            [--limit N] [--weight-from W] [--show-zero-action-combos] [--compact] [--out <path>]
engine spot <file.hta> --batch <requests.json> --out-dir <dir> [--compact]
engine spot <file.hta> --street <documents.json> --out-dir <dir>
            [--flop-actions L] [--turn-actions L] [--river-actions L] [--board CARDS]
            [--max-decisions N] [--threads N] [--compact]
```

One decision of an artifact of two to nine seats, as JSON in the shapes GTO Wizard's API serves a spot in.
The captured samples it was written against are in the monorepo at `docs/reference/gtowizard-api/`.
It exists for two reasons: a PLO node is too big to ship whole (a full-range river is up to 178,365 hands a seat), so something has to select and aggregate where the artifact is; and a client written against their API then reads ours.
Hold'em artifacts answer it too, with two-card hand names.

**Past two seats (2026-12-10)** the documents are the heads-up ones with a player per seat, and `engine capabilities` says how many it reads under `spot.seats`. That holds for both games: a Pot-Limit Omaha flop of three to six seats (the sampled core's, `games.plo.cores.sampled.seats`) is read with the same four responses a heads-up one is.
`game.players` lists the seats in acting order, `relative_postflop_position` `OOP` for the first, `IP` for the last and `MP` for every seat between.
A fold ends the hand only when one seat is left, the bet to match is the most ANY seat has in, and a short stack calls all-in for less.
`players_report[].ev` is every seat's on an exact (per-hand) artifact, where the seats' EVs come to the pot only approximately: the weight behind a hand leaves out the other seats' cards colliding with each other, about two percent of a pot in the test's three-way river.
On a bucketed artifact with row EVs, which is how three seats and more are solved for the product, it is the seat to act's alone and `null` for everybody else: the solve keeps a value for a row at the decisions its own seat makes, and nothing for a seat that is waiting.
A hold'em `range` document has `hand_chars: 4` and `classes: null` (hand types are PLO's), and is small enough - 1,326 hands at most - to be the strategy document itself, which is what the htsolver worker publishes for a multiway flop (`next-actions`, `players`, `range`; the monorepo `CLAUDE.md`, "A multiway hold'em flop").
`tests/test_spot_multiway.cpp` holds all of it; the heads-up documents are byte for byte what they were.

A spot is addressed by its **line**, not a node id: one dash-joined string of action codes per street, plus the board when the line crosses a deal.

```
engine spot out/tiny_plo_river.hta --response plo --river-actions X-R0.5 --limit 50
engine spot flop.hta --response next-actions --flop-actions X-R50-C --board "Qs Jh 2h 7c"
engine spot plo_turn.hta --response plo --turn-actions X-X --board "3d 4s 9c Qs 2c" --river-actions X
```

The last is a river decision of a PLO tree that started on the turn: `--board` is the root board plus the river card that was dealt, and a line that stops where a card is dealt is refused with a message saying to name it.
On an action that ends the street the tree's `next_street` flag is true.

| `--response` | Their endpoint | What it carries |
|---|---|---|
| `next-actions` | `GET /v4/game-points/next-actions/` | `next_actions.game` and `available_actions[]`. Read from the node table alone: no blob is read. |
| `plo` | `POST /v4/solutions/plo/` | `action_solutions[]` (the `action`, its frequency and combo count over the range, the top `--limit` hands), `combo_stats`, `game`. One blob read. |
| `players` | `POST /v4/solutions/plo/players/` | `players_report[]` (per seat: `num_combos`, `ev`; for the seat to act also `hand_categories`, `draw_categories`, `single_cards`, `ev_data`, `ev_diff_stats`), `game`. One blob read. |
| `range` | (none: ours) | `range`: the acting seat's WHOLE range in columns, with what each hand is on the board, and `game`. What a page's hand search runs over. One blob read. |

**The `range` response** exists because GTO Wizard's search (`filter_query` on their strategy request, `docs/reference/gtowizard-api/search.md`) is answered by their server, and a published solve of ours has no artifact left to ask: the page is sent every hand once and searches them itself.
It is columns, not rows, so it stays small - a full-range river is 178,365 hands, 9.1 MB of JSON and 0.60 MB gzipped, written in 0.76 s:

```json
{ "range": {
    "player": { }, "actions": ["X", "R10", "R20"], "num_hands": 178365,
    "hand_chars": 8, "hands": "AsAdAcKsAsAdAcKh...",
    "weight_unit": 1e-06, "weight": [1000000, ...],
    "frequency_unit": 0.0001, "frequency": [[6471, ...], [3451, ...], [78, ...]],
    "ev": [[20.947, ...], [20.097, ...], [19.586, ...]],
    "classes": { "made_bits": 5, "draw_shift": 5, "draw_bits": 4, "flag_shift": 9, "no_draw": 15,
                 "values": [490, ...],
                 "macros": { "SET": { "on": "made", "leaves": [10, 11, 12], "own": [] },
                             "STR": { "on": "made", "leaves": [7, 8, 9], "own": [9] },
                             "FD": { "on": "draw", "leaves": [1, 2, 3], "own": [], "flag": 1 }, ... } } },
  "game": { } }
```

- `hands` is every hand's cards end to end, `hand_chars` a hand, in the order of every other column; a hand whose weight rounds to zero is left out. `ev` is per action, three decimals, `null` for a hand with no EV and `null` altogether where the solve kept none; it is shown the way the strategy response shows it.
- `classes.values` is one number a hand: its best made hand (`made_bits` low bits), its best draw (`draw_bits` bits at `draw_shift`, `no_draw` for none) and a bit per draw it HOLDS (from `flag_shift`). A draw is two facts because a hand with a flush draw and a gutshot has one best draw and holds two.
- `classes.macros` is the table that reads it, one entry per word of the search: `leaves` the classes the word covers, best first; `own` the ones `=WORD` means (the word's classes that have no narrower name); `flag` the bit that says the hand holds a draw. So `SET` is "the made class is one of `leaves`", `>SET` "at most the worst of them", `<SET` "worse than that", `=SET` "one of `own`", and `FD` "the flag is set". Every word is written on every street; on a river no hand holds a draw.
- The words are GTO Wizard's names (`RF SF QS FH FL FLN FLN2 FLNN STR STRN STR2 STRNN SET SETT SETM SETB TRIPS 2P 2PTT 2PTB 2PB PAIR OP TP MP BP UP AIR`, `SFD FD NFD1 NFD2 FDNN DFD SD WRAP NWRAP OESD NOESD GS NGS BDFD BDNFD BDFD2 BDFD1 FDB`); the definitions are this engine's (`src/eval/plo_categories.hpp`). `tests/test_spot.cpp` holds the document to the other two: each hand's row against the strategy response, and every category row's `num_combos` reproduced from `values` through the row's own `filter_syntax`.
- A `--batch` request may ask for it (`"response": "range"`); `--limit` and `--weight-from` do not apply.

**Conventions**, each one function in `src/io/spot.cpp`:

- **Action codes**: `F` fold, `X` check, `C` call, `R<size>` a bet or a raise TO that street total (`R0.5`, `R2.5`). The same code is in the tree, in each strategy entry and in `actions_frequencies`, so the three responses join on it. `RAI` is accepted on input for the all-in size and never written.
- **Units**: every amount is chips divided by `metadata.chip_scale`, so a tree built in big blinds reads in big blinds. Amounts in `game` are three-decimal strings (`"1.500"`); a size inside an action is the shortest decimal (`"0.5"`); strategy numbers are JSON floats.
- **EV**: shown with the chips the seat has already put in added back, so a fold is worth exactly 0. The artifact itself stores Pio's convention, in which a fold is worth minus the commitment (`docs/artifact-format.md`).
- **Hands**: suit-explicit, highest card first (`AdAcTdTc`), the engine's canonical order.
- **`betsize`** is the street total the action reaches (for a call, the level it matches); **`betsize_by_pot`** is the raise on top of the call over the pot once the call is in, so a pot-sized bet or raise is `"1"`.

**Read from two preflop samples, so unconfirmed past them.**
Their captures hold no postflop spot.
Three things here are the best reading of the preflop ones: that postflop sizes are written `R<street total>`, that a first-in bet has `type: "RAISE"` with `display_name: "BET"`, and that the board is written `AhKd7c4s2d`.

**Ours, under their names** - the same field, a meaning this engine defines:

- `ev_diff` (per hand row): this action's EV minus the best OTHER action's. Their samples are consistent with it (a hand's value under the action it takes is a small positive margin) but cannot confirm it, since a sample row carries one action's EV.
- `players_report[].ev`: the seat's EV at the node, each hand weighted by how often the seat holds it and by how much of the opponent's range it can face (exact card removal). The two seats' EVs add up to the pot, which the tests assert. Theirs reads `1` for both seats in the sample and is not understood.
- `ev_diff_stats`: a ten-bin histogram, by range weight, of the best action's EV over the second best's.
- `filtered_*`: what passes `--weight-from`. No hand filter is implemented in the strategy response, so with the default of 0 they equal the totals; a client's search is run over the `range` response instead (above), or where that is not to be had, read from the range report (`hands_by_action`, below).
- `hand_categories` (PLO, the seat to act): the range grouped by the made hand each hand has on the board, strongest first, in their row shape and with their names and `filter_syntax` where their captures hold one (`set` / `SET`, `set/top_set` / `SETT`, `two_pair/top_two_pair` / `2PTT`, `pair/over_pair` / `OP`, `high_card` / `AIR` ...). The top rows partition the range and each is the sum of the rows under it; only rows the range holds a hand of are written, as theirs are. The DEFINITIONS are this engine's (`src/eval/plo_categories.hpp`, one test per rule in `tests/test_plo_categories.cpp`): the best five cards from exactly two of the hand's and three of the board's, named by what the hand adds - a pair the board holds by itself is nobody's, so KK on Q-7-7 is an over pair and a hand that pairs nothing there is high card; three of a kind is a `set` with a pocket pair and `trips` with one card to a paired board. Every row's `filter_syntax` is an expression of their search language that selects exactly the row's hands (`SF`, `QS`, `FH`, `FL` with `FLN`, `FLN2` and `=FL` under it, `STR` with `STRN`, `STR2` and `=STR`, `SET`, `TRIPS`, `2P` with `2PTT`, `2PTB` and `=2P`, `PAIR`, `AIR`), which a test holds over every hand of a range. Their tree goes two levels deeper (draws and blockers under every made hand); this one stops at two.
- `draw_categories` (OURS, PLO flop and turn): the same range by what it is drawing to, in the same row shape - `flush_draw` (nut or not), `straight_draw` (`wrap` at nine or more unseen cards that complete a straight, `open_ended_straight_draw` at five to eight, `gutshot_straight_draw` at one to four), `combo_draw` (both) and `no_draw`; their `filter_syntax` is `FD` (`NFD1`, `FD!NFD1`), `SD` (`WRAP`, `OESD`, `GS`), `FD:SD` and `!(FD,SD)`. These rows OVERLAP: a hand with both draws is in three of them. A hand that already holds a flush or better has no flush draw, and one with a straight or better no straight draw.
- `hands_by_action` (OURS, on every category row): the category's own top 50 hands under each action, among the hands of weight 0.01 or more that take it - the rows and the order of the strategy response, narrowed to the category (a test holds the two to each other) - with `total_hands_rows_count` beside each list. It is what lets a client filter the strategy by kind of hand without asking again, and so without the artifact, which a published solve no longer has. It costs the range report most of its size: 3 KB to 24 KB gzipped on a full-range river, and 0.05 to 0.1 s.
- `hands[]` rows are one per concrete hand. Theirs appear to be one per suit class.
- `stack` is the stack at the root of the tree, not at the start of the hand.

**Left out rather than invented**: a filter by an arbitrary expression (their grammar, `SETT:=NOESD`; it needs the artifact at request time), `ev_buckets`, `simple_group` / `advanced_group`, `relative_range_ratio_*` (their thresholds and scaling are not known), and everything about a hand being played or a tournament (`hand`, `is_hero`, `is_dealer`, `bounty*`, `profile`, `tournament_evs_converter`, `ev_win_rate_per_100`, `selected`, `can_be_solved_by_ai`, the node-lock and edit fields, `preset_action_code`).

Anything but a two-seat artifact with real cards is refused.
A bucketed export (a sampled PLO flop) is read per hand through its bucket maps, and what it has for an EV is its rows' (`algorithm.sampled.row_ev`, which the worker sets since 2026-12-08):

- **A hand's `ev` is its bucket's**: the mean value of the action over the sampled deals that reached the hand's row, so every hand of a row prints the same number. It is "take the action, then play as the solve was playing", averaged over the solve - what MonkerSolver shows for a bucket - and not the exact value under the final strategy, which a flop cannot afford (`docs/plo-plan.md`, "EVs for a sampled flop").
- **A row fewer than 100 deals reached has none** (`null`, sorted after every hand that has one): its mean would be noise. On a street deep in a rarely played line that can be every hand listed.
- **`players_report[].ev`** is, for the seat to act, the same weighted mean as on a per-hand export, over every row a deal reached, the ones too thin to list included (a mean over the listed hands alone would be the well-visited hands' and not the range's); for the other seat it is the pot minus that, since a row EV is the actor's alone and every deal's payoffs sum to the pot. Both are `null` where fewer than 1,000 deals reached the decision.
- `ev_data` and `ev_diff_stats` are taken over the hands that have an EV.

A bucketed export without row EVs (a flop solved before them) holds no EV at all: a hand row's `ev` and `ev_diff`, a seat's `ev` and the report's `ev_diff_stats` are `null` rather than a zero that would read as a value, `ev_data` is empty, and an action's hands are listed by how often they take it, then by weight.

**`--batch` answers many requests from one process**, which is how the worker reads a whole tree back.
The file is `{"requests": [{"response": ..., "out": "<file name>", ...}]}` with the same keys as the flags (`flop_actions`, `turn_actions`, `river_actions`, `board`, `limit`, `weight_from`, `show_zero_action_combos`), and each document is written to `<dir>/<out>`, byte for byte what the single form prints for the same request (newline included, so CRLF on Windows).
`out` is a plain file name, so a batch writes nowhere but its own directory.
The artifact's metadata and node table are read once for the whole batch, and a request that does not resolve stops it with exit 1 naming the request, so a caller publishes all of a tree or none of it.
Measured on the default PLO turn solved to the worker's target (2026-12-05, 200 iterations): reading back its 6,360 documents went from 132-134 s with one process a document on the deployed engine to 60 s through `--batch`, eight readers at a time either way (`docs/plo-plan.md`, "Reading a turn back in one process").

**`--street` reads ONE STREET in one process** (2026-12-25), which is how the worker reads a street the first time its card is dealt.
A street is the decisions between two deals: its first decision (the root, or the decision a dealt card leads to) and every decision reached from it by actions that neither end the hand nor deal a card.
The line flags and `--board` name the street's FIRST decision, exactly as they name one spot, and the engine walks the rest itself:

```
engine spot flop.hta --street documents.json --out-dir out --compact                      # the flop
engine spot flop.hta --street documents.json --out-dir out --flop-actions X-X --board "Kh 9h 4c 2d"
engine spot flop.hta --street documents.json --out-dir out --flop-actions X-X --turn-actions X-R5-C \
            --board "Kh 9h 4c 2d 7s" --max-decisions 400 --threads 8
```

The file says which documents a decision gets, each a response with the single form's options:

```json
{"documents": [
  {"name": "next-actions",  "response": "next-actions"},
  {"name": "solutions-200", "response": "plo", "limit": 200, "weight_from": 0.01},
  {"name": "players",       "response": "players"},
  {"name": "range",         "response": "range", "first": 60}]}
```

- `name` goes into a file name, so it is a plain word (letters, digits, `_`, `-`) and no two are alike; `limit`, `weight_from` and `show_zero_action_combos` are the flags of the same names; `first` gives the document to the street's first that-many decisions only (a whole range is megabytes for Pot-Limit Omaha). An unknown key is refused.
- **The order is breadth first**: the street's first decision, then the decisions one action below it in the order of its actions, then theirs, a level's decisions in the order of their parents. It is the order a client walking the tree documents a level at a time arrives at.
- The decision at place N gets `<dir>/<N, six digits>.<name>.json` for each of its documents, and last of all the index is written to `<dir>/street.json`, so an index means a whole street:

```json
{ "street": "TURN", "board": "Kh9h4c2d",
  "start": {"flop_actions": "X-X", "turn_actions": "", "river_actions": "", "board": "Kh 9h 4c 2d"},
  "decisions": [
    {"line": "",  "flop_actions": "X-X", "turn_actions": "",  "river_actions": "",
     "files": [{"document": "next-actions", "file": "000000.next-actions.json"}, ...]},
    {"line": "X", "flop_actions": "X-X", "turn_actions": "X", "river_actions": "",
     "files": [...]}, ...] }
```

  `line` is the street's own line to the decision (the same string as that street's `*_actions`), which with `start` is the decision's whole address.
- **Every document is byte for byte what `--batch` writes for the same request**, and neither the documents nor the index depend on `--threads` (0, the default, is one a hardware thread). Documents are answered across a pool, a task a document; a decision's per-hand data is read once for all of its documents. `tests/spot_street_check.hpp` holds a street to a batch on every spot artifact the tests build - per-hand and bucketed, two seats and three, both games - at one thread and at eight.
- A street that cannot be read whole is refused whole, exit 1, before a file is written: a line the tree does not have (in the single form's words), a line that does not stop at a street's first decision, and a street of more than `--max-decisions` decisions (`the turn has more than 400 decisions, which is more than --max-decisions allows`, which a worker reads). An engine from before the flag rejects it as a usage error, exit 2, which is how a caller finds out and falls back to `--batch`.
- On stderr: `wrote 50 documents of 10 decisions (27751782 bytes) to out in 0.79 s (open 0.003 s, walk 0.002 s, documents 0.776 s on 8 threads)`.

**It is one opening of the artifact, and the opening no longer reads the file through** (`src/io/artifact_reader.hpp`).
A reader used to load the node table, the blob index and, on a bucketed artifact, every hand-to-row map before the first number was looked at: 0.96 s for a 0.69 GB Pot-Limit Omaha flop (its maps are 0.52 GB of it), 1.28 s for a 1.56 GB three-way hold'em flop (its node table is 0.42 GB) and 0.25 s for a 5.4 GB heads-up hold'em flop, on every process.
It now reads a node record by the page of the table that holds it, a bucket map when a node on that board is read, and the blob index at the first blob, so all three forms of `spot` open in milliseconds.
A bucketed artifact still takes one pass over its node table's bytes, at the first per-hand read, to number its decisions.
Measured on kept artifacts with eight threads against the level-at-a-time walk it replaces, eight readers (`docs/plo-plan.md`, "Reading a street in one process", has the tables):

| Street | Decisions, documents | Level-at-a-time walk | `--street` |
|---|---|---|---|
| Pot-Limit Omaha turn, 1.12 GB bucketed flop | 10, 50 | 6.00 s | 0.67 s |
| Pot-Limit Omaha turn, 0.69 GB bucketed flop (211,876 hands a seat) | 8, 40 | 9.32 s | 0.98 s |
| Heads-up hold'em river, 5.38 GB per-hand flop | 10, 30 | 1.70 s | 0.14 s (0.05 s by the engine's clock) |
| Three-way hold'em turn, 1.56 GB bucketed flop | 33, 99 | 11.79 s | 0.41 s |

### `engine rate`

```
engine rate <config.json> [--checkpoint <file.htck>] [--deals N[,N...]] [--max-seconds S]
            [--ev-deals N] [--seed S] [--batch B] [--lanes L] [--responder <config.json>]
            [--cold] [--exact] [--threads T] [--memory-limit-gb G] [--out <path>]
```

A rating for sampled solves that have no exact best response (four or more hold'em seats, three or more PLO seats): a **trained** best response.
It reads the solve's checkpoint (`output.checkpoint_path` or `--checkpoint`; an artifact will not do, its strategy is quantized and it holds no regrets), freezes every seat but one at the solve's average strategy and trains the remaining seat alone with the same pinned-hero MCCFR, for every seat at once.
At each mark of `--deals` it values the responders on fresh deals and prints the summed gain.

**That number is a lower bound on the solve's nashconv, within the row layout the responder uses, and never an estimate of it.**
Any strategy a seat could switch to earns at most what its best response earns, so the true figure is at least this and may be far more; a responder that shares the solve's buckets cannot see what the buckets hide.
The bound rises with the responder's deals, so the output is a curve and a single point of it says little.
`exploitable_lower_bound` is the nashconv bound divided by the seats, and `pct_of_pot` that over the pot: the same units as the exact figure a three-seat hold'em solve is rated in.

- The responder starts **warm**: as the solve itself (its regrets and sums, its deal count), carried on with the other seats frozen. Its first point, at no deals, is the solve's own average with each row played pure. `--cold` starts from nothing, and so does `--responder`, which lends another config's `algorithm.sampled` as the responder's row layout (a row a hand where the solve was bucketed, say).
- Each row is read out **pure** (the action its average weights most), since a best response is pure; `mixed` in each point is the same responder's average strategy, beside it as a check.
- `--exact` runs the exact best response first where the game has one (two seats, three hold'em seats), which is how the bound is gated: `docs/roadmap.md`, "A trained best response".
- JSON goes to stdout or `--out`, progress to stderr. Deterministic at any thread count for a given `--lanes`, `--batch` and `--seed`.

## Config reference

See the commented `configs/example_river_hu.json`. Summary:

| key | meaning |
|---|---|
| `game` | `nlhe` (any 3/4/5-card root board), `plo` (Pot-Limit Omaha: heads-up from a 4- or 5-card board, the turn or the river, exact on the vectorized core; from a 3-card board, the flop, on the sampled core only, with a pinned hero, external sampling and hand buckets, for two to six players, each with its own stack past two; `bet_sizing` for every street the tree bets on), `nlhe_preflop` (multiway jam/fold), `kuhn`, `leduc`. `engine capabilities` is the authoritative list |
| `board`, `pot`, `chip_scale` | the root board (the game says how many cards it may hold); root pot in chips; chips per display unit (100 = 1bb) |
| `players[]` | seat label, stack (chips behind), range string or `@file:` |
| `bet_sizing.<street>` | per seat: `bets`/`raises` (and OOP `donks`) as %-of-pot lists, plus `no_3bet` (that seat never makes the street's third aggression) and `add_allin` (PioViewer's AddAllin box: also offer an all-in beside a NON-EMPTY list); `allin_threshold`, `max_raises` (every aggressive action on the street counts, the opening bet included, so it equals PioViewer's `CapPerStreet` for any cap of 1 or more), `add_allin_max_pot_ratio` (PioViewer's AddAllinOnlyIfLessThanThisTimesThePot / 100: the added all-in only when `stack - current bet <= ratio * (pot + amount faced)`; 0 = no cap; an explicit `10000` size is never capped) and `merge_similar_pct` (drop a size within this % of the pot-after-call of the next larger kept size; 0 = off) are street-wide. The three Pio-parity keys default off and leave an existing config's tree and hash unchanged; `tests/test_pio_parity.cpp` checks the tree against PioViewer's own scripts in `watcher/fixtures/pio_trees/` |
| `algorithm` | `update`: `rm` \| `cfr_plus` \| `dcfr` (+ `dcfr.alpha/beta/gamma`; default DCFR, linear averaging). `family`: `vectorized` (default, exact gradient) \| `sampled` (the deal-sampling core: one concrete deal per iteration, `sampled.{seed, batch, lanes, symmetry}`). The sampled family runs preflop and heads-up postflop; on postflop it needs `isomorphism: false` (no iso redirect yet) and FEW lanes - each lane holds a full copy of solver storage, so the default 16 blows a turn tree past 12 GB - with large batches, and it ignores `update` (linear discount by iteration) |
| `qre` | `mode: "nash" \| "qre"`; for `"qre"`, `lambda` (per seat, in 1/chips - a scalar broadcasts) and optional `anneal: {factor, full_at}`. A QRE solve stops on the **QRE gap**, not on plain exploitability - see below |
| `agents` | `partition` (identity only this pass), `payoff_weights`, `collusion` (reserved) |
| `budget` | `iterations` (a TOTAL when resuming from a checkpoint), `target_nashconv` (chips, early stop), `checkpoint_every`, `max_seconds` (wall-clock ceiling for the whole run: stops cleanly and still writes the artifact, stamping `stopped_reason`) |
| `solve` | `id` (names the solve so it can be continued; default derived from the spot), `resume` (`auto` \| `never` \| `require`; under `auto` a checkpoint that exists but cannot be continued is refused, not overwritten), `rebase` (allow extending the baseline, which restarts the team phase). An unaware team's baseline is keyed by the spot alone (`dry-run` prints both ids), so every team on a spot shares it and a no-team solve of the spot resumes it |
| `memory_limit_gb` | fail-fast ceiling for the pre-solve estimate |
| `output` | artifact path, `strategy_quantize_u8`, `ev_float32` (default true), `rollups_169`, and for the sampled family `checkpoint_path` / `checkpoint_dir` - a solver checkpoint the next run resumes from, so a long solve can be done in chunks |
| `threads` | workers: `0` = one per hardware thread, negative = leave that many cores free. Results are **bitwise identical at any thread count** - the traversal forks sibling subtrees but folds every child back serially and in order |

Range grammar: comma-separated `token[:weight]`, tokens are classes (`AA`, `AKs`, `T9o`) or explicit combos (`AhKd`); weights in `[0,1]`. `TT+` / `A5s-A2s` shorthand is not supported yet.
