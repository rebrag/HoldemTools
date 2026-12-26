# Pio watcher - the postflop pipeline's producer side

Runs on Josh's PC (Windows, requires PioSOLVER).
Polls ADLS for game-tree configs uploaded by the HoldemTools API, solves each with PioSOLVER, extracts the solved tree, and uploads the solution blobs the frontend consumes.
Nothing in the monorepo imports this code; it lives here so the whole pipeline - frontend upload, watcher solve/extract, frontend consumption - is visible in one repo.

Snapshot-copied from the (now archived) `rebrag/GTOLite-Helper-Script` repo, which keeps the full history.

## What it does

`watch_adls_and_run_pio_headless.py` discovers game-tree solve requests, solves each with PioSOLVER, then extracts and uploads:

- gzipped **street bundles** to `piosolutions/{stacks}/{node_name}/{board}/streets/{seedSuffix}.json.gz` (flop + all turn streets precomputed at solve time; rivers extracted on demand via the `noderequests/` queue and `POST /api/noderequests`)
- a per-board `manifest.json` (schema 4: streets map, seats, preflop context, effective stack, solve stats)
- an upserted entry in `piosolutions-index.json` at the container root (the frontend's "Solved flops" library)

The **flop bundle and manifest are published as soon as the flop walk finishes**, before the turn sweep, so a user can open the board minutes before the full extraction completes; bundle uploads run in parallel (`PIO_UPLOAD_WORKERS`).

### Gametree discovery: queue mode vs blob mode

With `HOLDEMTOOLS_API_BASE` + `WATCHER_API_KEY` set in `.env`, the watcher claims jobs from the backend's **SolveJobs queue** (`POST /api/solvejobs/claim`, authenticated by the `X-Watcher-Key` shared secret) and reports status transitions (`Solving -> Extracting -> Uploading -> Done/Failed`) plus a heartbeat while a job runs, which is what drives the frontend's live pending card and queue positions.
`POST /api/gametrees` writes both the blob and a Queued job row, so jobs survive watcher restarts and UTC-midnight boundaries, and failures surface to the user instead of timing out silently.
A watcher that stops heartbeating for 5 minutes has its job requeued once, then failed with "watcher timed out".

Without those env vars the watcher falls back to the legacy **blob mode**: polling `gametrees/<today UTC>/` directly (`WATCHER_USE_QUEUE=0` forces this as the rollback switch).
Node requests are blob-driven in both modes, and are checked between every solve so a browsing user's river click never waits behind a queued batch.

## Schema 4: per-combo data

Schema 3 uploaded only the 169 hand-class averages. That is all the range matrix
needs, but it is not enough for the per-combo hand breakdown: combos of one class
routinely play different mixes, because their blockers differ.
On a real solve, `A5s` split 44.4 / 74.9 / 47.1 / 40.4 percent bet across its four
combos - collapsing that to one class average is what made every breakdown tile
identical.

Each decision node now also carries:

| Field | Source | What it is |
|---|---|---|
| `combos.{oop,ip}` | `show_range`, `calc_eq_node`, `calc_ev` | per-combo reach weight, equity, EV and matchups, for combos the seat can actually hold |
| `combos.strategy` | `show_strategy` | per-combo action frequencies for the acting seat |
| `combos.action_ev` | `calc_ev` on each child | per-combo EV of each action, which makes per-combo EV loss derivable |
| `seat_stats` | aggregated from the above | range-wide EV / equity / **weighted** combo count per seat |
| `global_freq` | `calc_global_freq` | how often the node is reached (0 marks a line that never happens) |

The per-combo arrays are fixed-point integers indexed against the bundle's shared
`hand_order`, and only combos with non-zero weight are emitted.
Divide by the matching entry in `combos.scale`.
This costs about 3.4x the bundle size (a flop street went from 58 KB to 198 KB
gzipped) and about 0.1s of extra solver time per street.

`summary` additionally carries `mes_oop` / `mes_ip` from `calc_results`, so the gap
to the solved EVs shows how converged a board is.

Equity realization (EQR) and per-combo EV loss are deliberately **not** uploaded -
both are ratios of values already present, so the frontend derives them
(`frontend/src/lib/solver/comboDetail.ts`).

Boards solved under schema 3 keep working; they simply have no `combos` block and
the breakdown falls back to class averages.
Run `python reextract.py --all` to regenerate them from the local `.cfr` files
without re-solving.

The full `.cfr` save stays local in `C:\PioSOLVER\Solved` under a name unique per (stacks, line, board), tracked by `registry.json` and capped by an LRU disk budget (`PIO_CFR_MAX_GB`, default 150 GB).

**Schema note:** `extraction.py` is the source of truth for the manifest / street-bundle / node-doc shapes consumed by `frontend/src/lib/solver/postflopLibrary.ts` and `frontend/src/lib/solver/postflopClient.ts`.
The tree-config text the watcher receives is built by `frontend/src/lib/solver/treeConfig.ts` `buildTreeConfigText` (`#Range0#` = OOP, `#Range1#` = IP, `#ICM.Stacks#` OOP-first), with the values coming either from a preflop-sim line (`handleActionClick.ts`) or from a recorded hand (`frontend/src/pages/handhistory/create/solveBridge.ts`).
**Money units:** a preflop-sim solve is denominated in big blinds at 100 Pio chips each, the way this pipeline always was.
A hand-history solve is denominated in the recorded hand's **own money**, multiplied by a per-board `ChipScale` (a power of ten) only because Pio needs whole chips - the scale is picked so every amount stays integral and the pot keeps at least ~500 chips, which is what stops percentage bet sizes rounding coarsely.
The watcher echoes it into the manifest as `chip_scale`; **absent means the old bb convention**, so every board solved before this keeps rendering correctly.
Folder tokens follow the same unit, so a hand-history board reads `750SB_2000UTG` rather than the same hand's big-blind count.

Hand-history uploads also carry an optional `Seats` list (pos, name, flop-time stack in `ChipScale` chips, folded, hero, known hole cards) and a `BigBlind` (the hand's big blind in its own money); the watcher echoes them as `seat_meta` / `hand_bb` so the solutions viewer can show the real table (names, stacks, cards) and offer a chips/bb display toggle.

## Files

| File | Role |
|---|---|
| `watch_adls_and_run_pio_headless.py` | The watcher. The only entry point to run for solves. |
| `api_client.py` | SolveJobs queue client (claim, status reports, heartbeat). No pywinauto/Azure imports, so it runs anywhere for testing. |
| `extraction.py` | Tree walk, 1326-to-169 aggregation, doc/manifest/bundle builders. The one schema-4 definition for both solvers. |
| `adls_store.py` | ADLS uploads + library index upserts. |
| `publish.py` | The publish sequence both watchers share: bundles for unpublished streets, parallel upload, manifest merge, index entry out (the caller decides who writes the index). |
| `artifact_registry.py` | Local solve-artifact LRU disk budget (`registry.json`) with a lock and pinning; any extension. |
| `cfr_registry.py` | The `.cfr` flavour of the registry (same file names and `registry.json` as always). |
| `ht_solve_watcher.py` | The headless htsolver worker for the SolveJobs queue (see below). No Pio, no GUI. |
| `ht_bundles.py` | The one adapter from `engine dump-streets` to `extraction.py`'s builders; also `python ht_bundles.py export` for local viewing. |
| `plo_spots.py` | How a solved Pot-Limit Omaha river is published: the walk over its decisions, the documents asked of `engine spot` at each, and the storage layout the API serves them from. Pure apart from the `spot` callable it is handed. |
| `range_presets.py` | A PLO seat that names a range preset instead of carrying a range: fetch the range by its hash, check it, cache it, and hand the engine an `@file:` range. Pure apart from the file-system client it is given. |
| `engine_proc.py` | engine.exe child-process helpers (streamed output, deadline, cooperative stop, CPU affinity) shared by both htsolver watchers. |
| `requirements-ht.txt` | Pio-free dependencies for the htsolver worker and the test suite. |
| `deploy/` | Putting the htsolver worker on a Windows Server box: `install.ps1`, `update.ps1`, `bench.ps1` and the runbook (`deploy/README.md`). |
| `fixtures/pio_trees/` | PioViewer-generated tree scripts. The engine's tree builder is tested line for line against them (`engine/tests/test_pio_parity.cpp`). |
| `tests/` | pytest suite (fakes only, runs in `.github/workflows/watcher-ci.yml`), including a golden that pins the Pio path's schema-4 output. |
| `reextract.py` | Regenerate bundles from local cfrs without re-solving (`--all`). |
| `pio_headless_from_block.py` | Headless tree build via UPI from a config block (used by `run_one.py`). |
| `pyosolver.py` | Vendored from github.com/weston/pyosolver (no PyPI package, no upstream LICENSE). |
| `run_one.py` | Dev harness: solve a single hardcoded config block. |
| `test_flop_walk.py` | Smoke-tests the street walk against a local `.cfr`, no ADLS. |
| `test_pyosolver_load.py` | Smoke-tests UPI startup / cfr load. |
| `engine_compare.py` | htsolver vs Pio validation harness (see below). |
| `engine_compare_watcher.py` | Queue-driven runner for `/compare` jobs (see below). |
| `bench_boards.py` | Sweeps a fixed set of turn and river boards through both solvers and prints the time/memory table. How the chance-node cost was measured. |

## Prerequisites

- `pip install -r requirements.txt`
- Copy `.env.example` to `.env` and fill in `AZURE_STORAGE_CONNECTION_STRING` (storage account `jrgmonkerdatalake`).
- **PioViewer2.exe must be open** on the tree-building screen.
The watcher pastes each tree config into it and clicks "Save current parameters"; the solve itself then runs headlessly via `PioSOLVER2-edge.exe` (UPI).
Because it drives the GUI, the desktop must be unlocked and the clipboard is taken over per job.

## Behavior notes

- In queue mode, jobs are durable: submitted while the watcher is down, they wait as Queued and solve on startup.
In blob mode only **today's UTC** `gametrees/yyyy/MM/dd/` folder is watched and files that already exist at startup are skipped, so start the watcher **before** requesting solves from the frontend.
- Only **one** watcher instance may run - two fight over the PioViewer GUI.
- Solve accuracy is a **fraction of the pot** (`PIO_ACCURACY_POT_FRACTION`, default 0.002 - about 1 chip on a typical 550-chip sim pot). Hand-history solves are denominated in the hand's own money, so pot magnitude varies per board and an absolute chip target would be loose at one stake and unreachable at another. `PIO_ACCURACY` remains as an absolute chips fallback.
- Solve accuracy and CFR wait time are tunable via `PIO_ACCURACY_POT_FRACTION` / `PIO_ACCURACY` and `PIO_CFR_WAIT_SECS` in `.env`. A solve that does not converge inside `PIO_SOLVE_WAIT_SECS` now raises instead of uploading a partially solved tree.
- A deprecated "withsave" watcher variant existed in the old repo; it was intentionally NOT copied here (its companion uploaded a stub JSON to a path the API never reads).

## Run

```bash
python watch_adls_and_run_pio_headless.py
```

## htsolver SolveJobs worker (`ht_solve_watcher.py`)

The headless counterpart of the Pio watcher for jobs the API routed to htsolver.
It claims from `POST /api/solvejobs/claim/htsolver` (a 404 there means the API predates the route, and is logged and treated as an empty queue), so it can never pop a Pio job and the Pio watcher can never pop one of its jobs.
It imports nothing Pio or GUI (`tests/test_ht_import_set.py`) and installs from `requirements-ht.txt`.

Per job: download the gametree blob, which must carry an `EngineTree` and not be ICM; compose the solve config (`compose_solve_config`: the tree block verbatim, every solver knob owned by the worker); `engine dry-run`, whose refusal fails the job with the engine's own message; `Solving`; `Extracting`, where the flop is dumped and published first and its index entry rides a heartbeat so the board lists early; `Uploading`, where the turns follow; then `solve.json` beside the manifest and `Done` with the coordinates and the final index entry.
A solve that ran out of time or iterations short of its accuracy target is published all the same, and says so: `manifest.engine` carries `converged`, `exploitable_pct_pot` and `target_exploitable_pct` (`ht_bundles.solve_accuracy`), which the viewer turns into a "Stopped early" note on the board.
A rebuild from a pinned re-solve is measured against the ORIGINAL target out of `solve.json`, since a pinned solve has none of its own.
Coordinates come from the blob path exactly as on the Pio path, and the manifest is built by the same `extraction.py` builders from the same blob, plus an `engine` block and a `cfr` block saying there is no `.cfr`.
The worker never writes `piosolutions-index.json`; the API upserts the entries it reports into `enginesolutions-index.json`.

A heads-up hold'em tree may also **start on the turn or the river** (a four- or five-card board; from `/solver` only).
It is the same job and the same library board, published one street later: the root street and the street after it at solve time, anything deeper on demand.
A river is one bundle, `r.0`.
A turn is its turn street and then every river - each chance node of the turn street with decisions under it, times each card not on the board (`ht_bundles.deal_seeds`), dumped in batches of `DEAL_SEED_BATCH` seeds - and a board published whole keeps no artifact, since nothing is left to serve from it.
A turn of more than `HT_NLHE_WHOLE_TREE_MAX_DECISIONS` decisions (20,000, read from the artifact's `decision_node_count`) publishes its turn street alone and keeps its rivers on demand, exactly as a flop's are.
Each street has its own accuracy target (`HT_NLHE_TURN_ACCURACY_POT_PCT`, 0.05% of the pot; `HT_NLHE_RIVER_ACCURACY_POT_PCT`, 0.02%) and the two share an iteration cap (`HT_NLHE_STREET_MAX_ITERATIONS`, 6000); the report states them under `pipeline.solve.per_game.nlhe.per_street`.
Measured through this code (2026-12-25, twenty threads, the `/solver` page's default tree): a river is 10 decisions and 0.7 s as a job; a turn is 1,350 decisions, 5.6 s to solve, 145 bundles and 18 MB gzipped, 26 s as a job.
`tests/test_later_streets.py` holds it, with the real engine when `HT_ENGINE_EXE` is set, and writes the two boards the viewer's specs read (`frontend/e2e/fixtures/postflop-turn-root.json`, `postflop-river-root.json`; `UPDATE_FIXTURES=1`).

A **Pot-Limit Omaha** job (`EngineTree.game: "plo"`, a heads-up river, turn or flop) takes the same claim and the same stages and ends in a different publication, because there is no 13x13 grid for a four-card hand and so no schema-4 bundle to build.
After the solve the worker asks `engine spot` for every decision of the tree, starting at the root and following each action that stays on the street - and, in a tree that starts on the turn, each action that ends the turn once for every river card (`plo_spots.walk`) - and uploads the engine's own bytes, gzipped, under the job's id:

```
plosolutions/{job_id}/spots/{line}/next-actions.json.gz     the tree at that decision
plosolutions/{job_id}/spots/{line}/solutions-200.json.gz    each action's top 200 hands (weight floor 0.01)
plosolutions/{job_id}/spots/{line}/solutions-1000.json.gz   the same, top 1000
plosolutions/{job_id}/spots/{line}/players.json.gz          the range report
plosolutions/{job_id}/spots/{line}/range.json.gz            the acting seat's whole range (some decisions; below)
plosolutions/{job_id}/solve.json                            the artifact's metadata; uploaded last
```

That is a blob a document, **layout 1**, and an upload a document is what publishing costs: an exact turn was 6,752 uploads and 273 s of them.
Since 2026-12-26 the worker can publish a street as one file instead, **layout 2** (`plo_spots.py` states both):

```
plosolutions/{job_id}/streets/{street}.zip                  every document of one street's decisions
plosolutions/{job_id}/spots/{key}/range.json.gz             a Pot-Limit Omaha whole range, the blob it always was
plosolutions/{job_id}/solve.json                            as before, with "layout": 2; uploaded last
```

A street is the betting between two deals, and `{street}` is what the keys of its decisions begin with: `_root` for the street the tree starts on, `_turn/{turn line}/{card}` for a turn tree's river, `_flop/{flop line}/{turn card}` for a flop tree's turn and `_flop/{flop line}/{turn card}/_turn/{turn line}/{river card}` for its river.
Each document is a member of its street's file, `{line}/{document}.json.gz`, where `{line}` is the decision's line on that street (`_root` for its first): the gzipped document layout 1 uploads, byte for byte, **stored** and not deflated again, so the API hands a member on as it hands a blob on.
The archive has no timestamps and no host marks (`plo_spots.pack_street`), so the same street is the same file.
A Pot-Limit Omaha whole range stays outside it, megabytes that most readers never ask for; a hold'em range is the strategy document and goes inside.
A street's ranges go up first and its file after them, so a street is never up without them.

**Which layout a job is published in is the API's to say**, in its answer to the capabilities report: `spotLayouts: [1, 2]` (`api_spot_layouts`, `Worker.publish_layout`).
An API from before street files answers without the key, and the worker keeps writing layout 1; it also starts there until its first answer, and a report that fails changes nothing.
The log says so when it changes: `[capabilities] the API takes documents layout(s) [1, 2]: new solves are published in layout 2`.
A solve stays in the layout it was published in (`solve.json` `layout`): a street of it read on request later is written the same way, whatever the API says by then.

`range.json.gz` is what `/solutions/plo`'s typed hand search runs over (`engine spot --response range`: every hand in columns, 0.6 MB gzipped for a full-range river).
It is an extra, published for the first `HT_PLO_RANGE_DECISIONS` (60) decisions of a walk, breadth first, so for every decision of a river, for a turn tree's turn decisions and never its rivers, and for a flop's flop and then each street read off the queue; `solve.json` lists the keys that have one under `documents.ranges`.
An engine from before the response is never asked: `EngineCli.spot_has_range` probes once (`spot` on a file that is not there with `--response range` exits 1 from an engine that knows the value, 2 from one that does not), and the page falls back to the hand types the range report lists.

`{line}` is the river action line (`X-R10`), `_root` for the empty one.
A tree that starts on the turn has its root at `_root` too, its other turn decisions at `_turn/{turn line}`, and the river after a turn line and a card at `_turn/{turn line}/{card}/_root` and `_turn/{turn line}/{card}/{river line}`.
It is solved to its own target (`HT_PLO_TURN_ACCURACY_POT_PCT`, 0.1% of the pot), under PLO's own memory limit (`HT_PLO_MEMORY_LIMIT_GB`), and read back by `HT_SPOT_WORKERS` engine processes at once: the `/solver` form's default turn is 1,590 decisions, about nine minutes to solve on twenty threads, two to read and 27 MB to publish.
Those four requests are exactly the ones the `/plo` page makes, so the API serves a stored solve without an artifact or an engine; `solve.json` goes up last because it is what the API lists a solve from, and a failed upload therefore leaves a solve that is never listed rather than one with holes.
Nothing else is written: no manifest, no index entry, no kept artifact (there is no river to serve on demand later), and the job's work directory is emptied.
A tree with more than `plo_spots.MAX_DECISIONS` decisions (`MAX_TURN_DECISIONS` when it starts on the turn) is refused after `dry-run` and before the solve, a walk that does not reach every decision the artifact holds publishes nothing, and an engine build without `spot` fails the job saying the engine needs updating.
The layout is a contract with `backend/Services/PloSolveStore.cs`, pinned by `tests/fixtures/plo_published.json` (real engine output through this code; the backend suite serves from it). Regenerate it with `HT_ENGINE_EXE=<engine.exe> UPDATE_FIXTURES=1 python -m pytest tests/test_plo_job.py`.
A turn has its own, `tests/fixtures/plo_turn_published.json`, which keeps the rivers of two cards; the same command writes both, and `-k turn` only that one.
Each published fixture (these two, the flop's and the two multiway ones below) is kept in both layouts, and each command writes both: a street a file in `tests/fixtures/`, a document a blob in `tests/fixtures/layout1/` (`tests/published.py`).
A street file is held as `{member: document}`, so a document that changes shows as a diff of that document, and the river fixture also keeps its street file as the bytes that were uploaded (`archives`, base64), which the backend's reader is held to.
`tests/test_street_files.py` holds the two layouts to each other on the fakes - a member is the blob layout 1 uploads, and layout 2 holds nothing else - and the two fixtures of each solve to the same documents.
Measured through this code with the in-memory store (2026-12-26, the monorepo `CLAUDE.md`, "A street is one file in storage"): the default turn is 6,367 blobs in layout 1 and 248 in layout 2 (241 street files, six whole ranges and `solve.json`) for 2% more bytes, and packing it takes 0.15 s. The upload itself was not measured: nothing here reaches storage.

A PLO player in the job's tree is `{seat, stack, range}` or `{seat, stack, preset: {id, sha256, name, hands, combos}}`: a whole preflop-solver range, too large to travel in an upload, that the API resolved from its catalogue when the job was queued.
Before the solve config is composed, `range_presets.resolve` downloads `rangepresets/plo/ranges/{sha256}.txt.gz`, checks that the text hashes to its name and holds nothing but hands and weights, keeps it under `{work_dir}/range-presets/` (a range never changes under its hash, so the cache is never stale), writes `ranges/{sha256}.txt` into the run directory and replaces the player with `"range": "@file:ranges/{sha256}.txt"`, which the engine has always read relative to its config.
A preset that cannot be fetched or does not check fails the job before anything is solved, and `solve.json` records which presets a solve used under `presets`.
The worker says it does this in its report (`PIPELINE_LIMITS["range_presets"]`), and the API takes a preset upload only while every live worker says so.
`tests/fixtures/plo_preset_job.json` is the job the API stores for such an upload, with its two range blobs, written by the backend suite (`PloPresetSolveTests`) and solved here by `tests/test_range_presets.py`.

A PLO **flop** is solved on the sampled core (`PLO_FLOP_SAMPLED`: the pinned hero, external sampling, `monker_plo` buckets, the bucketed export) to a number of deals that follows the tree or to `HT_PLO_FLOP_MAX_SECONDS`, whichever comes first; it has no accuracy target and reports no running accuracy.
The deals are `HT_PLO_FLOP_DEALS_PER_CELL` (40) for each storage cell the engine's dry run reports (`plo_spots.cells_in_dry_run`, `Settings.plo_flop_deals_for`), never fewer than `HT_PLO_FLOP_MIN_DEALS` and never more than `HT_PLO_FLOP_DEALS`: the config is composed at the cap and rewritten once the dry run has said how large the tree is, and an engine that prints no cell count is solved to the cap.
The solve also keeps row EVs (`row_ev` in `PLO_FLOP_SAMPLED`), which is what `engine spot` prints as a flop's EVs; they cost 8% of the deal rate.
Only the flop is published with the job - its decisions (`_root`, `_flop/{flop line}`), then the artifact itself at `plosolutions/{job_id}/artifact.hta`, then `solve.json` - and the artifact is also kept in the local store.
Its most played turns follow as soon as the job is Done ("A flop's turns are published when it is solved" below).
Every other street is published when somebody first deals its card: the API puts `{"kind": "plo", "job_id", "flop_actions", "turn_card", "turn_actions", "river_card"}` on the same node-request queue, and this worker reads that one street (`plo_spots.walk_street`, from the street's first decision, not past the next deal), uploads its documents under `_flop/{flop line}/{turn card}/...` and last of all `block.json` beside the street's first decision, `{"decisions": [...]}` or, for a request it cannot answer, `{"error": "..."}`.
A street already up is not read again; a worker without the artifact fetches the one beside the documents rather than solving again; a storage failure leaves the message to be delivered again.
In layout 2 the street is its one file, `streets/_flop/{flop line}/{turn card}.zip` (a river: `.../{turn card}/_turn/{turn line}/{river card}.zip`), and it is up when that file is: no `block.json` is written for it.
A request that cannot be answered still gets `{"error": "..."}` in a `block.json` where the street's first decision would be, which is the one thing a street a file writes there.
"Already up" is the file being there and whole: an upload is a create and then the bytes, so one that died between the two leaves an empty blob, which is published over when the message comes back (`plo_spots.is_street_file`).
On a kept production flop (every hand, eight decisions a street) a street on request is 9 uploads in layout 2 where it was 41, and one upload for a three-way hold'em street of 33 decisions where it was 100; what is left of an Omaha street's nine is its whole ranges.
A street is read in ONE engine process where the engine can (`engine spot --street`, 2026-12-25; `EngineCli.spot_street`, `Worker._street_reader`): the engine opens the artifact once, walks the street's decisions itself in the order `walk_street` reaches them, and writes each the documents `plo_spots.street_documents` asks, on `HT_SPOT_WORKERS` threads.
`walk_street` holds what comes back to what its own walk returns (the same keys in the same order, each with the same documents) and publishes it as it always did; the engine's tests hold the bytes to `--batch`'s.
An engine from before the flag rejects it as a usage error (exit 2), is not asked again, and the street is read a tree level at a time through `--batch`, which is how every street was read before: a process, and an opening of the artifact, for each slice of each level.
The flop's own decisions are read the same way when the job is solved.
Measured on kept artifacts, the read alone (2026-12-25, `engine/docs/plo-plan.md`, "Reading a street in one process"): a Pot-Limit Omaha street of ten decisions in 0.67 s where the walk took 6.0 s, a three-way hold'em street of 33 in 0.41 s where it took 11.8 s. Not deployed when this was written, and the queue, the upload and the page's poll are not in those figures.
`tests/fixtures/plo_flop_published.json` pins the layout (a small real flop with one turn and one river below it; `HT_ENGINE_EXE=<engine.exe> UPDATE_FIXTURES=1 python -m pytest tests/test_plo_flop.py -k publishes_a_flop` writes it). In the street-file layout the fixture's turn is put up by the worker itself, the way the next paragraphs describe (`tests/published.py`, `publish_ahead`), and its river is asked for off the queue; in `layout1/` both are asked for. The same holds for the two multiway fixtures below.

**A flop's turns are published when it is solved** (2026-12-26; in the code, not deployed).
Every flop on this path - a heads-up PLO flop, and a flop of three or more players in either game - used to publish its flop and wait: each turn was read the first time somebody dealt its card.
Now, once the job is Done, the worker publishes turn streets itself (`Worker._prepublish_turns`), each one exactly as a street asked for on the queue is published: the same read, the same street file, a Pot-Limit Omaha street's whole ranges up before it.

- **Which turns, in what order.** A turn street is one flop line that ends the flop without ending the hand, and one card. `plo_spots.turn_streets` lists them from the flop's own documents, the lines by how often the solve plays them - the product of the frequencies along the line, read from each decision's top-hands document (`overall_frequency`), or for hold'em added up from its whole range - and a line's cards in the deck's order. So what a budget leaves on demand is the turns behind the lines the solve seldom takes.
- **How many there are** (counted on real solves of the pages' default trees; the count is the tree's, whatever the solve):

  | Default flop | Flop lines that deal a turn | Turn streets | Their decisions |
  |---|---|---|---|
  | Heads-up PLO (`solver-plo-flop-upload.json`) | 9 | 441 | 3,234 (4 to 10 a street) |
  | Three-way hold'em (`solver-multiway-upload.json`) | 31 | 1,519 | 14,553 (3 to 33) |
  | Three-way PLO (`solver-plo-multiway-upload.json`) | 31 | 1,519 | 3 to 12 a street |

  A turn after a fold is heads-up, which is why a three-way flop's streets are not all the same length.
- **Two budgets**, either of which ends the run: `HT_TURN_PREPUBLISH_STREETS` (600) and `HT_TURN_PREPUBLISH_SECONDS` (600). The first is every turn of the default heads-up PLO flop and, of a three-way flop, the turns behind its twelve most played lines - 95% to 97% of the times a turn is reached, by the short solves these were counted on. The second is a ceiling on how long the slot is held, not the cost. Either at 0 publishes no turn: the job then uploads exactly what it always did, byte for byte.
- **After Done, in the job's slot.** The flop, the artifact and `solve.json` go up and the job is reported Done as before, so its owner opens the flop at once and the solve time the API measures (claim to Done) does not grow. The turns follow before the slot claims another job, on the slot's own cores (`HT_SLOT_AFFINITY`): the engine processes are pinned to them, and so are this process's threads that read and gzip what those write (`engine_proc.pin_current_thread`). `HT_TURN_PREPUBLISH_READERS` streets are read at once; unset, one to every five threads of the slot.
- **The readers leave a fifth of the slot free.** Each works on a share of the slot's threads (`Settings.turn_reader_threads_for_slot`): four readers on four threads each on a slot of twenty, where a street read on request gets `HT_SPOT_WORKERS` (8). The spare is what keeps this work off the other slot. Publishing a street starts a process and writes and deletes tens of megabytes, and what the machine does on its behalf is pinned to nothing (the virus scanner was 0.8 to 1.9 cores of it here). With all twenty CPUs taken, that ran on the other socket and a solve there lost a fifth of its deal rate while the turns went up; with four free it loses a few percent, which is what a second solve beside it costs (the monorepo `CLAUDE.md`, "A solve in the other slot", has the runs). On a box whose slots are not pinned, neither are the readers.
- **Requests are served meanwhile**, on their own threads, and never wait behind the run. A street is published under its own lock (`Worker._street_locks`), taken by a request and by the run alike: a street asked for while it is being read here waits for that one street and finds it up; one asked for first is skipped here. Either way it is uploaded once. The worker remembers the streets it put up, so neither looks one up in storage a second time.
- **Nothing here fails a job or refuses a street.** A street the engine cannot read is skipped and left to be asked for (only a request writes a street's `{"error"}`); three in a row, a failed upload, a drain, or an artifact that is not held end the run, and whatever is not up stays on demand.
- **Whole ranges** follow `HT_TURN_PREPUBLISH_RANGES` (on): a PLO turn published ahead has the whole ranges a requested one has (`HT_PLO_RANGE_DECISIONS`), so the page's typed search and column sort work on it. Off, such a turn answers a search with `range_unpublished`, and nothing publishes its ranges later. A hold'em turn's ranges are its strategy and are always in its file.
- **Only in layout 2.** A solve published a document a blob publishes no turn ahead: a street there is dozens of uploads.
- **The report says so**: `pipeline.solve.turns_at_solve = {max_streets, max_seconds, whole_ranges}` (zeros when a budget is zero), which the API passes to the pages as `solve.turnsAtSolve` while it tells workers to write street files.
- **The log** has one line a job: `[turns] {job}: published 441 of 441 turn street(s) as 3675 blob(s), ... bytes, in 274.4s (4 reader(s) on 4 thread(s) each, whole ranges on); every turn is up`, or what stopped it and how many are left to be read when dealt.

Measured through this code with the in-memory store (2026-12-26; `Worker.process_job` with the solve replaced by a copy of a real artifact, the default settings - four readers on four threads each, pinned to one socket as the live worker's slot is - and nothing else running on the machine). The artifacts are short real solves of the three default uploads (60, 60 and 40 million deals): the streets a tree has, and how big they are, do not depend on how long it was solved.

| Default flop | Turns published | Time after Done | Blobs | Bytes |
|---|---|---|---|---|
| Heads-up PLO, whole ranges on (the default) | 441 of 441 | 274 s (277 s with a solve in the other slot) | 3,675 (441 street files, 3,234 whole ranges) | 1,611 MB (102 MB of street files, 1,509 MB of ranges) |
| Heads-up PLO, `HT_TURN_PREPUBLISH_RANGES=0` | 441 of 441 | 148 s | 441 | 102 MB |
| Three-way hold'em | 600 of 1,519 | 97 s | 600 | 41.6 MB |
| Three-way hold'em, no street budget | 1,519 of 1,519 | 210 to 215 s (eight threads a reader) | 1,519 | 65.1 MB |
| Three-way PLO, whole ranges on | 600 of 1,519 | 177 s | 4,027 (600 street files, 3,427 whole ranges) | 705 MB (95 MB of street files, 610 MB of ranges) |
| Three-way PLO, `HT_TURN_PREPUBLISH_RANGES=0` | 600 of 1,519 | 130 s | 600 | 95.2 MB |

These are a second set of figures. The first was taken with eight threads a reader, as the readers were first built, and most of it while the live worker was solving a real job on the very cores the readers were pinned to (the monorepo `CLAUDE.md`, "A flop's turns are published when it is solved", says what that cost the job): 232 s for the first row on a quiet machine and 241 s beside that job, then 135, 101, 161 and 125 s. Every row but the one with no street budget was taken again as the code is now.

- For scale, the flop each job publishes at Done is 12 blobs and 7.6 MB (heads-up PLO: one street file and ten whole ranges) and 2 blobs and 0.27 MB (three-way hold'em).
- **What the job becomes**: Done is where it was (23.5 minutes for the default heads-up PLO flop, 47 for a three-way hold'em one; the figures of 2026-12-07 and 2026-12-10), and the slot is then held about four and a half minutes more for the first and a little over a minute and a half for the second.
- **Readers**: with eight threads each, as first built, all 441 PLO turns with ranges took 232 s with four readers and 212 s with six on a quiet slot of twenty threads, and 354 s with two beside that live job. More than four buys little, which is where the default comes from. On four threads each - a fifth of the slot left free - four readers take 274 s.
- **Where a street's time goes on the worker**, read alone as a request reads it (medians of five): a full-range PLO turn of ten decisions is 2.1 s (the engine 1.8 to 2.2 s for 90 MB of JSON, of which the ten whole ranges are most; gzip beside it) and its river 1.8 s; a three-way hold'em street of 33 decisions is 0.5 s; a three-way PLO street of twelve 1.2 to 1.5 s. Packing a street is 2 to 4 ms.
  The gzip used to be done one decision after another on the one-process path and cost 1.2 to 1.4 s of a PLO street, more than half of what the engine took; `plo_spots.walk_street` now does a decision a thread, the same bytes.
- **The first real upload figures** are the live worker's, from the afternoon these were measured (2026-12-26; the code as deployed then, none of this section). A heads-up PLO flop's twelve blobs - a street file and eleven whole ranges - went up in about 1.5 s and its 0.39 GB artifact in 9.9 s. One turn was then dealt: nine decisions, ten blobs, and 3.1 s from the message being received to the street being up, of which 0.6 s was the three round trips before the read, 1.0 s the read and 1.5 s the upload (read off the log's timestamps). So a round trip to storage is about 0.2 s from this box and an upload about 0.5 s whatever its size, and a street's ranges went up eight at a time (`HT_UPLOAD_WORKERS`): eight, the rest, then the file.
- **A street's ranges go up together** now (`Worker._street_uploads`: as many uploads at once as the street has decisions, up to 32), which is two waits where it was three. Not measured.
- **Not measured: any upload of this code's.** Nothing here reaches storage. At half a second an upload, two waits a PLO street and one a hold'em street, the default PLO flop's 441 turns on four readers should add about two minutes to their four and a half, and a three-way hold'em flop's 600 a little over one to its one and a half; that is arithmetic, not a measurement, and it is why the seconds budget is ten minutes and not five. The first flop published this way prints the real figure in its `[turns]` line.
- **Named follow-up, not built**: a PLO street's whole ranges as ONE second file. The default flop's turns would be 882 uploads where they are 3,675, for the same bytes, and a street read on request 2 uploads where it is 9 to 13. It is a change to the layout the API reads, which this step was not to make.

`tests/test_turn_prepublish.py` holds all of it on the fakes - the order, both budgets, a budget of nothing, the older layout, a street asked for while it is being published ahead, what ends a run, the readers' cores and their share of the slot, the pool - and with `HT_ENGINE_EXE` publishes a small real flop of each of the three kinds and holds each turn published ahead to the same turn read off the queue, byte for byte.

**A street that is still read on request** - every river, and a turn past the budget - waits on five things, and each got shorter here (the read and the upload for Pot-Limit Omaha only):

1. *The queue.* A Storage Queue has no long poll: the request thread asks, and sleeps when the queue is empty. That sleep was a fixed second, so a message sat half a second on average and a second at worst; it is `HT_NODEREQ_POLL_SECS` (0.25) now.
2. *Whatever was being served.* One thread took requests one at a time; a street waited behind another solve's street, or behind a hold'em board waiting for a solve slot to be re-solved in. `node_request_loop` now hands each message to a pool of `HT_NODEREQ_WORKERS` (4), and receives one only when a server is free to take it, so none sits here hidden from the queue. Two requests for one heads-up hold'em board still take turns (`_request_locks`), as they did.
3. *The read*, above: 0.5 s for a three-way hold'em street, 1.2 to 2.1 s for a PLO one with its whole ranges. Before it the worker checks the street's marker and its file: two round trips of about 0.2 s (`solve.json` was a third, and is remembered after a solve's first street).
4. *The upload*: one blob for a hold'em street, and for a PLO street its whole ranges and then its file - two waits of about half a second now that the ranges go up together, three before.
5. *The page's next ask.* The API named two seconds; it names half a second for the first four seconds a street has been asked for, a second until fifteen, then two (`PloStreetRequests.RetrySchedule`), and the page follows what it is told.

Expected for a river on request, as arithmetic from those parts and **not measured end to end**: 0.13 s of queue on average, 0.4 s of checks, 0.5 s of read, one upload at 0.5 s and 0.25 s of the page's wait on average - about 1.8 s for a three-way hold'em river; and with a read of 1.8 s and two waits of uploads, about 3.6 s for a full-range PLO river of ten decisions. The same sums with the old second of sleep, a third round trip, the gzip in a row, a third wait and the two-second ask are about 3.1 s and 6.3 s. The API's own part (it looks for the street, checks the line and sends the message) is in neither sum.

A hold'em flop of **three or more seats** (`is_multiway`) takes that path too, and never the bundle path: a schema-4 bundle is keyed OOP / IP and has nowhere to put a third seat.
Two seats are untouched by it.
It is solved on the sampled core's product path for three seats and more (`NLHE_MULTIWAY_SAMPLED`: the pinned hero, external sampling, a row a hand on the flop and the `monker` buckets on the turn and the river, with runouts shared across suit relabelings, row EVs, the bucketed export; the flop is per hand since 2026-12-10, which took the recorder's default tree from 4.3% of the pot exploitable to about 3.2% in the same time for no more memory) to `HT_MULTIWAY_DEALS_PER_CELL` (10) deals for each storage cell of its tree, never fewer than `HT_MULTIWAY_MIN_DEALS` and never more than `HT_MULTIWAY_DEALS`, or to `HT_MULTIWAY_MAX_SECONDS`, whichever comes first; like a PLO flop it has no accuracy target and reports no running accuracy.
Three things are refused before anything is solved: a seat count over `HT_NLHE_MAX_SEATS` (the worker's own ceiling in `PIPELINE_LIMITS.per_game.nlhe.players`; 3 by default, and a four-way flop was measured on the box on 2026-12-25 - the monorepo `CLAUDE.md`, "Four players" - so 4 is what the numbers support), an engine whose `capabilities.spot.seats` does not hold the seat count (an engine from before the key reads two), and a tree of more than `MAX_MULTIWAY_DECISIONS` (4 million) decisions or with a street longer than `plo_spots.MAX_STREET_DECISIONS`, read from the dry run's `streets:` line.
Publishing is the PLO flop's own code (`_solve_and_publish_sampled_flop`, by game): the flop's decisions, the artifact and `solve.json` at Done, and each later street off the queue, where the message's kind is `"spots"` rather than `"plo"`.
What differs is a decision's documents (`plo_spots.NLHE_REQUESTS`): `next-actions`, `players` and `range`, the acting seat's whole range, for every decision - a hold'em range is 1,326 hands at most, so it is the strategy document and there is no top-hands one.
The worker's report says how such a flop is solved under `pipeline.solve.per_game.nlhe.multiway` (`min_seats`, `deals`, `max_seconds`, `core`, `abstraction`, and a `target_exploitable_pct` of null), which the API passes to the page.
Measured through this code on the server (2026-12-10, twenty threads, one socket): the hand recorder's default three-way tree is 2,119,381 decisions and 142.8 million cells, ran 1.39 of its 1.43 billion deals in the 2,700 s budget, used 3.39 GB at the peak against an estimate of 3.38 GB, wrote a 1.56 GB artifact, read the flop's 33 decisions in 13.8 s and each later street in 13.4 to 13.9 s, and took 47.4 minutes as a job.
`tests/fixtures/mw_flop_published.json` pins the layout (a small real three-way flop with one turn and one river asked for off the queue; `HT_ENGINE_EXE=<engine.exe> UPDATE_FIXTURES=1 python -m pytest tests/test_multiway.py` writes it), and `tests/test_multiway.py` also runs the real engine's `dry-run` over the tree the hand recorder uploads (`frontend/e2e/fixtures/handhistory-multiway-upload.json`).

A Pot-Limit Omaha flop of **three seats** (`is_multiway_plo`) is the PLO flop's job with nothing new in how it is published: the same `PLO_FLOP_SAMPLED` solve, the same documents a decision, the same `"kind": "plo"` message for a later street.
What changes is the size of the solve, so it takes the multiway figures above instead of the flop's own (`_compose_plo_flop_config`): `HT_MULTIWAY_DEALS_PER_CELL` deals a cell between `HT_MULTIWAY_MIN_DEALS` and `HT_MULTIWAY_DEALS`, `HT_MULTIWAY_MAX_SECONDS`, and `MAX_MULTIWAY_DECISIONS` for the tree; the report states them under `pipeline.solve.per_game.plo.multiway`.
The seat ceiling is `HT_PLO_MAX_SEATS` (`PIPELINE_LIMITS.per_game.plo.players`; 3 by default, and a four-way flop was measured on the box on 2026-12-25 - the monorepo `CLAUDE.md`, "Four players" - so 4 is what the numbers support; the engine deals six), and three or more seats on a turn or a river are refused by name, since the engine solves those heads-up.
Measured through this code on the server (2026-12-10, twenty threads, one socket): the hand recorder's default three-way PLO tree is 1,237,185 decisions and 74.6 million cells, ran its 746 million deals in 1,347 s, used 2.42 GB at the peak against an estimate of 2.42 GB, wrote a 1.07 GB artifact, read the flop's 33 decisions in 16.3 s and each later street in 8.0 to 9.7 s, and took 24.5 minutes as a job.
`tests/fixtures/plo_mw_flop_published.json` pins the layout (a small real three-way PLO flop with one turn and one river asked for off the queue; `HT_ENGINE_EXE=<engine.exe> UPDATE_FIXTURES=1 python -m pytest tests/test_plo_multiway.py` writes it), and `tests/test_plo_multiway.py` also runs the real engine's `dry-run` over the tree the hand recorder uploads (`frontend/e2e/fixtures/handhistory-plo-multiway-upload.json`).

Rivers are on demand, from a Storage Queue of their own (`HT_NODEREQ_QUEUE_NAME`), on threads separate from the solve slots: one receives, and a pool of `HT_NODEREQ_WORKERS` (4) serves, so a request does not wait behind another board's. An empty queue is asked again after `HT_NODEREQ_POLL_SECS` (0.25 s). Two requests for one board still take turns, so neither can start a second re-solve of it.
A held artifact is dumped for the one street.
An evicted one is flagged `resolving`, re-solved from `solve.json` pinned to the iterations the original solve ran, in a solve slot so two solves never share one, and then extracted.
If the engine build changed since the board was published, its flop and turns are republished and every earlier river entry is dropped, so a board never mixes two engines' output.
The Pio watcher, for its part, ignores node requests for any board whose manifest names another solver, and in blob mode skips gametrees routed elsewhere.

`HT_DRAIN_FILE` drains the worker for a restart: while the file exists nothing new is claimed or received, in-flight work finishes, and the process logs `drained` and exits 0. A flop's turns being published ahead stop at the next street; the ones not up are read when they are dealt.
Every setting is documented in `.env.example`.
Run it with `python ht_solve_watcher.py`.

### Running it on a remote box

The worker is built to live on a server nobody is logged on to: no PioSOLVER, no GUI, no unlocked desktop, no inbound port.
`deploy/README.md` is the runbook, and the short version is three commands in an elevated PowerShell on the box.

```powershell
git clone https://github.com/rebrag/HoldemTools.git C:\HoldemTools
```

```powershell
C:\HoldemTools\watcher\deploy\install.ps1
```

```powershell
C:\HoldemTools\watcher\deploy\bench.ps1
```

`install.ps1` creates a Pio-free virtual environment, builds `engine.exe` with `engine/build.ps1`, writes a `watcher\.env` with the three secrets left empty for you to fill in, and registers a Scheduled Task that starts at boot under `LOCAL SERVICE` and restarts on failure.
`bench.ps1` needs no secrets and no network: it times the committed recorded-hand spots (`engine/configs/bench/hh_*.json`) at every thread count and one solve per processor socket, which is what decides `HT_THREADS`, `HT_SOLVE_SLOTS` and `HT_SLOT_AFFINITY`.
`update.ps1` rolls out new code: pull, drain the running solve, rebuild the engine if `engine/` changed, restart.
Logs are `ht_solve_watcher.log` under the data directory's `logs\`.

Which solver gets a job is decided by the API, not by the box: the App Service setting `Solve__Solver__HandHistory` (`pio` or `htsolver`) is both the rollout and the rollback.

### Local viewing without ADLS

`python ht_bundles.py export <artifact.hta> --gametree <blob.json> --out <dir>` writes the same manifest and bundles the worker uploads into a local directory laid out like the container.
Point the API's dev-only `Engine:LocalSolutionsDir` at that directory (the `http-engine` launch profile reads `engine/out/solutions`), add the printed entry to a `piosolutions-index.json` there, and `/solutions` renders the board.

## Engine validation harness (`engine_compare.py`)

Solves a spot with the C++ engine (`engine/`) and, when asked, with PioSolver too.
Pio is opt-in: it runs only with `--solve-pio` or `--cfr`, and an engine-only run spawns no Pio process and makes no UPI call at all.
That is the fast loop - dump, extract, pack - and it is what the compare watcher does by default, because the mid-term plan is to drop Pio entirely and keep it only as an occasional accuracy check.

**Each solver writes its own payload** (`htc_format.py`), never a merged one:

| Flag | What it writes |
|---|---|
| `--ht-out a.ht.htc` | htsolver's per-hand rows. Needs no Pio: node ids, action labels and hand rows all come out of the engine dump. |
| `--pio-out a.pio.htc` | PioSolver's payload - its summary (root EV, exploitability, solve time, peak memory) always, per-hand rows only with `--pio-detail`. |
| `--pio-detail` | Extract Pio's per-hand rows. The expensive half: 4 + actions UPI round trips per node. |
| `--cross-check` | The cross-exploitability gate. **Off by default**; without it a run reports "no verdict" rather than a cheap PASS. |
| `--solver sampled` | Tag the `--ht-out` payload as htsolver's sampled-deal core (an artifact solved with `algorithm.family: "sampled"`). Same extraction, same summary shape; its timing/memory keys are prefixed `hts_` instead of `ht_` so a job that solved the same tree on both cores merges every payload's numbers into one flat dict without collisions. Every htsolver payload also carries `spot.tree_hash` (the tree's identity, independent of how it was solved) so `/compare` can put the two cores side by side despite their different `config_hash`, and `summary.ht.convergence`, the engine's per-checkpoint trace. |


Anything comparing the two joins them **by hand string**, never by index: each file carries its own solver's hand universe and its own reach, and Pio legitimately drops hands it has no matchups for.
Both sides spell combos the engine's way (`engine_combo_str`), which is what makes that join land.

The gate is cross-exploitability: the engine's strategy is loaded into Pio via `set_strategy` - never `lock_node`, which silently zeroes the MES search - and Pio's evaluator reports how exploitable that profile is.
It remains the only real correctness statement, since two correct solvers may pick different equilibria; per-hand agreement is now judged by eye on the two grids rather than by a reach-weighted L1 the harness used to compute.
Multistreet trees build via `add_line` with one token per action = the actor's hand-cumulative total (checks repeat the current total - a mid-line 0 after chips are in can crash Pio).
Trees past `--full-limit` decision nodes use deterministic sampled runouts, and the gate falls back to root-EV agreement instead of the (then-meaningless) partial cross-check.

A turn tree's htsolver payload runs ~24MB raw and ~4MB gzipped for all ~1160 nodes, at roughly 16 bytes per hand row.
The engine dump is always trimmed (`--fields detail` when `--ht-out` is asked for, else `gate`) and written to a file rather than piped: the harness reads only the actor seat's hands and the root's reaches, so a full dump would move ~680MB of pretty-printed JSON to use a fraction of it.

Both solvers' wall clock AND peak memory are reported (they land in each payload's `summary.timing` and `summary.memory`) so the two are directly comparable: same tree, same accuracy target.
Memory is the peak working set of each solver PROCESS, read with the same OS call the engine uses for its own `peak_rss_bytes`, so it is one measurement of one thing rather than two solvers' opinions of their own footprint.
Pio's figure includes the tens of MB the process carries at idle - real RAM the machine has to have - and `pio_baseline_bytes` records what that was before any tree work, so the tree's own cost can be read off if wanted.
Tree building is timed apart from solving on both sides - the engine's own `setup_time_s` covers its tree and showdown tables, Pio's covers `set_range` + `add_line` + `build_tree` - because lumping them together flatters whichever solver builds faster.
The engine's `threads` count travels with its time, since a solve time without it is not a comparable number.
A run against a pre-solved `--cfr` reports no Pio time: that tree was solved elsewhere.

## Compare watcher (`engine_compare_watcher.py`)

The queue-driven sibling of the harness: claims `EngineCompareJob`s from `POST /api/enginecompare/claim` (same `X-Watcher-Key` + heartbeat protocol as the solve queue) and executes them on this machine.
`compare` jobs solve with htsolver and upload its payload to ADLS `enginecompare/{id}.ht.htc.gz`, plus `{id}.pio.htc.gz` when the job asked for Pio; `publish` jobs solve with htsolver only and POST the artifact to the API, which publishes schema-4 bundles into the solutions library.
A compare job may also carry `sampledConfig` - the same tree on htsolver's sampled-deal core - which runs strictly AFTER the vectorized solve (never beside it: the job exists to time them) in its own `sampled/` run directory, never from a checkpoint (`run_engine(..., checkpoint_dir="")` - a timing run resumed from last time would "converge" instantly), then through the harness with `--solver sampled`, and uploads as `{id}.sampled.htc.gz` (`sampledResultBlobPath`, served by `/result/sampled`). A Stop during the first solve skips it; a Stop during it still yields its artifact through the stop file.

Three per-job options ride the claim payload and decide how much runs: `disablePio` (no Pio process at all - the default), `disableCompare` (Pio solves, but its per-hand rows are not extracted), and `disableCrossCheck` (no gate).
The API normalizes them, so "no Pio" always implies the other two.
The frontend fetches the htsolver half first and merges Pio's when it lands, and `/api/enginecompare/{id}/result/{ht|pio}` serves either without waiting for the job to reach `Done` - so a Pio failure cannot cost you the engine result.
`multiway` jobs (multiway POSTFLOP on a board, 3-9 seats) solve with htsolver and then run the SAME harness a compare job runs, with `--ht-out` and no Pio flags, uploading `{id}.ht.htc.gz` like any other compare job.
That is deliberate rather than incidental: sharing the payload is what lets `/compare` render a 3-way solve in its own viewer instead of growing a second one.
The extraction is seat-count agnostic - positions come from the artifact's own seat labels, each node carries its pooled pot (the colon id names the betting level, not who matched it), and the EV columns go out null on an artifact whose `metadata.per_hand_ev` is false.
`pushfold` jobs (multiway PREFLOP jam/fold, `/multiway`'s charts) keep the `dump-json --fields rollup` JSON payload: the 169-class rollup IS that chart, and the per-hand rows were ~98% of a payload it ignores.
They also report the result's lineage with the terminal status - `solveId`, `solveKey` and `iterations`, read from the dumped artifact's metadata - and the API keeps ONE result per lineage: an earlier job of the same solve id and spot with no more iterations is deleted (row and blob) when the new one lands, so Recent on `/multiway` shows a solve once, at its most converged.
Run it with `python engine_compare_watcher.py` (same `.env`; set `ENGINE_EXE` if the engine binary is not at `../engine/build/engine.exe`).
Only one instance - it spawns Pio processes.

A job can be **stopped by its owner** from the page that queued it, and stopping keeps the work.
`POST /api/enginecompare/{id}/cancel` records the request; the watcher reads it off its next heartbeat RESPONSE - so there is nothing extra to poll, and `ENGINE_WATCHER_HEARTBEAT_SECS` (default 15) is also the cancel latency - then creates the engine's `budget.stop_file`.
The engine stops at its next slice, writes its checkpoint and exports the artifact for the iterations it completed, and the watcher uploads that result and reports `Cancelled`.
So a stopped solve is a viewable, resumable result rather than a discarded hour: killing the process would lose both, since the checkpoint and the artifact are only written at the end of a run.
`ENGINE_CANCEL_GRACE_SECS` (default: the write margin) bounds how long that takes before the kill happens anyway, which is what stops one wedged solve from holding the watcher forever.
A job cancelled while still `Queued` never runs at all, and one whose watcher dies mid-cancel is marked `Cancelled` by the stale sweep rather than re-queued.
`test_cancel.py` covers the protocol and both grace outcomes.

Setting `ENGINE_CHECKPOINT_DIR` makes solves **resumable**: the watcher hands the engine `output.checkpoint_dir`, the engine names the checkpoint from the config's own solve id, and a re-queued job with a larger `budget.iterations` continues instead of restarting.
This is for the sampled core only (`algorithm.family: "sampled"`, the `/multiway` solves).
The vectorized core behind heads-up postflop `/compare` jobs has no checkpoint format and the engine rejects one as a config error, so the watcher never opts those jobs in - with or without the directory set, they run fresh.
`test_engine_config.py` pins that rule and the rest of the per-job config the watcher owns (artifact path, time budget, stop file).

**This is the only watcher `/compare` needs.**
It claims from its own queue, runs `engine.exe` itself, and `engine_compare.py` spawns its own PioSOLVER process over UPI; the result upload to ADLS is its own too.
`watch_adls_and_run_pio_headless.py` serves a different queue entirely (the gametree/SolveJobs pipeline behind `/solutions`, driving PioViewer through pywinauto), and nothing on the compare path goes through it.
Run both only when you also want the Pio solutions library fed; they share the `.env` and do not interfere.
The one place they meet is `publish` mode, and even there they stay out of each other's way by writing separate index blobs (`enginesolutions-index.json` vs `piosolutions-index.json`), merged at read time.
It reuses the vendored `pyosolver.py` UPI client to query a live Pio process (`show_hand_order` / `show_strategy` / `calc_ev` / `calc_results`), and refuses only the cross-exploitability GATE on a QRE artifact - `--cross-check` would have Pio rate how far from Nash a deliberately non-Nash strategy is, which measures the feature rather than a defect. Pio may still solve the identical tree for Nash alongside a QRE run so the two grids can be compared by eye, and engine-only extraction is unaffected.
Usage and workflow: see "Validation ladder" in `engine/README.md`.
