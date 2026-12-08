# HoldemTools engine artifact format (`.hta`), versions 1 and 2

This document is the contract for the engine's solve artifact.
It is versioned: **any** layout change bumps the format version and updates, in one commit: this spec, the C++ writer (`src/io/artifact_writer.cpp`), the C++ reader (`src/io/artifact_reader.cpp`), the C# reader (`backend/Services/EngineArtifacts/EngineArtifactReader.cs`), and the committed fixture pairs (`backend/Tests/Fixtures/engine/tiny_river.hta` + `.golden.json`, regeneration commands in `engine/configs/fixtures/tiny_river.json`, and `tiny_plo_river.*` beside them from `engine/configs/fixtures/tiny_plo_river.json`).

## Versions

Two versions are current, and they differ in exactly one thing: the width of a hand-dictionary id.

| version | dictionary id | written for |
|---|---|---|
| 1 | `u16` | every game whose hand ids fit sixteen bits: hold'em (1,326 combos), the jam/fold preflop game, the toy games |
| 2 | `u32` | Pot-Limit Omaha, whose 270,725 four-card hands do not |

Every other byte of a version 2 file means what it means in version 1, so this document describes both and marks the one place they part.
The writer picks the version from the game, not from a setting: **a hold'em or toy artifact is still version 1, byte for byte what it was before version 2 existed**, and its fixture pair does not regenerate.
Both readers accept 1 and 2 and refuse anything else.

This is a version rather than a flag bit on purpose.
A flag bit is for a variant an older reader can safely not know about, and neither reader refuses a bit it does not know; an older reader given wide ids under a flag would read each one as two sixteen-bit ids and go on, with the wrong hands under every number.
An unknown version is refused at the header.

## Global rules

- All integers are **little-endian**. The writer asserts a little-endian host at compile time; there is no big-endian variant.
- Sections are 8-byte aligned; node blobs are 64-byte aligned. Padding bytes are zero.
- All floats are IEEE 754 (`f32` = binary32, `f16` = binary16).
- Chip amounts are signed 64-bit integers unless stated otherwise.
- The file is designed for range reads: a reader bootstraps with three reads (header, metadata, index) plus two small sections (node table, hand dictionaries), and then any node's data is **one** contiguous range read. This maps 1:1 onto ADLS Gen2 HTTP Range requests.

## Layout overview

```
[header 64B] [node table] [hand dictionaries] [node blobs ...] [metadata JSON] [index]
```

Section positions are discovered through the header (metadata, index) and the metadata's `sections` directory (node table, hand dictionaries); nothing but the header is at a fixed offset.

## Header (64 bytes, offset 0)

| offset | size | type | field |
|---|---|---|---|
| 0 | 8 | bytes | magic `"HTENGART"` |
| 8 | 4 | u32 | format version = 1 or 2 (see "Versions") |
| 12 | 4 | u32 | header size = 64 |
| 16 | 4 | u32 | flags |
| 20 | 4 | u32 | reserved (0) |
| 24 | 8 | u64 | metadata offset |
| 32 | 8 | u64 | metadata length |
| 40 | 8 | u64 | index offset |
| 48 | 8 | u64 | index length |
| 56 | 8 | u64 | reserved (0) |

Flags: bit 0 = strategy stored as `u8` (else `f32`); bit 1 = EVs stored as `f16` (else `f32`, the default - f16 is an opt-in size optimization); bit 2 = node blobs carry a trailing 169-class rollup block; bit 3 = BUCKETED blobs (see "Bucketed export" below).

Flag bits and optional sections are how this format carries variants without a version bump: an artifact without a given bit is byte-for-byte what it was before the bit existed, and both readers resolve sections by name and ignore names they do not know.
The version bumps when an EXISTING byte changes meaning.

The index is written last and the header is patched by seeking back to offset 0 (which is why `ArtifactStore` has `seek`).

## Metadata (UTF-8 JSON)

One JSON object. Fields (all present unless marked optional):

- `solver_version`, `format_version`, `config_hash` (SHA-256 hex of the canonical config dump), `config` (the full parsed config, embedded), `game`.
- `engine_build` - the short id of the last git commit that touched what the binary is built from (`src/`, `CMakeLists.txt`, `cmake/`), suffixed `-dirty` when those had uncommitted changes, `"unknown"` without git (additive, no format version bump; absent on artifacts written before 2026-11-16).
  `solver_version` is a static semantic version, so this is the key that tells whether two artifacts came from the same engine code.
- `mode` - `"nash"` or `"qre"`. A QRE solve and a Nash solve must be distinguishable downstream; the validation harness refuses `"qre"`.
- `lambda` - per-seat λ array (in 1/chips) for QRE solves, `null` for Nash.
- `final_qre_gap_chips`, `final_qre_gap_pct_pot` - per-player exploitability measured in the entropy-augmented game, which is what a QRE solve converges on and stops against. `null` on a Nash solve. `final_nashconv` / `final_exploitable_*` stay the PLAIN measurement of the same strategy; on a QRE solve that number plateaus at a λ-dependent floor by design, so both travel and a consumer should show the plateau rather than report it as a failure to converge.
- `iterations`, `final_nashconv` (chips), `ev_chips` (per-seat root EVs; they sum to the root pot).
- `solved` (2026-09-20) - what "solved" means for this artifact in one object: `stopped_reason` (`"budget"` when the loop ran its whole iteration budget, else `"time_budget"` or `"cancelled"`), `target_exploitable_pct` (`null` when none was set), `last_exploitable_chips` / `last_exploitable_pct_pot` / `measured_at_iteration` / `measured_at_solve_s` (the LAST best response actually measured and where on the solver clock; `null` where none is possible - teams, 4+ seats), and `reached` (`true` when a target was set and the last measurement met it, `null` without a measurement). `convergence` is the whole curve; this is the one line a consumer reads first.
- `sampled` - `null` on the vectorized core; otherwise `seed`, `batch`, `lanes`, `ev_deals`, and since 2026-09-20 `hero` (`"vectorized"` | `"pinned"`), `update` (`"chance"` | `"external"`) and `deal` (`"uniform"` | `"range"`): the shape of the sampled walk, so a reader can tell a Monker-shaped pinned solve from a vectorized-hero one without re-reading the config.
- `abstraction` (bucketed solves) - the method and counts, `bins`, `seed`, `board_isomorphism`, and since 2026-09-20 `tiers` and `preset` (`"monker"` or `null`), beside the storage summary (`storage_rows`, `storage_groups`, `canonical_boards`, `symmetric_images`) and the assignment `fingerprint`.
- `partition` (seat->agent), `payoff_weights` (`null` = identity), `collusion` (`{mode, p}`).
- `multiway_no_nash_guarantee` - `true` whenever the game has 3+ seats. CFR converges to the coarse correlated equilibrium set there, not necessarily Nash; consumers must not over-trust multiway results.
- `per_hand_ev` - whether the per-hand `ev` and `action_ev` columns in the node blobs mean anything.
  `false` when the game has no vectorized terminal (4+ seats), where there is no per-hand value to carry up and the export leaves those columns at zero.
  A zero that cannot be told apart from a real EV is worse than no number, so `dump-json` omits the keys entirely on such an artifact and a consumer should do the same.
  Absent on artifacts written before 2026-09-07; every one of those is a vectorized solve and so carries EVs.
- `team` - `null` without a hand-sharing team; otherwise `seats`, `awareness`, `ev_chips`, the baseline fields, and `strategy_export: "marginal_over_partner"`: a team seat's per-hand strategy blob and 169 rollup are marginals over the partner's hand.
- `team_rollup` (with a team) - per team decision node, keyed by node id: the conditioned chart as reach-weighted `freq[partner class][own class][action]` for the first `num_actions - 1` actions, conditioned TEAM `ev[pc][oc][action]` (`null` where unreached) and `partner_reach[pc]` relative to the node's most-reached partner class.
- `team_joint` (with a team; engines from 2026-09-03) - the exact joint strategy the rollup is marginalized from, keyed by real cards.
  `orbit_count` orbits of the ORDERED (own hand, partner hand) pair under simultaneous suit permutation (93,769 on a full range).
  `orbits` is base64 of `u8[4 * orbit_count]`: one representative pair per orbit in orbit-id order as `own hi, own lo, partner hi, partner lo` card codes (`rank * 4 + suit`, ranks `0..12` = `2..A`, suits `c,d,h,s`).
  `nodes[node id]` = `{actor, partner, num_actions, freq, weight, weight_max, ev, ev_scale}`: `freq` is base64 `u16 LE[orbit_count * (num_actions - 1)]` divided by 65535 (the first actions; the last is one minus the rest); `weight` is base64 `u16 LE[orbit_count]`, the row's reach mass relative to `weight_max` (0 = never reached; `weight_max` itself is an ITERATION-WEIGHTED mass - the solver's store holds sums weighted by the batch end iteration and never rescales - so it is only meaningful relative to `weight`, never across solves or iteration counts); `ev` is base64 `i16 LE[orbit_count * num_actions]` times `ev_scale` in TEAM chips, with `-32768` meaning no data.
  A consumer keys a row by canonicalizing any (own, partner) card pair under the 24 suit permutations and matching the canonicalized representative; summing rows over each orbit's member pairs with these weights reproduces `team_rollup`, which `tests/test_team_preflop.cpp` asserts.
- `wall_time_s` (the iterate + best-response loop only), `setup_time_s` (tree build and showdown tables, before the first iteration), `threads` (workers the solve actually ran on - a wall time is not comparable to another solver's without it).
- `convergence` (optional; engines from 2026-09-07, absent on team solves) - every exploitability checkpoint THIS run measured, as parallel arrays `iteration[]`, `elapsed_s[]` (the loop clock, iterating and measuring), `solve_s[]` (seconds inside the solver alone - the like-for-like axis between cores, since the check cadence is the caller's choice), `nashconv[]`, `exploitable_chips[]`, plus `points`, `total_points` and `stride`: past ~2000 checkpoints the trace is thinned by a fixed stride that always keeps the last point.
- `sampled` (`null` on the vectorized family) - `seed`, `batch`, `lanes`, and `ev_deals`, the number of deals the root-EV pass actually walked (bounded by a node-visit budget on big trees).
- Memory, three numbers because they answer different questions:
  - `peak_rss_bytes` - peak resident bytes for the WHOLE run, sampled after the export pass that builds this file. That pass holds one record per decision node alive at once, so on a flop tree it costs more than the solve did; this is the figure a box has to be able to hold.
  - `peak_commit_bytes` - peak private commit for the same run, or 0 on platforms that do not expose it (POSIX). The OS trims a working set under memory pressure and commit does not, so where the two disagree this is the honest one.
  - `solve_peak_rss_bytes` - peak resident bytes at the end of the solve loop, before anything is written. This is the number comparable against another solver's reported footprint (PioSolver's is read straight after its own solve) and against the solver terms of the memory estimate.
- `board` (as configured, e.g. `"Qs Jh 2h 8d 6c"`), `chip_scale`, `pot`, `effective_stack` (optional), `seats` (labels, seat 0 = OOP first to act).
- `node_count`, `decision_node_count`, `hand_universe` (`"nlhe_combos_1326"`, `"plo_hands_270725"` or `"toy"`). It says what a dictionary id names, and so how to print one: a 1326 combo index, a PLO hand index, or a bare number.
- `hand_abstraction` (engines from 2026-09-11) - `true` when the sampled core solved with per-board hand buckets (`algorithm.sampled.abstraction`); `abstraction` then echoes the config (`method`, `flop`, `turn`, `river`, `bins`, `seed`, `board_isomorphism`) beside `storage_rows`, `storage_groups`, `canonical_boards`, `symmetric_images` and the assignment's `fingerprint`.
  In the per-hand export the blobs are still per hand (the solver expands each bucket's row to its member hands), so hands that share a bucket carry identical rows; consumers need not care.
- `export` - `"per_hand"` (this document's default layout) or `"bucketed"` (below). Absent on artifacts written before 2026-09-11, all of which are per hand.
- `sections`:
  - `node_table`: `{offset, length, record_size, count}`.
  - `hand_dicts`: array of `{seat, offset, length, count}`. Each dictionary is the seat's hand universe - one canonical hand id per solver hand (`u16` in version 1, `u32` in version 2), in ascending canonical order - so **a dictionary position and a solver hand index are the same number**, and the per-node sparse `idx` arrays are positions into it. The universe holds only combos some seat can actually hold (non-zero range after board removal), so a narrow-range solve has a short dictionary; do not assume it covers every board-legal combo.

## Card and combo encoding

- Card code = `rank * 4 + suit`; rank `0..12` = `2..A`, suit `0..3` = `c,d,h,s`. Card 51 = As, card 0 = 2c.
- **Canonical 1326 combo order**: pairs `(hi, lo)` with `hi > lo`, sorted by `hi` descending, then `lo` descending. Index 0 = AsAh, 1 = AsAd, 2 = AsAc, 3 = AsKs, ..., 1325 = 2d2c. Combo strings print the higher card first (`"AsAh"`).
- **Canonical PLO hand order** (`hand_universe: "plo_hands_270725"`): the same rule one card count up. A hand is four distinct cards written highest first, `c0 > c1 > c2 > c3`, and hands sort descending as those tuples, so index 0 = AsAhAdAc, 1 = AsAhAdKs and 270,724 = 2s2h2d2c. In closed form `index = C(52,4) - 1 - (C(c0,4) + C(c1,3) + C(c2,2) + C(c3,1))`, with `C(n,k) = 0` for `k > n`. Hand strings print the cards in that order (`"AdAcTdTc"`).
- **169-class grid order** (rollups): 13x13 row-major with rank order A..2 descending. Row i, column j: `i == j` pair, `i < j` suited, `i > j` offsuit. Index = `i * 13 + j`. Index 0 = AA, 1 = AKs, 13 = AKo, 168 = 22.

## Node table

`count` fixed-width records of `record_size` (= 80) bytes, ordered by node id (node ids are dense `0..count-1`, root = 0, children of a node contiguous):

| offset | size | type | field |
|---|---|---|---|
| 0 | 4 | u32 | node_id |
| 4 | 4 | u32 | parent_id (`0xFFFFFFFF` = root) |
| 8 | 1 | u8 | kind: 0 decision, 1 chance, 2 terminal |
| 9 | 1 | u8 | action_kind (edge from parent): 0 root, 1 fold, 2 check/call, 3 bet, 4 deal |
| 10 | 1 | u8 | street: 0 preflop, 1 flop, 2 turn, 3 river |
| 11 | 1 | u8 | terminal_kind: 0 none, 1 fold, 2 showdown |
| 12 | 2 | u16 | actor seat (`0xFFFF` = none) |
| 14 | 2 | u16 | num_children |
| 16 | 4 | u32 | first_child (`0xFFFFFFFF` = none) |
| 20 | 2 | u16 | fold_winner (`0xFFFF` = n/a) |
| 22 | 2 | i16 | dealt_card (-1 = n/a) |
| 24 | 8 | i64 | action_amount - for bet/call edges, the **actor's cumulative street commitment after the action** in chips. For river-only solves street-cumulative equals postflop-cumulative, which is exactly the frontend's `bNNN` label convention. |
| 32 | 8 | i64 | pot (total chips in the middle, dead money included) |
| 40 | 36 | i32[9] | per-seat post-root commitment (side-pot input; unused seats 0) |
| 76 | 4 | u32 | reserved (0) |

There is deliberately no `folded_mask` field, because it is derivable and a redundant copy could disagree with the tree: a fold edge carries `action_kind == 1`, and its PARENT record names the seat that made it, so one walk down from the root reconstructs the alive set at every node.
That matters from three players up, where a fold does not end the hand and `fold_winner` is only meaningful at a `terminal_kind == 1` leaf.

## Hand dictionaries

One per seat, in seat order: `u32 count` followed by `count` universe ids in hand order, each a `u16` in version 1 and a `u32` in version 2, so a dictionary's `length` is `4 + 2 * count` or `4 + 4 * count`. For hold'em the ids are canonical 1326 combo indices, for PLO canonical PLO hand indices, and for toy games `0..H-1`; the dictionary lists the hands some seat can hold, as described under `sections` above. Per-node sparse arrays index **into the dictionary** (positions), not into the universe.

## Node blobs (decision nodes only)

Located via the index; 64-byte aligned. Layout:

```
u16 num_seats  u16 num_actions  u16 actor_seat  u16 reserved
u32 count[num_seats]                     // sparse hand counts per seat
per seat s (in seat order):
  u32 idx[count[s]]                      // positions into seat s's dictionary
  f32 reach[count[s]]                    // seat s's reach at this node
  EV  ev[count[s]]                       // conditional per-hand EV (see units)
actor only:
  STRAT strategy[count[actor] x num_actions]   // row-major by hand
  EV    action_ev[count[actor] x num_actions]  // conditional EV of each action
rollup block (only when flag bit 2 set; never on a PLO artifact, which has no 169-class grid):
  169 x { f32 class_weight; f32 class_ev; u16 freq[num_actions] (scale 10000) }
```

- `EV` cells are `f32`, or `f16` when flag bit 1 is set. `STRAT` cells are `u8` (probability x 255, rounded) when flag bit 0 is set, else `f32`.
- **Sparseness**: a hand appears iff its reach at the node exceeds `1e-6`. Hands with positive range that never reach a node are absent there.
- **Strategy renormalization rule**: readers must renormalize each quantized row to sum 1; an all-zero row decodes as uniform.
- **EV units and reference**: `ev` and `action_ev` are conditional per-hand EVs in chips: the expected share of the final pot minus **all** of the seat's post-root contributions, including chips it committed before this node. `action_ev[h][k]` is the same quantity evaluated at child `k` - Pio's "actor's calc_ev at the child node".

  This is **PioSolver's `calc_ev` convention**, deliberately: the viewer's schema-4 bundles carry Pio's numbers for every board the Pio watcher solved, so the same field must mean the same thing no matter which solver produced a board. At a street root (nothing committed yet) both seats' EVs sum to the node pot; deeper in a street they sum to pot minus the committed chips.

  The alternative convention - treating already-committed chips as sunk and not subtracting them - reads more naturally hand-by-hand but is **wrong for this format**. It agrees at the root, which is exactly why a river-only solve looks fine under it, and then diverges by precisely the actor's commitment at every node past the street root.
- **Rollup aggregation rule** (matches `watcher/extraction.py`): class frequency = reach-weighted mean of the actor's per-hand action frequency; when the class carries zero reach the plain mean over its present combos is used. `class_ev` is the reach-weighted mean per-hand EV, 0 when weightless. Rollups are derived data - readers must be able to recompute them from the arrays above when the flag is absent.

## Bucketed export (flag bit 3)

`output.export: "bucketed"` on a solve with `algorithm.sampled.abstraction` writes the solver's rows as they are stored - one strategy blob per storage GROUP (a bucket map's rows, shared by every suit-relabeled runout that maps onto it) - instead of a per-hand blob per decision node.
It exists because the per-hand export of a 2.8 million decision node flop tree is a 130 GB export pass and a 160 GB file; the bucketed file is the store's cell count in bytes.
Nothing past the readers ever sees a bucket: `ArtifactReader` (C++) and `EngineArtifactReader` (C#) expand a node's rows to per-hand rows through its map and derive every seat's reach from the root, so `dump-json`, the rollups and the `.htc` path see the per-hand shape above.

Layout additions, all located through `metadata.sections`:

- `sections.bucket_map` `{offset, length, maps, hands, groups, decision_count}`, 8-byte aligned:
  `u32 maps; u32 hands; u16 row_of[maps x hands]; u32 groups; u32 rows[groups]; u32 decision_count; per decision node (dense decision index, i.e. node order) { u32 group; u32 map }`.
  `row_of[map][hand]` is the storage row hand `hand` (a position in the seat dictionary) reads at any node using that map; a suit-relabeled runout has its own map, already composed, so no permutation travels.
- `sections.root_reach` `{offset, length, seats, hands}`: `u32 seats; u32 hands; f32 reach[seats x hands]`, each seat's starting range over its dictionary. The root has no per-hand blob in this mode, and this is what reach derivation starts from.
- Blobs: one per GROUP, 64-byte aligned, keyed in the index by GROUP id (the `node_id` field), `u16 num_seats  u16 num_actions  u16 actor_seat  u16 1;  u32 rows;  STRAT strategy[rows x num_actions]` (row-major by row, `u8` or `f32` per flag bit 0, renormalized on read).
  No reach, no per-hand EV, no rollup block: `per_hand_ev` is `false` and the rollup is derived data.
- **Row EVs** (engines from 2026-12-08, a solve with `algorithm.sampled.row_ev`): the fourth `u16` of the blob header is the blob's kind, `1` for the layout above and `2` when the strategy is followed by `zero padding to a multiple of 4 bytes from the blob's start;  f32 ev[rows x num_actions];  f32 weight[rows]` (the EVs row-major like the strategy, always `f32` whatever flag bit 1 says).
  `ev[row][a]` is the mean, over the sampled deals that reached the row, of the actor's value for taking action `a` there and then playing as the solve was playing, in chips and in the per-hand EVs' convention (the seat's share of the final pot minus what it puts in after the root).
  `weight[row]` is the row's share of all the dealt weight: times `metadata.row_ev.deals` it is about the number of deals behind the row's EVs, which is what a reader judges their noise by; a row no deal reached has weight 0 and EVs of 0, which are not values.
  They are the ACTOR's rows only: the other seat has no EV at the node.
  `metadata.row_ev` says they are there: `{kind: "sampled_row_mean", deals, units: "chips", convention}`. Without it every blob is kind 1.
  A reader from before them reads a kind-2 blob as it read kind 1: it never looked at the kind, and it takes the strategy by its length and stops.

Reading a decision node: `group` and `map` come from the bucket map entry at the node's decision index; the blob's row `row_of[map][h]` is hand `h`'s strategy row.
Reach at a node is the root reach times, at every decision ancestor, the actor's expanded row entry for the action taken, and zeroed at every chance ancestor for hands holding the dealt card (the dictionary names the cards).
That is exactly what the per-hand export pass computes, so a per-hand and a bucketed export of the same solve agree hand for hand (`tests/test_abstraction.cpp` asserts it).
With row EVs, `ArtifactReader` gives each of the actor's hands its row's action EVs, and as the hand's EV their mean under the row's strategy; a hand whose row no deal reached reads NaN, and so does every hand of the other seat (`tests/test_row_ev.cpp`).
The C# reader does not read them.
The 169 rollup is recomputed by the rule above with class EV 0.

## Index (at EOF)

`decision_node_count` entries of 24 bytes, sorted by node_id ascending (bucketed export: one entry per storage group, sorted by group id):

| offset | size | type | field |
|---|---|---|---|
| 0 | 4 | u32 | node_id |
| 4 | 4 | u32 | reserved (0) |
| 8 | 8 | u64 | blob offset |
| 16 | 8 | u64 | blob length |

Chance and terminal nodes have no blob and no index entry; their data lives entirely in the node table.
