# HoldemTools — monorepo

This is a **single git repository** containing the HoldemTools frontend and backend side by side,
so cross-cutting (frontend + backend) changes can happen in one commit and one Claude Code session.

The repo was created by merging two previously separate repositories, with their **full commit
history preserved** under the `frontend/` and `backend/` subfolders.

## The subprojects

| Folder | Stack | Original repo | Role |
|---|---|---|---|
| `frontend/` | React + TypeScript + Vite + Tailwind | `rebrag/GTOLite` | Frontend web app |
| `backend/` | .NET 8 Web API + EF Core + SQL Server | `rebrag/HoldemToolsAPI` | Backend API (namespace `PokerRangeAPI2`, assembly `GTOLiteAPI`) |
| `watcher/` | Python + pywinauto + PioSOLVER | `rebrag/GTOLite-Helper-Script` (archived; snapshot copy, history stays there) | Postflop solve pipeline: claims uploaded gametrees from the SolveJobs queue, solves them, uploads solution blobs to ADLS. Two workers: the PioSOLVER watcher on Josh's PC, and the headless htsolver worker (`ht_solve_watcher.py`, no Pio, no GUI) for a server |
| `engine/` | C++20 + CMake + Ninja | (new in this monorepo) | Headless CFR/QRE solver CLI: config in, binary `.hta` artifact out. See `engine/CLAUDE.md` |

Each subfolder keeps its own `README.md`, and `frontend/` keeps its own `CLAUDE.md` with
frontend-specific conventions.
Defer to those for subproject-specific rules.

- Before planning or changing any UI, read `frontend/CLAUDE.md`.

Hosting: frontend on Vercel, API on Azure App Service.
Solver data is served from Azure Data Lake.
The postflop manifest / street-bundle / node-doc schemas the frontend consumes originate in
`watcher/extraction.py` - see `watcher/README.md`.
The watcher is operational tooling only: never deployed, never imported by frontend or backend.

## How they talk

- The frontend calls the API at `import.meta.env.VITE_API_BASE_URL` (set in `frontend/.env`).
- **Auth:** Firebase Auth on the frontend (`user.uid`, `user.getIdToken()`).
  - Every endpoint that reads or writes a user's data verifies the **Firebase ID token** server-side (`Authorization: Bearer <token>`):
    the frontend uses `frontend/src/lib/api.ts` `authedFetch`; the API uses JWT bearer auth
    (`Program.cs`, Firebase project id `gto-lite`) scoped per-controller via `[Authorize]`.
    The owner is always the token's uid (`CurrentUid()`), never a `userId` from the query or body (except that an admin may name a user on `api/handhistory`), and another user's row is a 404.
  - Anonymous on purpose: the preflop sim files on `api/files`, shared hand links (`api/shared/{token}`), and `api/warmup/sql`.
  - `/api/bankroll` trusted a client-supplied `userId` until 2026-12-15.
    The frontend still sends one, which the API ignores, so that the two could deploy in either order; it can be deleted once that API is live.
- When adding a feature that spans both sides, mirror the **bankroll** vertical slice as the
  reference pattern: `backend` Model + `AppDbContext` DbSet + EF migration + Controller,
  and `frontend/src/pages/<tool>/` + a route in `App.tsx` + a button in `NavBar.tsx`.

## The navbar's five tools

Brand on the far left, the tool pills on the right, the menu last, at every width.
The tools, in order: Bankroll Tracker (`/bankroll`), Hand Histories (`/hand-history`), Players (`/players`), Solutions (`/solutions/nlh`), Solver (`/solver`).
Each is its own section; `/hand-history/players` is a redirect to `/players`, and `/solver` is no longer one to `/solutions`.

**Solutions is a section with a page a game** (2026-12-25): `/solutions/nlh` is the No-Limit Hold'em viewer, `/solutions/plo` the Pot-Limit Omaha one, `/solutions/multiway` a hold'em flop of three or more.
`/solutions` itself is a redirect to `/solutions/nlh`, the default, carrying its query and hash (`SolutionsRedirect` in `App.tsx`, and a permanent redirect in `vercel.json`), so every `?open=` link minted before the move still opens its board.
The game is lowercase in the address, as `plo` is. There is deliberately no redirect from `/solutions/NLH`: whether `vercel.json` matches a source's case could not be confirmed from Vercel's documentation, and if it does not, that rule would redirect the page to itself forever (in the app the router matches either case).
It was the hold'em viewer's own address until then, and the rest of this file still calls that page `/solutions`: read it as `/solutions/nlh`.
New links name the full address (`solutionOpenUrl`, `jobSolutionUrl`, the navbar, `GameSwitch`); the indexed page, its canonical URL and its sitemap entry are `/solutions/nlh` (`lib/seo/pages.ts`).

Two names are easy to cross.
**Solutions** is the viewer of solved boards and lives in `frontend/src/pages/solver/` (it predates the split).
**Solver** is the tree builder that queues a solve and lives in `frontend/src/pages/treeSolver/`.

`/players` (`frontend/src/pages/handhistory/players/`) is the roster with the selected player beside it, the selection in the URL (`/players/:playerId`).
A player's hands are every hand whose replay payload links them to a seat (`Seat.playerId`), selected client-side from the one `/api/handhistory` fetch (`playerHands.ts` `indexHandsByPlayer`); there is no per-player endpoint.
The form logic is `usePlayerEditor` + `PlayerFormFields`, shared by the page and by `PlayerEditorDrawer`, which other pages still open.

## The solver engine (`engine/`)

The engine is a **headless, platform-agnostic C++ CLI** with **zero cloud and zero Firebase dependencies** - it reads a JSON config, writes a local binary artifact (`.hta`, spec in `engine/docs/artifact-format.md`), and exits.
Never add an Azure SDK, Firebase SDK, or GUI dependency to it.

It solves No-Limit Hold'em and, since 2026-12-04, heads-up Pot-Limit Omaha from the river or the turn (`game: "plo"`, artifact format 2; a four- or five-card board).
A PLO result is read with `engine spot`, which writes one decision in GTO Wizard's response shapes (`engine/README.md`); `api/plo` serves those documents and `/solutions/plo` draws them.
A PLO river is queued from `/solver` like a hold'em flop and its documents are published to storage by the worker (the `/solver` and `/solutions/plo` sections below) - `engine/docs/plo-plan.md` says what landed and what is next.
A PLO turn takes the same path since 2026-12-05: `/solver` queues one, the worker publishes every decision of it (each river's once per card), and `/solutions/plo` deals the river card ("A Pot-Limit Omaha turn" below).
A PLO flop solves on the sampled core since 2026-12-05 (pinned hero, external sampling, Monker-shaped hand buckets; graded by the exact best response, `engine/docs/plo-plan.md`, "A flop on the sampled core"), and since 2026-12-07 takes the same path from `/solver`: the worker solves it to a number of sampled deals, publishes its flop, and publishes each later street the first time somebody deals its card ("A Pot-Limit Omaha flop" below).
A hold'em flop of three or more players, from a recorded hand, takes that same path since 2026-12-10: `engine spot` reads two to nine seats, and `/solutions/multiway` draws the result ("A multiway hold'em flop" below).
So does a Pot-Limit Omaha flop of three players, from a recorded hand, the same day: the engine deals a PLO flop to two to six seats on the sampled core, and `/solutions/plo` reads it as it reads any PLO flop ("A multiway Pot-Limit Omaha flop" below).
Both are also built by hand on `/solver` since 2026-12-10, with three players picked there ("Three players on `/solver`" below).

The stack boundary around it:

- The engine writes local artifacts only.
- An **uploader** (a later pass: a small step in the .NET API or an extension of `watcher/`) moves artifact blobs to **ADLS Gen2** (`solves/{solve_id}/solution.bin`) and indexes metadata + the node byte-offset table in **Azure SQL**.
- The .NET API validates the caller's **Firebase ID token**, checks ownership in Azure SQL, and mints a short-lived **user delegation SAS** for the single blob; the browser then Range-GETs ADLS directly.
  Bulk float arrays never stream through the API and never go into SQL.
- **Firebase is auth-only** in this whole feature: no Firestore reads/writes, no Firebase Storage, no Admin SDK.
  All data goes the Azure route.

Current local-only path (the ADLS/SAS pieces above are not wired yet, deliberately):
`engine solve` -> `.hta` -> C# reader (`backend/Services/EngineArtifacts/`) -> `POST /api/engine/import` exports schema-4 JSON under `Engine:LocalSolutionsDir` -> `FilesController` serves it ahead of ADLS (dev-gated; never set that config key on a deployed instance) -> the existing `/solutions` viewer renders it unchanged.
That C# exporter is river-only and is on its way out: `python watcher/ht_bundles.py export` writes the same directory layout for a flop artifact through the path below.

### htsolver on the SolveJobs queue (the path that retires PioSOLVER)

A user-facing flop solve (the one `/hand-history/create` offers after a recorded hand, and the one `/solutions` offers from a preflop line) is a `SolveJobs` row, and **which solver runs it is a server-side switch**, never a client choice.

- `POST /api/gametrees` takes the Pio tree text and, beside it, an `engineTree`: the same spot as htsolver's tree block.
  Both are serialized from one `TreeParams` object (`frontend/src/lib/solver/engineTree.ts` and `treeConfig.ts`), so they cannot describe different spots.
  The API rebuilds the tree from a strict whitelist (`EngineTreeValidator`) and stores it in the gametree blob.
  The client describes WHAT the tree is; the worker owns HOW it is solved (accuracy target, iteration cap, time budget, threads, memory limit), so a public endpoint never hands a budget to a solver.
- **A job has a kind, and it lives on the row.**
  `SolveJob.Kind` is `sim` (a preflop-sim line on `/solutions`), `handHistory` (a recorded hand) or `standalone` (a tree built by hand on `/solver`; see the next section).
  The kind decides the routing switch, whether an identical submission is shared, who may see the board, which limits apply and which history the solve-time figure is taken over.
  `HasSeatMeta` is a different fact (the manifest is personalized) and is true for the last two; it is still read beside `Kind` wherever privacy depends on it, because a row written by an API build from before the column carries the column's default, `sim`.
- **A job also has a game, and that lives on the row too.**
  `SolveJob.Game` is `nlhe` (the column's default, so every row from before it is hold'em) or `plo`.
  It is read from the validated engine tree at upload, never from a field of the request, and it decides what a finished job IS: a hold'em job is a board in the Solution Library, a PLO job is a set of per-decision documents read on `/solutions/plo` ("A Pot-Limit Omaha river" below).
  Solve times are measured per game as well as per solver and kind.
- **And a seat count.**
  `SolveJob.Seats` is 2 by default and is read from the validated tree like the game.
  A hold'em job of three or more seats is a documents job as a PLO one is (`SolveJobGame.IsDocuments(game, seats)`): that one test is what the API asks wherever a library board and a set of documents part ways ("A multiway hold'em flop" below).
- `SolveJob.Solver` is `pio` or `htsolver`, chosen at upload from one switch per kind: `Solve:Solver:HandHistory` and `Solve:Solver:Sim`, both defaulting to `pio`, and `Solve:Solver:Standalone`, defaulting to `htsolver`.
  Flipping the App Service setting is the rollout and the rollback, with no deploy.
  ICM uploads and uploads without an engine tree always go to Pio.
  An admin may override per request (`localStorage["ht.solverOverride"]` in the browser), which is how one hand gets solved by both for comparison, and `POST /api/solvejobs/reroute` moves jobs still queued for the other solver.
- Each solver has its own claim route: `POST /api/solvejobs/claim` hands out only `pio` jobs and `/claim/htsolver` only `htsolver` jobs.
  A watcher can therefore never pop a job it cannot run, and a new worker pointed at an older API gets a 404 rather than Pio's work.
- `watcher/ht_solve_watcher.py` solves with `engine.exe` and converts on the machine that holds the artifact: `engine dump-streets` writes one JSON document per street, and `watcher/ht_bundles.py` adapts those into the dicts `watcher/extraction.py`'s builders already consume.
  **Schema 4 has exactly one definition, `extraction.py`, for both solvers**; do not add a second `.hta`-to-schema-4 implementation.
  A flop artifact is 3 to 6 GB with tens of thousands of river streets, which is why it cannot go through the API and why only the flop and the turns are uploaded.
- **Rivers are on demand.**
  `POST /api/noderequests` reads the board's manifest and routes on `manifest.engine.solver`: htsolver boards go to their own Storage Queue (`noderequests-htsolver`), Pio boards go where they always went.
  The worker keeps each `.hta` under an LRU disk budget and serves a river street in about a tenth of a second.
  A worker that does not hold the artifact (evicted, or solved on another box) re-solves it from `solve.json` beside the manifest, pinned to the iterations the original solve ran; the engine is bitwise deterministic at a fixed iteration count, so the re-solved river is byte-identical to one served from the original (verified end to end).
- **Index writers stay single.**
  The Pio watcher is the only writer of `piosolutions-index.json`.
  The htsolver worker never writes an index: it sends the entry with its status report and the API upserts `enginesolutions-index.json` with an ETag-conditional write (`EngineSolutionsIndex`), the same blob `/compare` publish mode uses, merged at read time.
- **Privacy rides on the `SolveJobs` row, not on the files.**
  `PostflopLibraryOverlay` shows a hand-history or standalone board only to its owner by matching the row's coordinates, so a job's `ResultStacks` / `ResultNodeName` are set when it is inserted, not at Done; a board published before its row had coordinates would list publicly (for a hand, with real names and hole cards).
- The solve-time notice is measured, not promised: `SolveJobTimings` reports the median claim-to-Done time of recent solves of the same solver and kind (`typicalSeconds`), and the frontend prints that.
  Standalone solves are their own kind there: a typed-in tree is not the same population as a sim's or a recorded hand's.
  That is hold'em's rule; a PLO job is measured with every PLO job of its street, whatever its kind.
- **A running solve reports its accuracy, and that is also a measurement.**
  The engine prints one line per checkpoint (`iter N ... (X% of pot) ...`) and flushes it, because under a worker its stdout is a pipe and an unflushed line arrives at exit.
  The worker parses it (`engine_proc.parse_progress_line`) and sends `{iteration, exploitablePct, targetPct}` on a keepalive at most every five seconds; the API keeps the last one on the `SolveJobs` row (cleared when a stale claim is requeued) and `GET /api/solvejobs/{id}` returns it as `progress`, which the pending card on `/solutions` prints under the elapsed time.
  There is deliberately no bar and no time-to-finish: accuracy falls fast and then slowly, so either would be a promise the numbers do not make.
  PioSOLVER jobs report none, and the field is null rather than zero until something has been measured.
- **A solve that runs out of time is published, labelled, not failed.**
  The engine stops cleanly at its time budget and the worker publishes what it has; `manifest.engine` then carries `converged: false` with `exploitable_pct_pot` and `target_exploitable_pct` (`ht_bundles.solve_accuracy`), and the `/solutions` line strip shows "Stopped early" with that accuracy as a percent of the pot and in chips.
  Honesty lives in that label, so three things hold: a solve that never measured its accuracy still fails (there is no number to print), a board rebuilt from a pinned re-solve is judged against the ORIGINAL target from `solve.json` (a pinned solve has none, and would otherwise shed the label), and a manifest without the keys makes no claim, which is every Pio board and every htsolver board from before them.

### `/solver`: a standalone tree, and the capabilities contract behind it

`/solver` is a tree builder that queues a solve on the htsolver worker and shows the result in the existing `/solutions` viewer.
It is built on `components/TreeBuilding.tsx` with the same one-view-plus-carry draft the solve modals use; the user types both ranges, the flop, pot, stacks and sizings instead of inheriting them.
With three players picked it edits a flop of three instead, which is another draft, another solve and another viewer ("Three players on `/solver`" below).
Three things the page does NOT ask (2026-12-24), in every form it draws:

- **No position.** The seats are numbered as MonkerSolver numbers them (`lib/solver/playerNames.ts`): Player 1 acts first, Player 0 is the button and acts last, and the seats between count up (three act 1, 2, 0; five act 1, 2, 3, 4, 0). The Players control is the whole choice, and one line under it says the order. The numbers are the page's: the upload still labels each seat with a position, because the API, the Solution Library and both workers key a board on them, and which position a count gets is fixed - `BB` and `BTN` heads-up (`DEFAULT_SEATS`), `SB`, `BB`, `BTN` for three, `solverPositions(count)` beyond. So a solved spot still reads BB / BTN on `/solutions`, `/solutions/plo` and `/solutions/multiway`. A draft saved while a position could be picked keeps its ranges and stacks, seat for seat, under the fixed labels.
- **No street.** The board says it, and since 2026-12-25 it is one board for every form: both games, heads-up or more, have a river's five slots and the tree starts wherever the cards stop - three a flop, four a turn, five a river (`startStreetFor` in `lib/solver/engineTree.ts`; a PLO draft carries the street too, `ploStreetOfBoard`, `withBoardStreet`). What the capabilities add is whether the solver can start there today: a street that is off blocks the Solve button with the layer's own reason.
  **The board is never held back to what can be solved**, so a board can be laid out that nothing runs, and Solve says so. Heads-up, both games start on any of the three streets ("A hold'em turn or river" below is hold'em's). What can still be laid out and not solved is a turn or river of three or more players, in either game: "The solver cannot start on the turn yet. A tree of 3 players starts on the flop." And any street against a layer that is behind: a hold'em turn against a worker from before 2026-12-25 reads "The solver cannot start on the turn yet. The worker publishes a flop with its turns and serves rivers on demand, so a tree has to start on the flop.", which `e2e/solver-page.spec.ts` holds against such a response. The page needed no change when the worker and the API caught up with hold'em's turn and river, which had been the point of the rule.
  The board is `components/BoardField.tsx`, drawn by both forms (`TreeBuilding`'s "slots" board and `PloTreeForm`), so it cannot differ by game: the slots, Random, the typed box with what is wrong with it on the label's line, and the 52-card picker. **The picker stays when the board is full**; only its own toggle hides it. A full board draws the cards that are not on it unavailable (`CardPicker`'s `full`) and leaves the ones that are pressable, which takes them off, so a card is swapped where it was picked. It used to close on a PLO board's last card. On `/solver` it is open from the start (`pickerStartsOpen`), a full board included; a solve modal opened on a flop it was given starts without it.
- **No bet size it insists on.** An empty Bet box is a player who checks or calls, and a street nobody bets is a street of checks: the engine builds those trees (dry-run 2026-12-24, hold'em and PLO, down to a hand checked to showdown), `EngineTreeValidator` never required a size, and the Pio text leaves the line out. The same holds in the solve modals on `/solutions` and after a recorded hand (`inspectTreeView` reports only sizes that cannot be read). A box that is filled in is still checked. Run for real the same day, on small ranges through the htsolver worker's own code with a fake store: a hold'em flop whose turn nobody bets, one where OOP never bets and one checked down all three streets (library bundles and a manifest each), and a PLO river where IP never bets, a river nobody bets (two decisions) and a turn checked through to its rivers (194 decisions). Not checked: `/solutions` or `/solutions/plo` drawing such a board, and PioSOLVER on a tree with a betless street (the worker's own fixture tree has had betless turn and river blocks all along).

The Game control draws each game as its hole cards (`components/GameIcon.tsx`): two for hold'em, four for Omaha, in the navbar icons' stroke.
`/compare` and `/multiway` stay development tools; `/solver` reuses their components and forks nothing.
The saved-tree library (`pages/compare/TreeLibrary.tsx`) is not on it: that component is typed on `/compare`'s `BuilderState`, and its saved trees carry knobs this page cannot honour (seat counts, turn and river roots, solver settings).

**A standalone upload** goes down the ordinary path (`uploadGameTree` -> `POST /api/gametrees`, Pio text and engine tree from one `TreeParams`) with `kind: "standalone"` and a `label`.
For that kind the API reads nothing else from the body: `StandaloneUpload` derives the folder, line, seats and seat metadata from the **validated engine tree**, whose two seat labels must be positions in postflop acting order (`GameTreeCoordinates.PostflopOrder`, the watchers' `POSTFLOP_ORDER`), OOP first.
Five things follow from the kind:

1. **Routing**: `Solve:Solver:Standalone`, default `htsolver`. The client never picks.
2. **No dedupe**: today's dedupe key is folder, line, position and board, on which two users' different trees agree. Only `sim` jobs are ever shared, and a standalone blob's name carries a random `_sa=` token, so two trees on one board can never publish to one path.
3. **Owner-only**: the board lists only for its author (the overlay above), and `GET /api/solvejobs/{id}` answers 404 to anyone else.
4. **Limits** (`StandaloneLimits`): admins unlimited; everyone else `Solve:Standalone:MaxOpenJobs` (1) open at a time and `Solve:Standalone:DailyCap` (10) in a rolling 24 hours. Over a limit is a 429 with the reason. A recorded hand's PLO solve draws on the same budget ("A recorded hand is solved in its own game" below).
5. **Timings**: their own kind (above).

**Pro is a UI gate only.**
The page is for Pro and admin (`useCurrentTier`, `ProUpsell`), but a user's tier lives in Firestore and the API has no source for it, so any signed-in account can post a standalone upload.
The server-side protection is the limits above, not the tier.
"Admin", in the page, is whoever the API reports as unlimited; the frontend has no other notion of one.

**What a board with no preflop sim needs** turned out to be what a hand-history board already had.
The viewer is driven by the manifest alone: a synthetic `{stacks}` folder that is not a sim folder (so `openSolvedBoard` does not try to open one), `alive_positions` for OOP and IP, and `seat_meta` for the table (which is also what makes the line strip start at the FLOP card rather than at a preflop line there is none of).
A standalone upload supplies all three from its tree.
It sends no chip scale, so the board reads in big blinds like a sim, and its folder tokens are the effective stack **floored**, because a token above the real stack would read as money already paid in before the flop.
The name the user typed stays on the job row (never the shared index or the manifest): the overlay hands it to its owner as `label` with `source: "standalone"`, the library lists it under "From the solver", and the line strip shows it ahead of the FLOP card.

**The page learns what it can offer from the running system.**
The frontend deploys on merge and the server's engine changes only when `update.ps1` runs, so no list of supported games may live in the frontend.
Three layers each state their limit in one place:

- **Engine**: `engine capabilities` prints one JSON document - schema, version and build, and per game the seat counts each core takes, the streets a tree may start on and the tree options it reads. It is declared (`engine/src/config/capabilities.cpp`) and `engine/tests/test_capabilities.cpp` pins it to config validation in both directions; see `engine/CLAUDE.md`.
- **Worker**: `PIPELINE_LIMITS` in `watcher/ht_solve_watcher.py`. The engine already solves multiway postflop, but this queue publishes schema-4 bundles that are `oop`/`ip`-keyed, so a hold'em tree bound for the library is heads-up, starting on the flop, the turn or the river; a hold'em flop of three seats or more is carried as per-decision documents instead, up to `HT_NLHE_MAX_SEATS` (`per_game.nlhe`). `pipeline_refusal` enforces the same table on every job.
  A game whose limits differ from hold'em's has its own entry under `per_game` (`plo`: heads-up, a flop, turn or river start, on the two cores its `cores` names - the vectorized one for a turn or a river, the sampled one for a flop, as the engine's own per-core `starting_streets` say - and, on a flop only, up to `HT_PLO_MAX_SEATS` players); the table's top-level `players`, `starting_streets` and `cores` stay hold'em's and its schema stays 1, so an API from before `per_game` reads the report as it always did.
- **API**: `EngineTreeValidator.Limits`, per game (`Nlhe`: two to nine players; `Plo`: two to six; for both, three or more on a flop only, and a flop on three board cards, a turn on four or a river on five - a starting street is listed with its board size), which the validator's own checks read.

The worker runs `engine capabilities` at startup and posts it with its limits to `POST /api/solver/capabilities` (watcher key), repeating every `HT_CAPABILITIES_REPORT_SECS` as its liveness signal; the API keeps the latest report per worker in `SolverWorkerReports`.
`GET /api/solver/capabilities` answers a signed-in user with the **intersection** (`SolverCapabilities`), and for every value ruled out names the layers that rule it out, so when the engine gains a game or more seats the page shows what still blocks it.
Pot-Limit Omaha is the live example of both halves: every layer now carries a heads-up river, so the page offers it; and each layer that falls behind is named - an engine build from before PLO, a worker from before its `per_game` entry, or the API itself, which answers a non-admin with its own reason while `Solve:Plo:Enabled` is off.
Its turn was the example of a single value ruled out until every layer carried one (2026-12-05), and still is against a worker from before it: the engine reports `["turn", "river"]` for the game, so the page draws the Turn option, off, naming that worker as what has to change.
Its flop is the example of a value only one core offers (2026-12-07): the engine names it under the sampled core's own `starting_streets`, and a worker from before the flop runs only the vectorized core, so against that worker the page draws Flop off and names the worker ("starts a PLO tree on the flop only on a core this queue does not run").
No report, a stale one (`Solve:Capabilities:StaleSeconds`, 300), an engine with no document, or a schema the API does not know all mean the solver is unavailable.
The page renders its game and player controls from that response (`lib/solver/capabilities.ts`): an unknown future value is a disabled, labelled option, never a crash, and submission is blocked while the solver is unavailable.
The page is one more layer with a limit of its own, `PAGE_BUILDS`, per game: it has a form for a flop, turn or river in both games (a board of three to five cards), of two to nine seats for hold'em and two to six for PLO, and anything else the API enables stays off here with "this version of the page cannot build it yet".
Listing a street says the page can build the tree, not that anything solves it: hold'em's turn and river were listed before the worker and the API carried them, and are on only when the response says so ("No street" above).
Its seat counts are the most the forms can draw, not what is offered: how many players a tree may have today is the response's answer, a count at a time.
The controls are a courtesy; the API validates every upload whatever the page allowed.

**Every pairing deploys in either order.**
A new worker against an old API logs the 404 on its report and keeps solving.
A new API with an old worker has no report and says unavailable.
A new frontend against an old API gets a 404 on capabilities and shows "not switched on yet".

The contract is pinned end to end by three files of real output, each produced by one layer's tests and read by the next's: `watcher/tests/fixtures/engine_capabilities.json` (the engine's document), `watcher/tests/fixtures/capabilities_report.json` (the worker's report; the backend suite reads this very file) and `frontend/e2e/fixtures/solver-capabilities.json` (the API's response; the frontend specs are driven by it).
`frontend/e2e/fixtures/solver-default-upload.json` is the upload the page emits for its default spot; the backend suite posts it, and it is what was run through the real worker and engine on the server.
`frontend/e2e/fixtures/solver-nlhe-turn-upload.json` and `solver-nlhe-river-upload.json` are the same tree on `Ks 7d 2c 5h` and `Ks 7d 2c 5h 9s`: the backend suite posts them (`LaterStreetSolveTests`), the worker's suite runs the real engine's `dry-run` and a real solve over them (`test_later_streets.py`), and `e2e/solver-page.spec.ts` holds the page itself to those bytes.
`frontend/e2e/fixtures/solver-plo-upload.json` is the same for the default PLO river: the backend suite posts it, and the worker's suite composes a solve config from its tree and runs the real engine's `dry-run` over it.
`frontend/e2e/fixtures/solver-plo-turn-upload.json` is the default PLO turn, held the same ways.
`frontend/e2e/fixtures/solver-plo-flop-upload.json` is the default PLO flop: the backend suite posts it, and the worker's suite composes the sampled solve config from its tree and runs the real engine's `dry-run` over it.
`frontend/e2e/fixtures/solver-multiway-upload.json` and `solver-plo-multiway-upload.json` are the default three-way flops of the two games, held the same ways; `e2e/solver-multiway.spec.ts` writes them, with the same variable, and beside them `solver-multiway4-upload.json` and `solver-plo-multiway4-upload.json`, the default four-way flops.
After a deliberate change, regenerate in that order (`engine.exe capabilities`, then `UPDATE_FIXTURES=1 dotnet test`, then `WRITE_SOLVER_FIXTURE=1` on `e2e/solver-standalone.spec.ts`).

#### A Pot-Limit Omaha river

Choosing Pot-Limit Omaha on `/solver` swaps the tree panel for `pages/treeSolver/PloTreeForm.tsx`: five board cards, a pot, one stack, per-seat bet and raise sizes, and two ranges **typed** in the engine's PLO syntax (there are 270,725 four-card hands, so there is no grid to paint) or, where the catalogue has any, picked as a preset ("Range presets" below).
What a draft means, what blocks it and what it uploads are `lib/solver/ploStandalone.ts`; the two games keep separate drafts and the page remembers which was open.

- **The upload** is the standalone upload with `engineTree.game: "plo"` and no Pio text (PioSOLVER has no Omaha, so the engine tree is the whole description and the API takes the board from it).
  `EngineTreeValidator` holds it to the PLO limits: a five-card board, two seats with equal stacks, sizing for the river alone, and ranges held to the syntax's alphabet and a length cap - whether a range PARSES is the engine's to say, at the worker's `dry-run`, whose refusal becomes the job's error.
- **Raises are counted two ways and `engineMaxRaises` is where they meet.** The engine's `max_raises` counts every aggressive action on a street, the opening bet included, so its 1 is a bet nobody can raise. The form says "raises after a bet" and sends that number plus one. Sending the form's number unchanged silently drops a raise; the worker's real-engine test holds the default spot to ten decisions for that reason.
- **Always htsolver, and behind a switch.** `PloSolves.Refusal` answers both the upload (a 403 with `plo_off` or `plo_solver`) and the capabilities response (the API layer's reason), so the page and the endpoint cannot disagree. `Solve:Plo:Enabled` (default off) opens it to every account; admins are always let in, which is how it is tried on the deployed site first. While `Solve:Solver:Standalone` is `pio` nobody can queue one.
  Everything else about a standalone solve applies unchanged: owner-only, never shared, the same limits.
- **The worker publishes documents, not bundles.** `watcher/ht_solve_watcher.py` solves the river, then asks `engine spot` for every decision of the tree (`watcher/plo_spots.py` walks it from the root, a breadth-first level at a time, through `engine spot --batch`: one process per slice of a level, which reads the artifact once; an engine from before the flag is asked one document at a time) and uploads the answers gzipped under the job's id:
  `plosolutions/{job_id}/spots/{line}/{next-actions|solutions-200|solutions-1000|players}.json.gz`, where `{line}` is the river action line (`X-R10`) and `_root` is the empty one, and last of all `plosolutions/{job_id}/solve.json`, the artifact's metadata, which is what the API lists the solve from.
  That is a blob a document, and it is how every solve was published until 2026-12-26. A worker the API has told it reads them now packs each street's documents into one file instead ("A street is one file in storage" below): the documents, and every byte a request is answered with, are the same.
  The strategy documents are asked exactly as `/solutions/plo` asks them (the top 200 or 1000 hands at a weight floor of 0.01), which is the whole set of requests the page makes.
  Beside them, for the decisions nearest the root, is `range.json.gz`: the acting seat's whole range, which the page's hand search runs over ("The typed search" under `/solutions/plo` below).
  It goes to the first `HT_PLO_RANGE_DECISIONS` (60) decisions of a walk, breadth first - every decision of a river, a turn tree's turn decisions and never its rivers (a thousand of them at half a megabyte each), a flop's flop and then each street as it is dealt - and `solve.json` lists which under `documents.ranges`.
  The worker asks only an engine that has the response: it probes once (`engine spot` on a file that is not there with `--response range` exits 1 from an engine that knows the value and 2 from one that does not), so a new worker beside an old engine publishes what it always did.
  There is no schema-4 bundle, no manifest, no library index entry and no kept artifact: a PLO job never appears in `/solutions`, and a solve too big to walk (`plo_spots.MAX_DECISIONS`) is refused before it is solved.
- **It is solved to 0.02% of the pot, ten times further than a hold'em flop** (`HT_PLO_ACCURACY_POT_PCT`; the worker's report says so under `pipeline.solve.per_game`).
  At the hold'em target of 0.2% the root value was already right, but the frequencies were a point or more from where they settle and from MonkerSolver's; at 0.02% they agree to a tenth of a point, for about twenty seconds instead of eight (`engine/docs/plo-plan.md`, "Against MonkerSolver").
- **A solve that stops early is published and labelled**, as a hold'em one is: `solve.json` carries the target and whether it was reached, the list row carries `target_exploitable_pct` and `converged`, and `/solutions/plo` prints "Stopped early" with the target.
- The layout is a contract between the worker and the API, pinned by `watcher/tests/fixtures/plo_published.json`: real `engine spot` output through the worker's own publishing code, which the backend suite serves `api/plo` from. Regenerate it with `HT_ENGINE_EXE=<engine.exe> UPDATE_FIXTURES=1 python -m pytest tests/test_plo_job.py` in `watcher/`.

#### A Pot-Limit Omaha turn

A PLO tree may also start on the turn, and everything above holds for it except what a second street and a deal change.

- **The form.** A heads-up PLO draft's `street` (`PloDraft.street`, saved with the draft) follows its board: four cards are a turn. There is no street control (it was "Starts on" until 2026-12-24). A turn is a sizing block per street; the river's keys kept their names, so a draft saved before the turn still reads. The page never rewrites a draft to a street the solver can run: a turn board opened against a worker that cannot solve one stays a turn, and the Solve button is blocked with "The solver cannot start on the turn yet." and that layer's reason; a fifth card makes it a river.
- **The upload** has a four-card board and `bet_sizing.turn` beside `bet_sizing.river`. The validator wants a sizing block for exactly the streets the tree bets on: a turn tree without the river's, or a river tree with a turn's, is refused.
- **Every decision is published at solve time, each river's once per card**, rather than a river being served when it is opened as hold'em's are. It is how GTO Wizard addresses a spot (an action that ends a street has `next_street: true`; the client adds a card to `board` and asks again), it leaves the deployed API with no artifact and no engine, and it is small: the default turn is 27 MB. The keys under `plosolutions/{job_id}/spots/` are `_root`, `_turn/{turn line}`, `_turn/{turn line}/{card}/_root` and `_turn/{turn line}/{card}/{river line}`; a river tree's are unchanged. As street files that is one file for the turn (`streets/_root.zip`) and one for the river after each line and card (`streets/_turn/{turn line}/{card}.zip`). A turn may have `plo_spots.MAX_TURN_DECISIONS` (6,000) decisions where a river has 400.
- **Solved to 0.1% of the pot, not the river's 0.02%** (`HT_PLO_TURN_ACCURACY_POT_PCT`), because a turn is the expensive case: 0.02% would be most of the time budget. The worker's report names its targets per game and per street (`pipeline.solve.per_game`), the capabilities response passes them on as `solve.perGame.{game}.targetExploitablePct` and `.perStreet.{street}`, and the page prints the one for the form on screen - it used to print hold'em's for everything.
- **A PLO tree has its own memory limit** (`HT_PLO_MEMORY_LIMIT_GB`; unset, three quarters of the machine's RAM divided by the solve slots, never below `HT_MEMORY_LIMIT_GB`). The engine's estimate for a turn is loose and grows with the thread count - 77 GB at twenty threads and 123 GB at forty for the default turn, which peaks at 27 GB - so a hold'em flop's limit refuses every full-range turn.
- **Solve times are measured per street**: `SolveJobTimings` counts a PLO job only among PLO jobs whose board has as many cards, so a river's twenty seconds never becomes a turn's estimate.
- **Measured, the default turn** (every hand for both seats, `Ah Kd 7c 4s`, pot 2000, stacks 8000, one bet size and one raise on the turn, two and one on the river; twenty threads, through the worker's own code): 1,590 decisions, 200 iterations and 537 s to 0.097% of the pot, 130 s to read the decisions back with eight `engine spot` readers (`HT_SPOT_WORKERS`; 60 s through `--batch` on the engine of 2026-12-05, measured beside the worker rather than in it), 6,360 documents and 27.4 MB gzipped, 11.4 minutes for the whole job.

Two more files pin it. `watcher/tests/fixtures/plo_turn_published.json` is a small real turn through the worker's publishing code, with the rivers of two cards kept (regenerate with the river fixture's command and `-k turn`), and `frontend/e2e/fixtures/plo-turn-spots.json` is what `api/plo` serves from it (`backend/Tests/PloSolveTests.cs` writes it through the published path, which needs no engine, so CI holds it).

#### A Pot-Limit Omaha flop

A PLO tree may also start on the flop (2026-12-07). It is solved on another core and published another way; everything else about a PLO solve holds.

- **The form.** Three board cards are a flop. A flop tree is a sizing block for every street, kept apart from the turn and river trees' (`PloDraft.flopTree`), with one box they do not have: OOP's **Lead** on the turn and the river, a bet into the player who bet the street before (the engine's `donks`; an empty box sends none, and OOP then checks to the bettor). The defaults are the tree the solve time was measured on: a third and three quarters of the pot on the flop, half and pot with the same leads on the turn and the river, a pot raise, and `preflop_aggressor: "none"`, so OOP's flop bet is an ordinary bet. A board still being picked (fewer than three cards) is read as a flop, so that is the sizing a new draft shows until its cards are in.
- **The upload** has three board cards and `bet_sizing.flop`, `.turn` and `.river`; the validator takes `donks` under `oop` only.
- **Solved to a number of deals, not to an accuracy** (`watcher/ht_solve_watcher.py`, `PLO_FLOP_SAMPLED`): the sampled core with the pinned hero, external sampling and `monker_plo` buckets, the bucketed export, and a number of deals that follows the tree's size or `HT_PLO_FLOP_MAX_SECONDS` (2,700), whichever comes first. The deals are forty for each storage cell the engine's dry run reports (`PLO_FLOP_DEALS_PER_CELL`, `Settings.plo_flop_deals_for`; a cell is a bucket's action at a decision), never fewer than 20 million and never more than `HT_PLO_FLOP_DEALS` (one billion): forty a cell is what the default flop gets from a billion, and deals a cell is the measure on which two trees eight times apart in size were rated within a point of each other (2026-12-08, the same section of `engine/docs/plo-plan.md`). So the default flop and anything larger runs a billion as before, and a pot-or-check flop at SPR 4 runs 137 million in 85 seconds; the capabilities response's `deals` is the cap, and the page says "at most". There is no accuracy target and no running accuracy, because the exact best response that grades a flop costs more than solving it (about 26 minutes on twenty threads): the pending card shows elapsed time only, the capabilities response gives the flop `deals`, `maxSeconds`, `core` and `abstraction` instead of a target (`solve.perGame.plo.perStreet.flop`), and the page prints those. A run that hits the time budget first is published, and the list row's `sampled` object says how many of its deals it ran.
  On the measurement spot (46/42% ranges, 96.5bb behind a 7.5bb pot, the same sizes) a billion deals take 33.8 minutes on one socket and leave 6.4% of the pot; the floor of `monker_plo` there is about 6% (`engine/docs/plo-plan.md`, "Time to the floor").
- **The flop is published when it is solved, its most played turns right after, and every other street when its card is first dealt.** A flop tree has hundreds of turn streets (441 for the page's default heads-up flop, 1,519 for a three-way one) and far more rivers, so the worker publishes the flop's decisions at Done, uploads the artifact beside them (`plosolutions/{job_id}/artifact.hta`) and keeps it under its disk budget. A decision on a street nobody has dealt is a `202 {pending, street, retry_after_ms}` from `api/plo`, which puts `{kind: "plo", job_id, flop_actions, turn_card, turn_actions, river_card}` on `noderequests-htsolver` (at most once per street per five minutes; a queue that refuses is a 503). The worker reads that one street through `engine spot --batch`, uploads its documents and last of all `block.json` beside the street's first decision: `{decisions}`, or `{error}` for a street it could not publish, which the API then answers as a 400 with that reason. (A street published as one file is up when its file is and has no `block.json`, except that `{error}`: below.) A worker that does not hold the artifact fetches it from beside the documents rather than solving again. `/solutions/plo` asks again every `retry_after_ms`, never while the tab is hidden, and stops after three minutes with an "Ask again" button.
  Since 2026-12-26 (in the code, not deployed) the worker does not wait to be asked for a flop's turns: once the job is Done it publishes them itself, the ones behind the most played flop lines first, within a budget, and the 202's `retry_after_ms` is half a second for a street that has only just been asked for ("A flop's turns are published when it is solved" below). What is described here is every river, and a turn past that budget.
  Measured on the measurement spot's 641 MB artifact: 5.4 to 5.8 s to read a street of ten decisions with eight readers (2026-12-07), which is where the page's "about ten seconds" came from; no page names a wait any more.
  **In the code since 2026-12-25, and not deployed**: where the engine has `engine spot --street` the worker reads a street in ONE process and one opening of the artifact (the engine walks the street and writes `--batch`'s documents, byte for byte), and falls back to the level-at-a-time walk on an engine without the flag. Read alone, on kept artifacts: a PLO street of ten decisions in 0.67 s against 6.0 s, a three-way hold'em street of 33 in 0.41 s against 11.8 s (`engine/docs/plo-plan.md`, "Reading a street in one process"). That step left the page's sentence and the 202's `retry_after_ms` alone; the wait on the real queue has not been measured.
- **Measured, the default flop** (every hand for both seats, `Kh 9h 4c`, pot 2000, stacks 8000, the default sizes; twenty threads on one socket, through the worker's own code with an in-memory store): 393,676 decisions, one billion deals in 22.6 minutes, 23.5 minutes for the whole job, 2.9 GB at the peak, against an estimate of 0.97 GB (both fixed the same day: the estimate is now 1.89 GB and that peak 1.86 GB, `engine/docs/plo-plan.md`, "The sampled flop's memory estimate"), a 0.67 GB artifact, and 5.7 to 5.9 s for the flop and for each street read on request. With row EVs (2026-12-08) the estimate is 2.10 GB, the peak 2.07 GB and the artifact 0.82 GB, and the flop has its first exact rating: 2.6% of the pot after 983 million deals (4.7% after 123 million), its root frequencies still moving two points a doubling.
- **Nothing made up becomes worker work.** Before anything is queued, the API checks the line against the documents already published: the action that closes a street must be one the previous decision offers and must end the street there (`next_street`), the card must not be on the board, and a river behind a turn that is not up asks for the turn first.
- **The keys** under `plosolutions/{job_id}/spots/` are `_root` and `_flop/{flop line}` for the flop, then `_flop/{flop line}/{turn card}/_root` and `.../_turn/{turn line}`, then `.../_turn/{turn line}/{river card}/_root` and `.../{river line}` (`plo_spots.key_of`, `PloSolveStore.PloPublished`). As street files: `streets/_root.zip` for the flop, `streets/_flop/{flop line}/{turn card}.zip` for a turn and `streets/_flop/{flop line}/{turn card}/_turn/{turn line}/{river card}.zip` for a river.
- **EVs are each bucket's** (2026-12-08). A bucketed export keeps a strategy per bucket and no value per hand, so the worker asks the solve for row EVs (`algorithm.sampled.row_ev` in `PLO_FLOP_SAMPLED`): the mean value of each action over the sampled deals that reached the bucket, kept during the solve for 8% of its deal rate and 0.2 GB (780k to 718k deals a second on the default flop; `engine/docs/plo-plan.md`, "EVs for a sampled flop, and deals that follow the tree"). `engine spot` prints a bucket's EV for each of its hands, `null` for a bucket fewer than 100 deals reached (a river deep in a rarely played line can be all nulls), the acting seat's EV as the mean over every bucket a deal reached - the thin ones included, or the seat's EV would be that of the hands that get there most - and `null` under 1,000 deals at the decision, and the other seat's as the pot minus it; `/solutions/plo` says under the hands table that an EV is the group's average. A flop solved before that date has none: `engine spot` writes `ev: null` and lists a strategy's hands by how often they take the action, and `/solutions/plo` drops the EV columns and the seat EV, which is also what it does on a street with no EVs. Either way `/solutions/plo` labels the solve from the list row's `sampled` object (`deals`, `requested_deals`, `abstraction`, `stopped_reason`), never with an accuracy it does not have.

Two more files pin it: `watcher/tests/fixtures/plo_flop_published.json`, a small real flop through the worker's code with one turn and one river published off the queue (regenerate with `HT_ENGINE_EXE=<engine.exe> UPDATE_FIXTURES=1 python -m pytest tests/test_plo_flop.py` in `watcher/`), and `frontend/e2e/fixtures/plo-flop-spots.json`, what `api/plo` serves from it plus the 202 body (`backend/Tests/PloFlopSolveTests.cs` writes it with `UPDATE_FIXTURES=1`; it needs no engine, so CI holds it).

#### A street is one file in storage

Everything above uploads a blob a document, and that is what publishing costs: an exact turn was 6,752 uploads and 273 s of them, more than it spent reading the decisions.
Since 2026-12-26 the street is the unit of storage as it already was the unit of work, and the decision stays the unit on the wire.
**It is in the code and not deployed**, and nothing a page reads changed: no route, no request and no byte of a response.

- **The layout** (`watcher/plo_spots.py`, layout 2; a blob a document is layout 1). Every decision is on exactly one street - the betting between two deals - and a street is one blob, `plosolutions/{job_id}/streets/{street}.zip`. `{street}` is what the keys of the street's decisions begin with: `_root` for the street a solve starts on, `_turn/{turn line}/{card}` for a turn solve's river, `_flop/{flop line}/{turn card}` for a flop solve's turn and `_flop/{flop line}/{turn card}/_turn/{turn line}/{river card}` for its river. Inside it each document of each decision is a member, `{line}/{document}.json.gz`, where `{line}` is the decision's line on that street and `_root` its first decision. A decision's key did not change: `solve.json` lists the same `documents.lines`, and the key says which file and which member (`plo_spots.locate`, `PloPublished.StreetOf`).
- **A member is the blob layout 1 uploads, byte for byte**: `engine spot`'s bytes, gzipped with no timestamp, and **stored** in the archive, not deflated a second time. So the API hands a member on exactly as it hands a blob on (`Content-Encoding: gzip`, untouched). The archive carries no clock and no host mark, so the same street is the same file. The engine writes no archive: packing is the worker's (`pack_street`, Python's `zipfile`).
- **A Pot-Limit Omaha whole range stays the blob it was** (`spots/{key}/range.json.gz`): it is megabytes where the rest of its street is kilobytes, and most readers never ask for it. A hold'em range is the strategy document, so it is a member. A street's ranges go up before its file does, so a street is never up without them.
- **A street is up when its file is; there is no `block.json`.** One the worker could NOT publish is recorded where it always was - `{error}` in a `block.json` where the street's first decision would be - which the API reads only when the street's file is not there, and answers with the same 400 and the same reason.
- **An empty blob is not a street.** An upload is a create and then the bytes, so a street's name holds nothing for a moment, and for good if the worker died between the two. Bytes that are not a whole archive are therefore a street that is not up (`plo_spots.is_street_file`, `PloStreetFile.Read`): the API answers the same 202 and remembers nothing, and the worker publishes over them when the message comes back.
- **A solve stays in the layout it was published in**, which is its `solve.json`'s `layout`. A street of it read on request days later is written the way its flop was, and the API learns the layout once a solve (`PloSolveLibrary.LayoutAsync`; a `solve.json` that names none is layout 1). **Every solve already in storage is read exactly as it was**: the one new step for such a solve is learning its layout, a read of `solve.json` that is remembered and that the page's list of solves has usually made already, and each document is then the same read of the same blob.
- **The API** (`backend/Services/PloSolveStore.cs`). `PloSolveLibrary.ReadAsync` finds a document from its decision's key: a member of the street's file where the solve is laid out that way and the file is there, otherwise the blob at the document's own path. The controller above it is one code path for both. A street's file is fetched once and kept in memory (`PloStreetFiles`: the least recently read go first; `Solve:Spots:StreetCacheBytes`, 64 MB unless set; the requests of one decision share one read; a street that is not there is never remembered). So a street of a dozen decisions is one read of storage where it was three or four a decision.
- **The checks before a street is queued are the same checks**, made against either layout: the action that closes a street is looked up in the tree document of the decision before it, read from wherever that solve keeps it; a card on the board is refused; a river behind a turn that is not up asks for the turn first.
- **A street an older worker wrote under a solve of street files is still served.** When a street's file is not there the API looks where it always looked, a blob a document and a `block.json`, so a worker rolled back to before this change does not strand a street it publishes.
- **Either order.** The worker writes street files only once the API has said it takes them: the answer to its capabilities report (`POST /api/solver/capabilities`) carries `spotLayouts: [1, 2]` (`PloPublished.WrittenLayouts`), which the worker reads every minute (`api_spot_layouts`, `Worker.publish_layout`). An API from before this answers without the key and is sent layout 1, which the worker still writes; a new API beside an older worker reads the layout 1 it gets. A worker starts on layout 1 until its first answer, and a report that fails changes nothing.
- **The switch.** `Solve:Spots:StreetFiles = false` on the App Service takes 2 out of that answer, so new solves go back to a blob a document within a minute and with no deploy. It never changes what is read.
- **What does not go back.** An API rolled back to a build from before this cannot read a solve published as street files: it lists it and answers a 400 for every decision of it ("this solve's documents are missing" at its root). Turn the switch off first and no more are made; the ones already made need this API or a later one.
- **Measured** (2026-12-26, through the worker's own code - `process_job` and the queue handler - with the in-memory store its tests use; each solve published once in each layout, bytes as uploaded, the flops' artifacts left out):

  | Solve | A blob a document | A street a file |
  |---|---|---|
  | The page's default exact PLO turn, 1,590 decisions | 6,367 blobs (6,360 documents, 6 whole ranges, `solve.json`), 43.4 MB | **248 blobs** (241 street files - the turn, and a river for each of five lines and 48 cards - 6 whole ranges, `solve.json`), 44.2 MB |
  | A heads-up PLO flop, every hand for both seats: the flop, 11 decisions | 56 blobs (44 documents, 11 whole ranges, `solve.json`), 6.14 MB | **13 blobs** (1 street file of 0.32 MB, 11 whole ranges of 5.82 MB, `solve.json`), 6.15 MB |
  | ... a turn of it on request, 8 decisions | 41 blobs (32 documents, 8 whole ranges, `block.json`), 3.53 MB | **9 blobs** (1 street file of 0.24 MB, 8 whole ranges), 3.53 MB |
  | ... a river of it on request, 8 decisions | 41 blobs, 3.42 MB | **9 blobs**, 3.43 MB |
  | A three-way hold'em flop: the flop, 33 decisions | 100 blobs (99 documents, `solve.json`), 171 KB | **2 blobs** (1 street file of 175 KB, `solve.json`), 184 KB |
  | ... a turn of it on request, 33 decisions | 100 blobs (99 documents, `block.json`), 163 KB | **1 blob**, 175 KB |
  | ... a river of it on request, 33 decisions | 100 blobs, 138 KB | **1 blob**, 150 KB |

  The turn was solved for this by engine build `a156a37a504b` (built in a worktree, not the live worker's) with the live worker's settings (twenty threads on one socket; 200 iterations to 0.097% of the pot) and published twice from the one artifact; its documents are 40.3 MB, where the same turn's were 27.4 MB when it was first measured on 2026-12-05. The two flops are kept artifacts of real jobs (`Tc Jc 4d`, 611 million deals; `Ks 7d 2c`, the 2026-12-10 measurement job), run through the job with the solve replaced by a copy of the artifact, then a turn and a river asked for off the queue.
  **What packing costs**: an archive adds about 130 bytes a member - 2% on Omaha's documents, 8 to 10% on hold'em's, which are small - and takes 0.15 s for the whole turn (its 6,360 members into 241 files, where listing them as blobs takes 4 ms) and 1 to 2 ms for a street on request (`plo_spots.uploads_for`, single-threaded, medians of nine runs on the machine while it was idle).
  **What it leaves**: an Omaha street on request is still one upload for each decision that has a whole range, 9 where it was 41, and those ranges are 93% of its bytes. One second file a street for the ranges would make it two.
- **Not measured: the upload itself.** Nothing here touched storage, so the 273 s that an exact turn's 6,752 documents took has no measured counterpart; an upload is a few round trips whatever its size, so the time should follow the blob count, but that is an expectation and not a figure. Nor measured: the API's cache under real traffic, a street file fetched from storage (0.15 to 0.3 MB, where a document was a few kilobytes), and anything on the live worker.

Each of the five published fixtures is now kept twice (`watcher/tests/published.py`): a street a file in `watcher/tests/fixtures/`, and under `watcher/tests/fixtures/layout1/` the files as they were, a document a blob, which is what a worker still writes for an API from before this. A fixture holds a street file as `{member: document}`, readable and diffable, and the river fixture also holds its one street file as the bytes the worker uploaded (`archives`, base64), which is what the API's reader is held to (`backend/Tests/PloStreetFileTests.cs`). The backend suite serves every fixture in both layouts - `PloSolveTestsLayout1` is `PloSolveTests` again over `layout1/` - and both runs hold the frontend fixtures (`plo-turn-spots.json`, `plo-flop-spots.json`, `multiway-spots.json`, `plo-multiway-spots.json`), which regenerate byte for byte; only the street-file run writes them under `UPDATE_FIXTURES=1`. The regeneration commands are the ones above and write both layouts.

Not done: converting a solve already published (it stays a blob a document, and is read as one); the ranges of an Omaha street as one file; a member read by range from storage instead of the whole file being fetched; a cache shared between API instances; anything for heads-up hold'em, which stays on the library path. (Turns published at solve time and the shorter first retry were the next step of the plan this is part of, and are the section below.)

#### A flop's turns are published when it is solved

The complaint that started this work was ten seconds to see a turn after dealing its card.
Reading a street in one process and publishing it as one file took most of that off a street read on request; since 2026-12-26 the turn a reader deals is usually not read on request at all.
**It is in the code and not deployed.**
No route, no request and no document changed, and every solve already published is read exactly as it was.

- **What.** For every documents job that starts on the flop - a heads-up Pot-Limit Omaha flop, and a flop of three or more players in either game - the worker publishes TURN streets by itself, without anybody dealing a card: each one a street file, read and uploaded by the very code that publishes a street asked for on the queue (`Worker._prepublish_turns` in `watcher/ht_solve_watcher.py`). A turn street is one flop line that ends the flop without ending the hand, and one card.
- **In what order.** By how often the solve plays the flop line that leads to the street, most played first, and a line's cards in the deck's order (`plo_spots.turn_streets`). A line's share is the product of its actions' shares, each read at the decision it was taken at, off the flop documents the worker has just read: a Pot-Limit Omaha decision's top-hands document states it (`overall_frequency`), a hold'em decision's whole range is added up by weight. So when a budget runs out, the turns left on demand are the ones behind the lines the solve seldom takes.
- **How many there are**, counted on real solves of the pages' default trees (the plan's "about 200" was an estimate):

  | Default flop | Flop lines that deal a turn | Turn streets |
  |---|---|---|
  | Heads-up PLO (`solver-plo-flop-upload.json`) | 9 | **441** |
  | Three-way hold'em (`solver-multiway-upload.json`) | 31 | **1,519** |
  | Three-way PLO (`solver-plo-multiway-upload.json`) | 31 | **1,519** |

- **Within two budgets, both worker settings.** `HT_TURN_PREPUBLISH_STREETS` (600) and `HT_TURN_PREPUBLISH_SECONDS` (600); whichever is spent first ends the run, and either at 0 publishes no turn, which is exactly what `main` published before this, byte for byte. Six hundred streets is every turn of the default heads-up PLO flop and, of a three-way flop, the turns behind its twelve most played lines - 95% to 97% of the times a turn is reached, on the short solves they were counted on. The seconds are a ceiling on how long the slot is held, not the cost. **How many turns a flop may publish is the owner's call** (it trades minutes of worker time and megabytes of storage for the wait); these are defaults, not a decision.
- **When: after Done, in the job's slot.** The flop, the artifact and `solve.json` go up and the job is reported Done exactly as before. Then, before the slot claims another job, its turns are published. Three reasons: the owner opens the flop the moment it is solved; the solve time the API measures and prints (`SolveJobTimings`, claim to Done) does not grow; and the readers get cores no solve is using, the job's own slot's. They are pinned to them (`HT_SLOT_AFFINITY`) - the engine processes, and the worker's own threads that read and gzip what those write (`engine_proc.pin_current_thread`) - and they leave a fifth of them free: four readers on four threads each on a slot of twenty (`Settings.turn_reader_threads_for_slot`). The spare, not the pinning, is what keeps a solve in the other slot from paying for them ("A solve in the other slot" below). Nothing in the run can fail the job - it is Done already.
- **Requests never wait behind it.** They are served on their own threads meanwhile. A street is published under its own lock, taken by a request and by the run alike: one asked for while it is being published ahead waits for that one street and finds it up, and one asked for first is skipped when the run reaches it. Either way the street is uploaded once, the same bytes, and nothing is answered as an error - the run never writes a street's refusal, only a request does. Under that lock a solve's artifact lock is held only to find or fetch the file, so two streets of one solve are read side by side.
- **Only in layout 2.** A worker writing the older per-decision layout (an API that has not said `spotLayouts` 2, or `Solve:Spots:StreetFiles` off) publishes no turn ahead.
- **Whole ranges on a turn published ahead: a setting, on by default.** `HT_TURN_PREPUBLISH_RANGES`. On, such a Pot-Limit Omaha turn has the whole ranges a requested one has, so the typed search and the column sort on `/solutions/plo` work on it. Off, it opens at once but answers a search with `range_unpublished`, and nothing publishes its ranges later. **Whether to pay for them is the owner's call too**, and the two sides are measured below. A hold'em turn's ranges are its strategy and are always in its file.
- **What stops a run**: its streets all up, a budget, a drain (at the next street; the rest stay on demand), an upload that fails, three streets in a row the engine cannot read, or an artifact that is not held. A street the engine cannot read is skipped, never refused.
- **The page learns it from the running system.** The worker's report carries `pipeline.solve.turns_at_solve = {max_streets, max_seconds, whole_ranges}` (additive, schema still 1); the capabilities response passes it on as `solve.turnsAtSolve` while the API tells workers to write street files, and leaves the key out otherwise. `/solver` and the recorder's PLO modal print it (`flopStreetsText` in `lib/solver/capabilities.ts`): "The flop is ready when the solve is. Its turns are worked out next, the ones behind the most played flop lines first: up to 600 of them, for at most 10 min. Any other turn, and every river, is worked out the first time you deal its card." Without the key - an older worker or API, or a worker set to none - the sentence is the one that is true of any worker.

**Measured** (2026-12-26, through the worker's own code - `Worker.process_job`, then the run in the slot - with the in-memory store its tests use and the default settings: four readers on four threads each, pinned to one socket as the live worker's slot is; the solve replaced by a copy of a real artifact; nothing else running on the machine, the live worker idle and watched, so that a run stops itself the moment it claims a job). The artifacts are short real solves of the three default uploads, 60, 60 and 40 million deals: which streets a tree has, and how big they are, do not depend on how long it was solved.

| Default flop | Turns published | Time after Done | Blobs | Bytes |
|---|---|---|---|---|
| Heads-up PLO, whole ranges on (the default) | 441 of 441 | 274 s (277 s with a solve in the other slot) | 3,675 (441 street files, 3,234 whole ranges) | 1,611 MB (102 MB of street files, 1,509 MB of ranges) |
| Heads-up PLO, whole ranges off | 441 of 441 | 148 s | 441 | 102 MB |
| Three-way hold'em | 600 of 1,519 | 97 s | 600 | 41.6 MB |
| Three-way hold'em, every turn | 1,519 of 1,519 | 210 to 215 s (eight threads a reader, below) | 1,519 | 65.1 MB |
| Three-way PLO, whole ranges on | 600 of 1,519 | 177 s | 4,027 (600 street files, 3,427 whole ranges) | 705 MB (95 MB and 610 MB) |
| Three-way PLO, whole ranges off | 600 of 1,519 | 130 s | 600 | 95.2 MB |

These are the second set of figures. The first was taken with eight threads a reader, as the readers were first built, which fills the slot ("A solve in the other slot" below), and most of it beside a real job on the live worker ("What was running beside the first runs" below): 232 s for the first row on a quiet machine and 241 s beside that job, then 135, 101, 161 and 125 s. Every row but "every turn" was taken again as it is built now, and that is what the table holds.

- **What the job becomes.** Done is where it was: 23.5 minutes for the default heads-up PLO flop, 47 for a three-way hold'em one (the measurements of 2026-12-07 and 2026-12-10). The slot is then held about four and a half minutes more for the first and a little over a minute and a half for the second, with no upload in those figures.
- **What whole ranges cost a heads-up PLO flop**: 3,234 more blobs, 1.5 GB more storage a solve and 126 s. That is the figure to weigh against a typed search that works on a turn the moment it opens.
- **Readers.** One to every five threads of the slot (`HT_TURN_PREPUBLISH_READERS` to set it). With eight threads each, as first built, all 441 PLO turns with their ranges took 232 s with four readers and 212 s with six on a quiet slot of twenty threads, and 354 s with two beside the live job below, which is where more than four stopped paying. Each reader now works on a share of the slot that leaves a fifth of it free - four threads - and that is the table's 274 s: forty seconds more, for the reason under "A solve in the other slot".
- **A street's gzip is done side by side.** On the one-process path the worker gzipped a street's decisions one after another: 1.2 to 1.4 s for a full-range PLO street of ten, more than half of what the engine took to read it. `plo_spots.walk_street` now does a decision a thread, the same bytes, which is also a second off every such street read on request.
- **What was running beside the first runs, and what that cost.** The first runs (the reader counts, every hold'em turn) had the machine to themselves. Then, from 15:05 to 15:31, the live worker solved a real job - a heads-up PLO flop, 611 million deals - in its second slot, **the very twenty cores these readers were pinned to**, and a batch of runs was taken beside it; this change's own test suites also ran on ten cores of the other socket for part of that time. The readers barely noticed. **The solve did**: it ran at 0.40 million deals a second where the same tree ran at 1.07 million on 2026-12-09, and took 1,525 s instead of 573 s. It was not cut short (it ran all its deals inside its time budget, so what it published is the solve it would have published), but it was Done about sixteen minutes late, and its 26 minutes is now one of the samples `SolveJobTimings` takes its median over. That was a mistake in the measuring - the machine was checked for a live solve before the first batch and not before the second - and it is not a case the worker creates: its readers run in the slot of the job that has just finished, so a solve can only be in the OTHER slot. Every run since has been watched: it stops itself the moment the live worker's log shows a claim.
- **A solve in the other slot: the case the worker does create.** Measured afterwards on the otherwise idle machine. A real twenty-thread solve of the default heads-up PLO flop is pinned to cpus 0-19; beside it a flop job goes through the worker's own code in the other slot (cpus 20-39) and publishes its 441 turns, whole ranges on unless said. The solve's deal rate, off its own checkpoints, in thousands of deals a second:

  | The readers (each an engine process and the gzip of what it wrote) | Before | While the turns went up | After | The turns took |
  |---|---|---|---|---|
  | Four on eight threads each, as first built: 32 threads on the slot's 20 CPUs. The worker's own threads not pinned | 672 | **497** (26% under) | 654 | 234 s |
  | The same, the worker's own threads pinned to the slot | 663 | **543** (18%) | 648 | 245 s |
  | The same, whole ranges off | 671 | **525** (22%) | 653 | 133 s |
  | Four on four threads each, 16 on the 20, by `HT_SPOT_WORKERS=4` before it was built in | 655 | **639** (2%) | 636 | 277 s |
  | **Four on four threads each: the default now** | 670 | **637** (5%) | 649 | 277 s |
  | For scale, a second twenty-thread SOLVE in the other slot instead of the turns | 674 | **645** (4%) | 658 | |

  With every CPU of the publishing slot taken, the solve beside it lost a fifth of its rate for as long as the turns went up, whatever the ranges setting and whether or not the worker's own threads were pinned (three runs, which do not separate those). With a fifth of the slot left free it loses what any neighbour costs it: a few percent, part of which is its own rate falling as it goes, as it does with nothing beside it.
  The reader processes were where they were meant to be throughout: every one sampled carried the mask of cpus 20-39. What was not is the work the machine does on their behalf, pinned to nothing. With only the turns running, cpus 20-39 were 19.8 of 20 busy and 1.1 CPUs' worth of work sat on cpus 0-19, most of it the virus scanner (Defender's real-time scan: 0.8 to 1.9 cores while turns go up, since every street is a new process and tens of megabytes of files written and deleted). With the slot full, that work has nowhere to run but the other socket, and a solver with a thread to every CPU there loses far more than the CPU it gives up (one sample: 14.9 cores of CPU time, where the same solve used 17.4 alone and 17.4 beside readers that left room).
  So a reader is given four threads where it had eight (`HT_SPOT_WORKERS`, which a street read on request still gets), and the turns take about a sixth longer: 274 to 277 s against 232 to 245 s. Not looked into: why the solver loses so much to so little, and whether keeping the scanner off the worker's scratch folder would do as well - that is a change to the machine's protection and its owner's call, and nothing here makes it. The flop's own read at Done and a street read on request are pinned to nothing, as they were before this step; each is a second or two.
- **The first real upload figures**, from that job on the live worker (the code as deployed that afternoon: a street in one process and as one file, none of this step). Its flop's eleven decisions were read in 1.2 s and its twelve blobs - a street file and eleven whole ranges - uploaded in about 1.5 s; the 0.39 GB artifact in 9.9 s. One turn was then dealt: nine decisions, ten blobs, and from the message being received to the street being up **3.1 s** - 0.6 s of checks (three round trips), 1.0 s of read, 1.5 s of upload. Read off the log's timestamps, on a machine that was busy with the runs above; a second turn of that solve, dealt at 16:15 with nothing of this step's running, took the same 3.1 s (0.6, 1.0 and 1.5 s). So a round trip to storage is about 0.2 s from this box and an upload about 0.5 s whatever its size, and a street's ranges went up eight at a time: eight, the rest, then the file, three waits.
- **A street's ranges go up together** now (`Worker._street_uploads`: as many uploads at once as the street has decisions, up to 32), which makes it two waits. Not measured.

**A street that is still read on request** is every river and any turn past the budget. Between the API queuing it and the page drawing it there are six waits, and this step shortened each of them (the read and the upload for Pot-Limit Omaha only; a hold'em street's were already half a second and one blob):

| | Before | Now |
|---|---|---|
| The message sits on the queue until the worker asks (a Storage Queue has no long poll; the request thread sleeps when it is empty) | a fixed 1 s sleep: 0.5 s on average, 1 s at worst | `HT_NODEREQ_POLL_SECS`, 0.25: 0.13 s on average |
| It waits behind whatever is being served | one thread, one request at a time | a pool of `HT_NODEREQ_WORKERS` (4); a message is received only when a server is free; two requests for one heads-up hold'em board still take turns |
| The worker checks the street is not up | three round trips to storage (its marker, `solve.json`, its file): 0.6 s on the live worker | two after a solve's first street (`solve.json` is remembered), none for a street this worker put up itself |
| It reads the street and gzips it | 0.5 s for a three-way hold'em street; 2.5 to 3.6 s for a full-range PLO street of ten (1.4 to 2.2 s of engine, then 1.2 to 1.4 s of gzip) | 0.5 s; 1.8 to 2.1 s (the gzip beside the read), 1.2 to 1.5 s for a three-way PLO street of twelve |
| The upload | a PLO street's whole ranges eight at a time and then its file: three waits for nine decisions or more, 1.5 s for ten blobs on the live worker; one wait for a hold'em street | the ranges together and then the file: two waits (not measured) |
| The page's next ask | `retry_after_ms` 2000: 1 s on average | 500 for the first four seconds a street has been asked for, 1000 until fifteen, then 2000 (`PloStreetRequests.RetrySchedule`): 0.25 s on average while a street is quick |

The page follows the value each 202 names (`useSpotWalk.ts`, `useSpotPending`), still never asks while the tab is hidden and still stops after three minutes.
**Expected for a river on request, as arithmetic from those parts and not measured end to end**: about 1.8 s for a three-way hold'em river (0.13 s of queue, two round trips of checks at 0.2 s, 0.5 s of read, one upload at 0.5 s, 0.25 s of the page's wait) where the same sum was about 3.1 s (0.5, three round trips, 0.5, 0.5 and 1 s); about 3.6 s for a full-range PLO river of ten decisions (the same queue, checks and wait around 1.8 s of read and two waits of uploads) where it was about 6.3 s (2.7 s of read and gzip, three waits). The street the live worker really published - nine decisions on narrower ranges - was 3.1 s on the worker and comes to about 4.6 s with the old queue and page waits added, which nobody timed; the same street should now be about three. The API's own part - it looks for the street, checks the line and sends the message - is in none of these.

**What the pages say.** The 202's sentence and the forms' notes used to promise "about ten seconds". The 202 now says "The solver is working out the turn after this card. It does that the first time a card is dealt; after that the street is there at once." and the forms' notes are `flopStreetsText` above: no page names a wait for a street worked out on request, because none has been measured on the real queue.

**To go live** it is the two deploys in either order: the API (the retry schedule, the 202's wording, `solve.turnsAtSolve`) and the worker by `watcher/deploy/update.ps1` (the turns, the pool, the poll). No engine rebuild: the engine is unchanged. A new worker beside the API as it is today publishes its turns, and a street that is still asked for is asked about every two seconds as before; a new API beside the worker as it is today schedules the asks sooner and has no turn published ahead.
**To go back**: `HT_TURN_PREPUBLISH_STREETS=0` in the worker's `.env` and a restart publishes no turn ahead, and `HT_NODEREQ_WORKERS=1` with `HT_NODEREQ_POLL_SECS=1` is the request thread as it was. Turns already published are ordinary street files and stay; nothing reads them differently. Turning `Solve:Spots:StreetFiles` off stops them too, since no turn is published ahead in the older layout.

Pinned by `watcher/tests/test_turn_prepublish.py` (the order, both budgets, a budget of nothing, the older layout, the street lock under a request, the readers' cores and their share of the slot, the pool; and with `HT_ENGINE_EXE` a small real flop of each kind, whose turns published ahead are byte for byte the turns a request reads) and by `backend/Tests/PloFlopSolveTests.cs` (a turn that is up is served on the first ask with nothing queued, one that is not is still a 202 and one message, the schedule).
The three flop fixtures hold the same documents as before: in the street-file layout their turn is now put up by the prepublisher (`watcher/tests/published.py`, `publish_ahead`) and in `layout1/` by a request, and `test_street_files.py` holds the two fixtures of each solve to each other.
The frontend fixtures the backend writes changed in their 202 body alone (`plo-flop-spots.json`, `multiway-spots.json`, `plo-multiway-spots.json`: the sentence, and `retry_after_ms` 500), and `solver-capabilities.json` gained `solve.turnsAtSolve`.

Not done, and not verified: **any upload of this step's own** (nothing here reaches storage: at the half second an upload took on the live worker that afternoon, a PLO street is two waits and a hold'em street one, so the default PLO flop's 441 turns on four readers should add about two minutes to their four and a half and a three-way hold'em flop's 600 a little over one to its one and a half, which is why the seconds budget is ten minutes and not five; the first flop published this way prints the real figure in its `[turns]` line); a street on request end to end, from the page's click to its drawing; the API's own time before it queues a request; the pool, the shorter poll and the ranges going up together on the live worker; anything signed in with a real account.
A Pot-Limit Omaha street's whole ranges as ONE second file is a named follow-up and was not built, since it changes the layout the API reads: the default flop's turns would be 882 uploads where they are 3,675 for the same bytes, and a street on request 2 where it is 9 to 13.
Nor: rivers published ahead (there are 48 for each turn line of each turn), a turn published ahead after its solve's own run has ended (a worker that restarts mid-run leaves the rest on demand), whole ranges only for the most played lines or published the first time a turn is opened (the plan's other two choices; the setting is all or none), the lines' shares from a full solve (the short solves' are only what put them in order here, and a full solve's would differ), and a budget chosen per game.

#### A recorded hand is solved in its own game

`/hand-history/create` offers a solve after a hand that was heads-up to the flop, and the offer follows the hand's game (`handSolveGame` in `pages/handhistory/create/solveBridge.ts`, 2026-12-09).
A hold'em hand gets the tree panel it always did; a Pot-Limit Omaha hand gets the `/solver` PLO flop form in a drawer (`PloSolveModal.tsx` around `PloTreeForm`, the flop locked to the hand's); five-card Omaha and "Other" are offered nothing, because nothing solves them yet.
It used to offer the hold'em panel whatever was dealt.

- **Whether a PLO hand can be solved is the running system's answer.** The capabilities response carries `handHistory.games[]`, each game with a verdict per seat count at the flop (`SolverCapabilities.BuildHandHistory`: the game's verdict, its flop's and the seat count's, folded together, with the API's own refusal for a recorded hand). The recorder asks once a PLO hand has started and offers only on an enabled option (`handSolveOffer` in `lib/solver/capabilities.ts`); an API from before the key, a worker that is down, a 404 or an answer that arrives after the hand was saved all mean no offer, and the hand saves as it always did. Hold'em asks nothing: its offer predates capabilities and goes to whichever solver the switch names.
- **The draft is the `/solver` flop tree with the hand's numbers in it** (`lib/solver/ploHandSolve.ts`): the pot at the flop and the SHORTER of the two stacks behind, in big blinds at `chip_scale: 100` (every PLO solve is in bb; `/solutions/plo` prints nothing else), and the form's default sizes with each size the hand actually used REPLACING the nearest default, so a recorded hand is never a bigger tree than the one the solve time was measured on.
- **The ranges are presets where the catalogue has one, stand-ins where it does not** ("Range presets" below). Each seat starts on the preset that fits how its player entered the pot (`pickPreset`), and the modal names the ones it picked. A seat nothing fits keeps the stand-in it always had: about 46% of hands for the seat that raised, 42% for the one that called, every hand in a limped pot (`ploProxyRange`, the ranges of `engine/configs/plo_flop_srp.json`), and the modal says that one is rough. Either way both seats are editable.
- **The upload is kind `handHistory` with `engineTree.game: "plo"`** and, as for a standalone PLO tree, no Pio text. A PLO tree must state one of the two kinds: an upload that states none would be inferred as `sim`, the one kind that is shared, so it is refused by name. For a PLO hand the API takes the folder, line, seats and board from the validated tree exactly as it does for a standalone one (`StandaloneUpload.TryDescribe`), and from the body only `bigBlind` and `handHistoryId`, which is linked only if the hand is the caller's. **No names and no hole cards reach solver storage**: the seats in the gametree blob are the two positions, and the job's label is `"{IP} vs {OOP}"`.
- **One long-solve budget.** `StandaloneLimits` counts a recorded hand's PLO job with the standalone ones (one open, ten in 24 hours, admins unlimited): it is the same 45-minute solve on the same worker. A recorded hold'em hand is not counted, as it never was.
- **The switches.** `PloSolves.Refusal(config, isAdmin, kind)` answers the upload and the capabilities block alike: `Solve:Solver:Standalone = pio` closes it (`plo_solver`), `Solve:Plo:HandHistory = false` closes recorded hands for everyone, admins included, while `/solver` stays open (`plo_hands_off`; the key defaults to on), and otherwise it is `Solve:Plo:Enabled` or an admin, as on `/solver`.
- **A PLO job never goes to PioSOLVER**: `POST /api/solvejobs/reroute` to `pio` moves hold'em jobs only.
- **Solve times pool across kinds for PLO**: a hand's flop and a typed-in flop are the same solve, so `SolveJobTimings` measures a PLO job with every PLO job of the same board length, whatever its kind. Hold'em stays per kind.
- **The way back to the hand.** `GET api/solvejobs/hands` lists the caller's hands that have a PLO solve (`{handHistoryId, jobId, game, status}`, one row a hand, a finished one preferred); `useHandSolutions` merges it with the library index, so "View solution" on a hand opens `/solutions/plo?solve=<jobId>` once the job is Done. The list row on `api/plo/solves` carries `source: "handHistory"` and `hand_history_id`, and the solve box shows "From a hand" with a link to the replay.
- **Where it is followed while it runs** (2026-12-10). A hand's documents job (this one, and the three-player ones of both games below) is listed on `/solver` under "Your solves", beside the trees built there: `GET api/solvejobs/standalone` returns the caller's standalone jobs AND their recorded hands' documents jobs, each row saying which with `kind` and a hand's carrying `handHistoryId`. It is the same long solve, counted against the same limits, so the list that says "one open" now shows the one. The row has the stage, the elapsed time and a "From a hand" link to the replay; there is still no running accuracy, because a sampled flop measures none. A hand whose solve is queued or running wears an hourglass in the hand list and "Being solved" on its replay, both linking to `/solver` (`handSolvesInFlight` in `lib/solver/handSolves.ts`, `useHandSolves`), and `api/solvejobs/hands` is asked again every 30 seconds while one is open and the tab is visible, so the sign becomes "View solution" without a reload. A heads-up hold'em hand's solve is not in that list: it is a library board with its own pending card on `/solutions`.
- Nothing in the worker or the engine knows a job came from a hand.

`frontend/e2e/fixtures/handhistory-plo-upload.json` is the upload the recorder emits for the hand `e2e/hand-history-plo-solve.spec.ts` plays (written with `WRITE_SOLVER_FIXTURE=1` on that spec): the backend suite posts it (`PloHandSolveTests`), and the worker's suite composes the sampled solve from its tree and runs the real engine's `dry-run` over it (`test_plo_flop.py`).

Not done: a hand's solve followed anywhere but `/solver` (a non-Pro account that queued one sees the upsell there, and the hand's own sign says only that it is being solved), a turn or river solve from a hand, and five-card Omaha. Three players at a PLO flop are "A multiway Pot-Limit Omaha flop" below.

#### Range presets: a preflop solver's PLO ranges, named by id

A Pot-Limit Omaha range out of a preflop solver is tens of thousands of weighted hands, about a megabyte of text; a typed range is capped at 16 KB.
So a whole range is stored once, and a tree names it (2026-12-09).

- **Storage** is three kinds of blob under `rangepresets/plo/` in the solver's storage account (`backend/Services/RangePresets.cs`). `index.json` is the catalogue, written with an ETag-conditional upsert as `enginesolutions-index.json` is. `ranges/{sha256}.txt.gz` is a range in the engine's own explicit-hand grammar, named by the SHA-256 of its text and never rewritten. `source/{sha256}.txt.gz` is the paste as it was pasted, so a converter fix can be run again.
- **One canonical text** (`PloRangeText` in `backend/Services/RangeText.cs`): each hand's four cards highest first, hands in descending order, comma-joined, `:weight` to four decimals only under 1, a hand at zero left out. Two pastes of one range are therefore one blob.
- **Three layouts are read**, each an `IRangeTextFormat` (a fourth is one more class and a sample): MonkerSolver's CSV, a hand a line as `hand,weight[,EV]`; one line of `AhAs3s2s@100` (percent) separated by commas; and the stored form. A paste is refused with the line and the reason: a card that is not one, a card twice in a hand, a hand twice, a weight outside its range.
- **The API** (`RangePresetsController`): `GET api/ranges/presets?game=plo` answers any signed-in account with `{game, canEdit, roles, positions, presets}`; `POST` (admin; `?dryRun=true` reads the paste and stores nothing), `PUT {id}` (tags only: a range's hands never change under an id) and `DELETE {id}` (the catalogue entry; the blob stays, so a queued or solved job is untouched). A preset is a `name`, a `role` (`open`, `flatCall`, `threeBet`, `threeBetCall`, `bbDefend`, `limp`: the recorder's `PreflopRole`) and optionally `position`, `vsPosition`, `tableSize` and `stackBb`.
- **The upload**: a PLO player is `{seat, stack, range}` or `{seat, stack, preset: "<id>"}`, never both (`EngineTreeValidator`). `GameTreesController` resolves the id at upload and writes `{id, sha256, name, hands, combos}` into the gametree blob, so retagging or deleting a preset never changes a job that was queued. An id that is gone is a 400 (`preset_unknown`), a catalogue that cannot be read a 503 (`preset_unavailable`).
- **Only when every live worker resolves presets.** A worker from before them would take the job and fail it on a tree with no range in it, so the upload is a 409 (`preset_worker`) unless every worker with a fresh report says `pipeline.range_presets.games` holds the game. The capabilities response says the same thing as `rangePresets.games[]` (`SolverCapabilities.BuildRangePresets`), which is the only thing the pages read: no option, or one that is off, and every range is typed.
- **The worker** (`watcher/range_presets.py`) fetches the range by its hash, checks the hash and the alphabet, keeps it under `{work_dir}/range-presets/`, writes `ranges/{sha256}.txt` into the job's run directory and gives the engine `"range": "@file:ranges/{sha256}.txt"`. A preset that cannot be fetched fails the job before anything is solved. The engine is unchanged: it has always read `@file:` ranges, relative to the config.
- **An artifact stands alone.** Only `engine solve` and `dry-run` read a range's text; `engine spot` never does. So a flop's later streets, read off the queue days later from an artifact fetched back from storage, need no range file.
- **What was used is on the solve**: `solve.json` carries `presets: [{seat, id, sha256, name}]`, and the list row on `api/plo/solves` gives a player `preset: {id, name}` in place of an `@file:` path (`PloSolveLibrary.NamePresets`); the solve box prints "Preset: <name>".
- **`/solver`** draws Typed | Preset per seat when presets are offered and the catalogue has any (`PloTreeForm`, `PloDraft.oopPreset` / `ipPreset`). The typed text is kept under a preset, and a draft whose preset is not there to send (deleted, or presets off) is read as typed without the id being forgotten (`withKnownPresets`).
- **Which preset a seat gets** (`pickPreset` in `frontend/src/lib/solver/rangePresets.ts`, used by the recorder's modal): the role first, with a stand-in where the catalogue has none (a 3-bettor the tightest raise, a 3-bet caller their own open, a flat call and a big-blind defend each other; never a raise for a limp). Then the tags: a tag that matches counts for the range and one that contradicts counts against it, seat above opponent above table size above depth, and an untagged range is neutral. Then the width: the widest raise for the cutoff, button and small blind, the widest call for the big blind, the tightest otherwise. So four ranges tagged with nothing but a role already sort themselves by seat.
- **`/admin/plo-ranges`** (`frontend/src/pages/admin/PloRangePresets.tsx`, URL-only) is where ranges go in: a file or a paste, read by the API at once (the page parses nothing), a name and a role guessed from the file's name, the tags, Save; and the list, with Edit and Delete. Every control is drawn from `canEdit`. A text over 20,000 characters is held in memory and shown by its size, never put in a textarea.
- **The live catalogue holds four ranges** (2026-12-10; it was empty until then, which is why no form offered a preset): "Raise 23%" and "Raise 14%" (role `open`), "Call RFI" and "Loose call RFI" (role `flatCall`), tagged with nothing else, so `pickPreset` sorts them by seat as described above. They were stored through the API's own `PloRangeText.Parse` and `RangePresets.AddAsync` from the server, not through the admin page; retag or delete them on `/admin/plo-ranges`.
- **Measured** (2026-12-09): the first four ranges, MonkerSolver exports of 47,814 to 91,442 hands (13.8% to 33.2% of all hands), convert in 113 to 164 ms each to 0.5 to 1.0 MB of text, and each re-parses to the same hash. A flop `dry-run` with two megabyte ranges took 34.6 s against 41 s for the default flop: reading a preset costs nothing that shows.

Three files pin it. `frontend/e2e/fixtures/range-presets.json` is the list response for four sample presets (`backend/Tests/RangePresetTests.cs` writes it; the frontend specs are driven by it). `watcher/tests/fixtures/plo_preset_job.json` is the gametree blob the API stores for the page's default river with a preset for each seat, plus the two range blobs (`backend/Tests/PloPresetSolveTests.cs` writes it; `watcher/tests/test_range_presets.py` runs it through the worker and, with `HT_ENGINE_EXE`, the real engine, where the hands listed at the root are the preset's). And there is deliberately no upload fixture: `e2e/solver-plo-presets.spec.ts` holds the page to "the default river upload (`solver-plo-upload.json`) with each `range` replaced by a `preset` id", which is exactly what the backend test posts. Regenerate the first two with `UPDATE_FIXTURES=1 dotnet test backend/HoldemToolsAPI.sln`.

Not done: presets for hold'em (its ranges fit in an upload) and for a third seat, a range's hands shown on the admin page or anywhere else (the page shows counts), replacing a preset's hands under its id (add a new one and delete the old), cleaning up range blobs no catalogue entry names, and a pick that knows more than the role, seat, opponent, table and depth (a straddle, an ante, a squeeze).

#### A multiway hold'em flop: three or more players, from a recorded hand

A hold'em hand that reached the flop with three or more players is offered a solve too (2026-12-10).
It is not the heads-up solve with a seat added: PioSOLVER builds heads-up trees only and the Solution Library's street bundles are keyed OOP / IP, so a tree of three seats has no Pio text and no library board.
It is a **documents job**, as a Pot-Limit Omaha flop is (`SolveJobGame.IsDocuments`: the game is PLO, or the tree has more than two seats): always htsolver, solved on the sampled core, published under `plosolutions/{job_id}/` and read a decision at a time on `/solutions/multiway`.
Two seats are untouched by all of it, in every layer.

- **The seat count is on the row.** `SolveJob.Seats` (the column's default is 2, so every row from before it is heads-up; migration `AddSolveJobSeats`) is read from the validated tree, never from the request. `GET api/solvejobs/{id}` and `api/solvejobs/hands` return it, and the frontend sends a finished job of more than two seats to `/solutions/multiway?solve=<jobId>` (`jobSolutionUrl`), which is how a hand's "View solution" finds it.
- **Whether a hand is offered one is the running system's answer.** The capabilities response's `handHistory.games[]` has a hold'em entry with a verdict per seat count from three to nine, folded from three layers: the engine's (the sampled core's seats and `spot.seats`, what `engine spot` reads - an engine from before the key reads two), the worker's (`pipeline.per_game.nlhe.players`, up to `HT_NLHE_MAX_SEATS`: **3 by default; four were measured on 2026-12-25, "Four players" below, and raising it on the live worker is its owner's call**) and the API's own refusal (below). The recorder asks only once a hold'em hand has three or more players at the flop (`flopPlayerCount`), so a heads-up hand makes no request and keeps the tree panel it always had; no answer, a stale one or a 404 all mean no offer and the hand saves as before.
- **The form is the shared tree panel with a seat per player** (`MultiwaySolveModal.tsx` around `TreeBuilding`, which takes `seatLabels`, `sizingLabels` and `hideStacks` for it; the draft and the upload are `lib/solver/multiwayHandSolve.ts`, the reading of the hand `extractMultiwayHandSolve` in `solveBridge.ts`). The seats are the hand's positions in the order they act after the flop, each with its OWN stack behind in big blinds - three-handed, the two deeper stacks can still play for a side pot once the short one is in, and the engine builds it - and with the chart range for how its player entered the pot. **Bet sizes are for two groups, not per seat**: the seat that acts first, and everybody else. That is how the engine reads a tree (seat 0 reads `oop`, every other seat `ip`), and the modal says so in those words.
- **The tree starts small**, because seats multiply a tree: one bet size a street (half the pot on the flop, two thirds on the turn and the river), one raise size, one raise after a bet, and the first seat's lead on the turn and the river at its bet size. A size the hand actually used REPLACES the default. "Raises after a bet" is sent plus one (`multiwayEngineMaxRaises`), for the reason PLO's is.
- **The upload** is `kind: "handHistory"` with `engineTree.game: "nlhe"`, three to nine players and no Pio text, in big blinds at `chip_scale: 100`. `EngineTreeValidator` holds the seats to different positions in ascending order of `GameTreeCoordinates.MultiwayOrder` (`SB, BB, UTG, UTG1, UTG2, MP, LJ, HJ, CO, BTN`: the recorder's own labels, walked from the left of the button, already are), each with its own stack, and wants a sizing block with `oop` and `ip` for all three streets. A tree of three states one of two kinds, `handHistory` or `standalone` (from `/solver`, below); a sim line's, or none, is refused by name. The folder, the seats and the label come from the tree (`20BB_25CO_30BTN`, "BTN vs CO vs BB"), and from the body only `bigBlind` and an ownership-checked `handHistoryId`. **No names and no hole cards reach solver storage.**
- **The switch.** `MultiwaySolves.Refusal` answers the upload (a 403 with `multiway_off` or `multiway_solver`) and the capabilities block alike. `Solve:Multiway:Enabled` (default off) opens it to every account; admins are always let in, which is how it is tried on the deployed site first; `Solve:Solver:Standalone = pio` closes it as it closes PLO. `Solve:Solver:HandHistory` is not read: it chooses between two solvers for a heads-up hand, and here there is one.
- **The same long-solve budget** (`StandaloneLimits`: one open, ten in 24 hours, admins unlimited), never rerouted to PioSOLVER, and its solve time is measured over hold'em jobs of as many seats.
- **Solved to a number of deals, not to an accuracy**, as a PLO flop is (`NLHE_MULTIWAY_SAMPLED` in `watcher/ht_solve_watcher.py`: the pinned hero, external sampling, a row a hand on the flop and the `monker` buckets on the turn and the river, with runouts shared across suit relabelings, row EVs and the bucketed export). The deals are `HT_MULTIWAY_DEALS_PER_CELL` (10) for each storage cell the dry run reports, never fewer than 20 million and never more than `HT_MULTIWAY_DEALS` (1.5 billion), or `HT_MULTIWAY_MAX_SECONDS` (2,700), whichever comes first. There is no accuracy target and no running accuracy: the capabilities response gives `solve.perGame.nlhe.multiway = {minSeats, deals, maxSeconds, core, abstraction}`, and the offer and the modal print that. A tree of more than `MAX_MULTIWAY_DECISIONS` (4 million) decisions, or with a street too long to read at once, is refused before it is solved.
- **Published like a PLO flop**: the flop's decisions and the artifact at Done, its most played turns right after (600 of the default tree's 1,519 turn streets by default, about 100 s and 42 MB; "A flop's turns are published when it is solved" above), each other street the first time its card is dealt (`{kind: "spots", job_id, flop_actions, turn_card, turn_actions, river_card}` on `noderequests-htsolver`, `block.json` last; "A Pot-Limit Omaha flop" above has the mechanics, and the keys are the same). What differs is what a decision IS: **three documents, `next-actions`, `players` and `range`**. A hold'em range is 1,326 hands at most, so the acting seat's whole range is published for every decision and is the strategy document; there is no top-hands document, and `POST api/spots/solutions` on a hold'em solve is a 400 that says so. As street files ("A street is one file in storage" above) a hold'em street is one file with nothing beside it, since its ranges are members: a street of 33 decisions is one upload where it was a hundred.
- **EVs are the seat to act's.** On a bucketed solve past two seats `engine spot` states the acting seat's EV and `null` for the others (a row EV exists where the row's own seat decides), so the page shows a dash for them and never sums seats to the pot.
- **`api/spots/*` is `api/plo/*` for any documents job** (`SpotDocumentsController`; one store, one set of checks): `GET api/spots/solves?game=nlhe`, `next-actions`, `solutions/players`, `solutions/range`. `api/plo/*` stays Pot-Limit Omaha's alone, so the PLO page never lists a hold'em solve. A list row carries `game`, a player per seat and the same `sampled` object.
- **Measured on the server** (2026-12-10, twenty threads on one socket, through the worker's own code with an in-memory store): the recorder's default tree for a three-way single-raised pot (SB / BB / BTN with the chart ranges on `Ks 7d 2c`, pot 9bb, 97 / 77 / 97bb behind) is 2,119,381 decisions and 142.8 million cells, so it asks for 1.43 billion deals and ran 1.39 billion of them in its 2,700 s (519k deals a second; the engine before the fix below ran all of them in 2,668 s), 47.4 minutes for the whole job, 3.39 GB at the peak against an estimate of 3.38 GB, a 1.56 GB artifact, 13.8 s to read the flop's 33 decisions and 13.4 to 13.9 s for each street read on request, which is why the page's wait for a street promises no time. The flop and four streets are 485 documents and 0.67 MB gzipped. **Its accuracy is rated offline, on a tree of the same shape** (BB / CO / BTN, 137.3M cells): 4.3% of the pot exploitable at 1.34 billion deals by the exact three-seat best response, 8.5% at 150 million and 5.4% at 445 million; the same spot with no raise after a bet is 3.1% at 6.4 deals a cell (`engine/docs/roadmap.md`, M8g). **The seat's EV is the solve's running value, not the finished strategy's**: on that job it reads 3.43bb at the root where a sampled EV pass over the published strategy gives 3.18bb, a gap of about half the solve's exploitability on every tree it was measured on. The first run of the job had it at 5.89bb, which was a float saturation in the solver's most visited rows; `engine/CLAUDE.md` (the pinned hero's invariants) has the finding and the fix, which also changed the bits of every sampled PLO flop.
- **A row a hand on the flop, and what the machine's memory buys** (2026-12-10). The job above peaked at 3.4 GB of the server's 256, so four bucket layouts were rated at equal deals on a three-way tree with no raise after a bet (BB / CO / BTN, 751,280 decisions, the exact three-seat best response): the 30 / 30 / 30 buckets the worker used, a row a hand on the flop with the same turn and river, that with 60 turn and 100 river buckets, and a row a hand on the flop and the turn with 400 river buckets. At 1.4 billion deals they rate 2.32%, 1.74%, 1.62% and 1.59% of the pot, for 1.13, 1.14, 2.72 and 9.49 GB. So a row a hand on the flop is most of what a finer layout buys, and it is nearly free: a hold'em range is at most 1,326 hands and the flop a few dozen decisions, 0.02% more cells and the same artifact. **The worker solves with it now** (`"flop": 0` in `NLHE_MULTIWAY_SAMPLED`). On the recorder's default tree (one raise after a bet, 137.3M cells) it rates 3.34% at 893 million deals and 2.99% at 1.34 billion, where the earlier layout rated 4.34% to 4.55% at 1.34 billion. It deals 17% slower (413k a second against 495k to 501k), so the 2,700 s carry about 1.1 billion of that tree's 1.37 billion deals and such a job is published with the deals it ran: about 3.2% in the time that used to buy 4.3%. Finer turn and river buckets were left alone: a tenth of a point at 1.4 billion deals for 2.4 to 8 times the memory, and behind at 350 million. The job measured above ran on the earlier layout; its sizes hold, its deal rate is the earlier one. `engine/docs/roadmap.md` (M8g) has the tables.

Four more files pin it. `watcher/tests/fixtures/mw_flop_published.json` is a small real three-way flop through the worker's code with one turn and one river published off the queue (regenerate with `HT_ENGINE_EXE=<engine.exe> UPDATE_FIXTURES=1 python -m pytest tests/test_multiway.py` in `watcher/`). `frontend/e2e/fixtures/multiway-spots.json` is what `api/spots` serves from it plus the 202 body (`backend/Tests/MultiwaySolveTests.cs` writes it with `UPDATE_FIXTURES=1`; it needs no engine, so CI holds it), and `e2e/multiway-page.spec.ts` is driven by it. `frontend/e2e/fixtures/handhistory-multiway-upload.json` is the upload the recorder emits for the hand `e2e/hand-history-multiway-solve.spec.ts` plays (written with `WRITE_SOLVER_FIXTURE=1` on that spec): the backend suite posts it, and the worker's suite composes the sampled solve from its tree and runs the real engine's `dry-run` over it. And the capabilities chain's three files carry `spot.seats`, the worker's `per_game.nlhe` and the hold'em `handHistory` entry.

Not done: four players offered on the site (every layer but the worker's ceiling carries them and a four-way flop has been measured, "Four players" below; `HT_NLHE_MAX_SEATS` is still 3), five and more (never solved), range presets for hold'em seats, a way to `/solutions/multiway` from `/solutions` itself (today it is the hand's "View solution" and the page's own picker), a turn or river start, and an accuracy on each solve (the exact three-seat best response is minutes on these trees, so it is measured offline).

#### A multiway Pot-Limit Omaha flop: three players, from a recorded hand

A Pot-Limit Omaha hand that reached the flop with three players is offered a solve too (2026-12-10).
Where hold'em's third seat needed a new kind of job and a second viewer, Omaha's needed neither: a PLO flop was already a documents job on the sampled core, read on `/solutions/plo`, and what counted to two on that path was the engine's game and each layer's limit.
Two seats are untouched by all of it, in every layer.

- **The engine deals a PLO flop to two to six seats** (`PloPostflopGame`, `kMaxPloSeats`), on the sampled core with the pinned hero and nowhere else: every seat is dealt from its own range and the whole deal thrown back when two seats share a card, and the showdown pays side pots, so past two seats each has its own stack. A turn or a river stays heads-up. `engine capabilities` says so as `games.plo.cores.sampled.seats`; `engine/CLAUDE.md` has the invariants ("A Pot-Limit Omaha flop takes two to six seats").
- **Whether a hand is offered one is the running system's answer, a seat count at a time.** The `plo` entry of `handHistory.games[]` has a verdict for two to six players, folded from the engine's (the sampled core's seats and `spot.seats`), the worker's (`pipeline.per_game.plo.players`, up to `HT_PLO_MAX_SEATS`: **3 by default; four were measured on 2026-12-25, "Four players" below, and raising it on the live worker is its owner's call**) and the API's two refusals (below). The recorder asks about the hand's own seat count (`flopPlayerCount`), so against a worker that carries Omaha heads-up only, a three-way hand is offered nothing while a heads-up hand keeps its offer.
- **From a recorded hand, or from `/solver`** with three players picked ("Three players on `/solver`" below). It was a recorded hand only at first.
- **The form is the PLO form with a seat per player** (`PloSolveModal` around `PloTreeForm`; `PloDraft.mid` and `.stacks`, `extractPloMultiway` in `solveBridge.ts`, `ploMultiwayDraftFromHand` in `lib/solver/ploHandSolve.ts`). The seats are the hand's positions in the order they act after the flop, each with its own stack behind in big blinds and its own range: the preset that fits how its player entered the pot where the catalogue has one (`pickPreset`, against the last preflop raiser's seat), the stand-in where it has not. Bet sizes are for two groups, the seat that acts first and everybody else, as in hold'em's multiway form and for the same reason. **Every seat needs chips behind**: a hand with a player all-in before the flop is offered nothing.
- **The tree starts smaller than hold'em's**, because a four-card range makes every decision wider: half the pot on the flop and two thirds on the turn and the river, the first seat's lead at its bet size, a pot raise, and one raise after a bet on the flop only (`ploMultiwayFlopSizes`). On a three-way single-raised pot at 100bb, a raise on every street is 3.29 million decisions and 213 million cells and a raise on the flop and the turn 2.40 million and 145 million; a raise on the flop only is 1.22 million and 74 million, which ten deals a cell reaches in about half the time budget. A size the hand actually used replaces the default.
- **The upload** is `kind: "handHistory"` with `engineTree.game: "plo"`, three to six players with a stack each, three board cards and a sizing block for all three streets, in big blinds at `chip_scale: 100`, no Pio text. `EngineTreeValidator` holds the seats to different positions in ascending `GameTreeCoordinates.MultiwayOrder`, as hold'em's, and refuses a third seat on a turn or a river and from a tree that is neither a recorded hand's nor `/solver`'s; a heads-up PLO tree still wants equal stacks. Folder, seats and label come from the tree (`97SB_77BB_97BTN`, "BTN vs BB vs SB"), and from the body only `bigBlind` and an ownership-checked `handHistoryId`. **No names and no hole cards reach solver storage.** A seat may name a range preset, as any PLO seat may.
- **Two switches, and both have to be open.** `PloSolves.Refusal` (the game: `Solve:Plo:Enabled` or an admin, and `Solve:Plo:HandHistory`) and `MultiwaySolves.Refusal` (the third seat: `Solve:Multiway:Enabled` or an admin) each answer the upload and the capabilities block, each with its own code. `Solve:Solver:Standalone = pio` closes both.
- **The same long-solve budget** (`StandaloneLimits`), never rerouted to PioSOLVER, and its solve time is measured over PLO flops of as many seats.
- **Solved as a PLO flop is, to the multiway figures** (`_compose_plo_flop_config`): `PLO_FLOP_SAMPLED` - the `monker_plo` buckets, row EVs, the bucketed export - for `HT_MULTIWAY_DEALS_PER_CELL` (10) deals a storage cell, never fewer than 20 million and never more than `HT_MULTIWAY_DEALS` (1.5 billion), or `HT_MULTIWAY_MAX_SECONDS` (2,700), whichever comes first. A heads-up flop's forty deals a cell would be three billion on this tree. The capabilities response gives `solve.perGame.plo.multiway = {minSeats, deals, maxSeconds, core, abstraction}`, and the offer and the modal print that. Refused before anything is solved: a seat count over `HT_PLO_MAX_SEATS`, an engine whose `spot.seats` does not hold it, a tree of more than `MAX_MULTIWAY_DECISIONS` (4 million) decisions, and three or more seats on a turn or a river.
- **Published exactly as a PLO flop is**: the same keys, the same documents a decision (`next-actions`, `solutions-200`, `solutions-1000`, `players`, and `range` for the decisions nearest the root), its most played turns right after Done (600 of the default tree's 1,519 by default: 177 s, 4,027 blobs and 705 MB with their whole ranges, 130 s and 95 MB without), `"kind": "plo"` on the queue for any other street, `api/plo/*` to read it. `SolveJob.Seats` is 3, and a PLO job opens on `/solutions/plo` whatever its seat count (`jobSolutionUrl` reads the game first).
- **`/solutions/plo` needed one sentence.** Past two seats `engine spot` states an EV for the seat to act and `null` for the others, so their rows show a dash and the page says why under the seats' table. A street ends when the last seat has acted, which is the documents' own `next_street`; nothing in the page counts seats.
- **Its accuracy is not rated, and cannot be yet.** Hold'em's three-way flops are rated offline by an exact three-seat best response; Omaha has none (the vectorized contract is absent past two seats), and enumerating one is out of reach at these range sizes. What is held instead is the engine's own test of a three-seat PLO flop small enough to enumerate every deal of (`engine/tests/test_plo_multiway.cpp`). The page says "sampled" and prints no accuracy, as for any PLO flop.
- **Measured on the server** (2026-12-10, twenty threads on one socket with a hold'em solve on the other, through the worker's own code with an in-memory store): the recorder's default tree for a three-way single-raised pot (SB / BB / BTN with the stand-in ranges on `Kh 9h 4c`, pot 9bb, 97 / 77 / 97bb behind) is 1,237,185 decisions and 74.6 million cells, so it asks for 746 million deals and ran them in 1,347 s (554k deals a second), 24.5 minutes for the whole job, 2.42 GB at the peak against an estimate of 2.42 GB, a 1.07 GB artifact, 16.3 s to read the flop's 33 decisions and 8.0 to 9.7 s for each street read on request. The flop and four streets are 410 documents and 15.9 MB gzipped (the whole ranges are most of it). The seats' EVs sum to the pot (2.77 + 2.95 + 3.28bb by the sampled EV pass), and the first seat's EV on the page reads 2.76bb at the root. **The time budget would carry about twice those deals** (1.45 billion, nineteen a cell); the deals a cell are hold'em's figure, shared, and were left there until something can say what the second half buys.

Four more files pin it. `watcher/tests/fixtures/plo_mw_flop_published.json` is a small real three-way PLO flop through the worker's code with one turn and one river published off the queue (regenerate with `HT_ENGINE_EXE=<engine.exe> UPDATE_FIXTURES=1 python -m pytest tests/test_plo_multiway.py` in `watcher/`). `frontend/e2e/fixtures/plo-multiway-spots.json` is what `api/plo` serves from it plus the 202 body (`backend/Tests/PloMultiwaySolveTests.cs` writes it with `UPDATE_FIXTURES=1`; it needs no engine, so CI holds it), and `e2e/plo-multiway-page.spec.ts` is driven by it. `frontend/e2e/fixtures/handhistory-plo-multiway-upload.json` is the upload the recorder emits for the hand `e2e/hand-history-plo-multiway-solve.spec.ts` plays (written with `WRITE_SOLVER_FIXTURE=1` on that spec): the backend suite posts it, and the worker's suite composes the sampled solve from its tree and runs the real engine's `dry-run` over it. And the capabilities chain's three files carry the sampled core's seats for `plo`, the worker's `per_game.plo.players` and the `plo` `handHistory` entry's seat counts.

Not done: four players offered on the site (the engine deals six, the API takes six and a four-way flop has been measured, "Four players" below; `HT_PLO_MAX_SEATS` is still 3), five and six (never solved), a hand with a player all-in before the flop, a turn or river start, and an accuracy for any of it.

#### Three players on `/solver`

A flop of three players can be built by hand on `/solver` in both games (2026-12-10), and nothing below the API changed for it: nothing in the worker or the engine knows where a tree was built, and the worker already carried three seats for a recorded hand.
What changed is who may send one and what the page can draw.

- **The API takes the tree from either page.** A hold'em or PLO tree of three or more seats is accepted as `kind: "standalone"` as well as `handHistory` (`GameTreesController`), behind the same switch (`MultiwaySolves.Refusal`: `Solve:Multiway:Enabled` or an admin, and for PLO the game's own). `EngineTreeValidator.Limits` no longer has a separate count for a recorded hand: a game takes its `Players` up to `MaxPlayers` (9 for hold'em, 6 for PLO), and three or more only on a flop. Everything a standalone solve is still holds: owner-only, never shared, the name its author typed, `StandaloneLimits`, a `_sa=` token in the blob's name. There is no `handHistoryId`.
- **The capabilities response enables the count on `/solver`'s block, and says where such a tree starts.** `games[].players[]` now reads the same layers a recorded hand's verdict does, so three is on for both games and four names the worker alone. Each seat option carries `startsOn` (additive, omitted when null): the streets a tree of that many players may start on where that is not every street the game lists - `["flop"]` from three seats up. The page has no street control, and since 2026-12-25 its board has five slots whatever the count, so this decides one thing: `forSeatCount` folds the reason into the street's option, and a board of four or five cards with three players picked is blocked at the Solve button with it ("A tree of 3 players starts on the flop."; for hold'em the layers' own reason comes first, since they start no hold'em tree after the flop at any count).
- **Four and more are not offered, and need no page change when they are.** The page's player names, drafts and forms take whatever count the response enables (`PAGE_BUILDS` lists nine and six); the ceiling is the worker's (`HT_NLHE_MAX_SEATS`, `HT_PLO_MAX_SEATS`, both 3). Four-way trees of the three-way defaults' shape are over `MAX_MULTIWAY_DECISIONS` and the time budget, so from four players the page opens on a smaller tree, and that one has been solved on the server ("Four players" below).
- **Each game keeps a second draft** (`lib/solver/multiwayStandalone.ts`, pure; `localStorage` keys `ht.solver.multiway.draft.v1` and `ht.solver.plo.multiway.draft.v1`, the count under `ht.solver.players.v1`), so two players and three never overwrite each other. They are the drafts a recorded hand's offer edits - hold'em's `MultiwayDraft`, PLO's `PloDraft` with `mid` seats - drawn by the same forms (`TreeBuilding` with `seatLabels` and `components/MultiwaySeatFields.tsx`, shared with the recorder's modal; `PloTreeForm`), checked by the same blockers and turned into the same engine tree. A PLO seat may name a range preset.
- **The seats are a count, not a pick** (2026-12-24; until then each seat had a position select). The form calls them Player 1, Player 2, Player 0 in acting order (`playerNames`), and the upload labels them `solverPositions(count)` - `seatsForCount` over the solver's own positions (`POSTFLOP_ORDER`, the API's `MultiwayOrder` without the recorder's two extra names): `SB, BB, BTN` for three, the cutoff added for four. The recorder's forms keep the hand's real positions.
- **Each seat starts on a range for how it got there** (`multiwaySeatRole`): the first seat in after the blinds opened, the big blind defended, everybody else called. Hold'em takes the chart for that seat and role; when the count changes, a seat whose role changes takes its new chart only while nobody has edited its range. PLO takes the stand-in ranges a recorded hand does (`ploProxyRange`), which are rough and say so.
- **The default is the spot the solve was measured on**: SB, BB and BTN, a 9bb pot and 97bb behind each, the small trees of the two sections above. By the real engine's dry-run through the worker's composer (2026-12-10) the hold'em default is 2,505,354 decisions and 167.1 million cells, so it asks for the 1.5 billion cap and at the measured deal rate runs about 1.1 billion of them in its 2,700 s; the PLO default is 1,319,505 decisions and 79.8 million cells, 798 million deals. A 7.5bb pot with 97.5bb behind was tried first and is the same sizes at 3.6 million decisions and 237 million cells, which is why it is not the default. Neither default has been solved end to end from the page.
- **What the page says about the solve** is the worker's own figure for a tree of that many seats (`multiwaySettingsText`: deals, the time budget, "accuracy is not measured on each solve"), never the heads-up target. A queued job's row carries "3 players", promises no time until solves of that seat count have been measured (`gameSolveTimeHint` takes the seats), and opens on `/solutions/multiway` or `/solutions/plo`.

`frontend/e2e/fixtures/solver-multiway-upload.json` and `solver-plo-multiway-upload.json` are the uploads the page emits for the two defaults (`WRITE_SOLVER_FIXTURE=1` on `e2e/solver-multiway.spec.ts`, which also holds the page itself to those bytes): the backend suite posts them (`MultiwaySolveTests`, `PloMultiwaySolveTests`), and the worker's suite composes the sampled solve from each tree and runs the real engine's `dry-run` over it (`test_multiway.py`, `test_plo_multiway.py`).

Not done: four players offered (the worker's ceilings, above), five and more, a job of three queued for real from the deployed page, a per-street raise count for hold'em's form (PLO's has one, which is why its default tree is the smaller), and range presets for hold'em seats.

#### Four players: what a flop costs, and the tree the pages open on

A flop of four players was measured on the server on 2026-12-25, in both games, so that the worker's seat ceilings can be raised on numbers.
**Nothing is offered yet**: `HT_NLHE_MAX_SEATS` and `HT_PLO_MAX_SEATS` are still 3 by default, and raising them on the live worker is its owner's call (an environment value and a restart; `watcher/deploy/README.md`).
What changed is what the pages do when the answer becomes four.

- **A fourth seat does not fit the three-way trees.** On a single-raised pot four ways (SB / BB / CO / BTN, pot 12bb, 97bb behind) the three-way default is 14.2 million decisions for hold'em and 7.9 million for PLO, where the worker takes 4 million (`MAX_MULTIWAY_DECISIONS`). The only tree that bets all three streets and is under that has one size a street, no raise and no leads, and it is 205 million storage cells: ten deals a cell would be 2.05 billion, the cap is 1.5 billion, and the 2,700 s carry about 0.8 billion.
- **A stack does not help until it is short.** 47bb behind builds the tree 97bb does; at 30bb and under the turn bet is all-in and a three-street tree with no raise is 1.4 million decisions and 84 million cells.
- **The river is the lever.** A street with no bet size is a street of checks, and leaving the river unbet divides a tree's cells by five to six.
- **So from four players the pages open on a smaller tree** (`MULTIWAY_SMALL_TREE_SEATS` in `frontend/src/lib/solver/multiwaySeats.ts`; `defaultMultiwaySizes(seats)`, `multiwayDefaultRaisesAfterBet(seats)`, `ploMultiwayFlopSizes(seats)`): half the pot on the flop, two thirds on the turn with the first seat's lead, **no raise after a bet, and the river's boxes empty, so it is checked down**. It is one shape for both games. The raise goes because of what it costs in deals, which the cells do not show: external sampling walks every action of the seat being trained, and a flop raise takes hold'em from about 440k deals a second to about 200k. Three players are the trees they were, byte for byte in the fixtures.
- **Nothing is taken away.** The river's boxes and the raise count are on the form; filling one in puts it back, for a tree that runs to the time budget and is published with the deals it ran. Both forms say so: one sentence behind the note's "i" on `/solver`, one in the recorder's modal.
- **An untouched tree follows the Players control.** On `/solver` the sizes, the raise count, the pot (three big blinds a seat: 9, 12, 15) and, for PLO, a seat's stand-in range change with the count while they are still the default; anything edited stays (`withMultiwaySeatCount`, `withPloMultiwaySeatCount`).
- **A recorded hand's sizes replace defaults and never add a street**: with four players at the flop a river bet the hand made is left out, so a hand is never a bigger tree than the one that was measured.
- **Measured, hold'em** (twenty threads on one socket, through the worker's own code with an in-memory store; `frontend/e2e/fixtures/solver-multiway4-upload.json`, the chart ranges on `Ks 7d 2c`): 1,555,782 decisions and 49.8 million cells, so it asks for 498 million deals and ran all of them in 1,320 s - 377k deals a second over the run, 439k once another session's solve had left the socket - 23.7 minutes for the whole job, 1.34 GB at the peak against an estimate of 1.34 GB, a 0.75 GB artifact, 7.6 s to read the flop's 32 decisions, 7.7 to 8.8 s for a turn and 3.4 to 3.8 s for a river read on request. The flop and four streets are 317 documents and 0.48 MB gzipped. The sampled EV pass's four values sum to the pot (2.92 + 2.30 + 3.31 + 3.47bb), and the first seat's EV on the page reads 2.92bb. The budget would carry about 1.17 billion deals on this tree, 23 a cell.
- **Measured, Pot-Limit Omaha** (the same way; `solver-plo-multiway4-upload.json`, the stand-in ranges on `Kh 9h 4c`): 1,555,782 decisions and 49.8 million cells, 498 million deals, all of them run in 1,540 s (323k deals a second over the run, about 400k while the socket was quiet), 28.2 minutes for the whole job, 1.90 GB at the peak against an estimate of 1.96 GB, a 0.99 GB artifact, 18.6 s to read the flop's 32 decisions, about 17 s for a turn and 6 s for a river. The flop and four streets are 525 documents and 18.5 MB gzipped, the four EVs sum to the pot (3.02 + 2.91 + 2.79 + 3.28bb), and the first seat's EV on the page reads 3.05bb. **PLO's first four-player default kept its flop raise** (2.36 million decisions, 84.8 million cells, 848 million deals): its full run dealt 293k a second, which is about 790 million in the budget, so it was stopped and the raise taken out. That tree is what a user gets by turning the flop's raise back on.
- **Both solves shared the machine** with other sessions' work on the other socket and, for stretches, on their own, so the times are what a busy worker does; alone each solve is about twenty minutes.
- **What the numbers support is a ceiling of 4 for both games, and no more.** Five players get the same shape from the pages, and by `dry-run` it is 7.4 million decisions and 235 million cells in either game: the worker would refuse it, so a ceiling of 5 needs a smaller default first (a flop only, or a short stack) and its own measurement.
- **Its accuracy is not measured, at four seats in either game.** The exact best response is three seats', so nothing rates these solves; "ten deals a cell" is the three-way figure carried over. Nor was it measured what a tree with no river betting costs the flop's answer against a rougher tree with one. `engine/docs/roadmap.md` (M8g, "Four-way flops") and `engine/docs/plo-plan.md` ("A flop of four players") have the sweep tables, the rate probes and the rest of what was not done.

`frontend/e2e/fixtures/solver-multiway4-upload.json` and `solver-plo-multiway4-upload.json` are the uploads `/solver` emits for the two four-player defaults (`WRITE_SOLVER_FIXTURE=1` on `e2e/solver-multiway.spec.ts`, which holds the page to those bytes with the capabilities fixture's four switched on): the backend suite posts them (`MultiwaySolveTests`, `PloMultiwaySolveTests`), and the worker's suite holds each to the seat ceiling alone - refused at 3, composed at 4 - and with an engine dry-runs it under every ceiling, its deals following its size rather than stopping at the cap (`test_multiway.py`, `test_plo_multiway.py`).

#### A hold'em turn or river: a library board whose root is a later street

A heads-up No-Limit Hold'em tree may start on the turn (four board cards) or the river (five), from `/solver` (2026-12-25).
The design question was what such a solve IS once it is published, and it was settled before anything was built:

**It is a Solution Library board like any other**, read on `/solutions/nlh`: a schema-4 manifest and street bundles under `piosolutions/{stacks}/{node}/{board}/`, an entry in `enginesolutions-index.json`, owner-only through its `SolveJobs` row.
Only two things differ from a flop board, and neither is a new key: `manifest.board` (and the index entry's, and the job row's) is four or five cards, and the root bundle `r.0` says `street: "turn"` or `"river"`.
The reasons:

- **Schema 4 never said "flop".** A bundle carries its own `street` and `board`, a manifest's `streets` map is keyed by node id, and `pot_chips`, `effective_stack_chips` and a seat's `stack_chips` are read by the viewer as the pot and the stacks at the tree's ROOT. For every board until now the root was the flop, which is the only reason the comments say "at the flop". So `extraction.py` builds a turn- or river-rooted board unchanged, the schema stays 4, and there is still one definition of it.
- **The engine already writes it.** It has started hold'em trees on any street all along (`/compare` draws them from its own payload), and `engine dump-streets` names each street from the node, not from a count of deals: a turn-rooted artifact's `r:0` is a turn street, a river-rooted one's a river. No engine change, so no new engine build and no republish of any existing board.
- **The other form was the wrong one.** A documents job (the PLO and multiway path, `/solutions/multiway`) exists because those solves have no library form: no 13x13 grid for four cards, no OOP / IP bundle for three seats. A heads-up hold'em turn has both, with exact per-hand EVs and equities, and the library already gives it the owner-only listing, hiding, the name its author typed, and a link that opens it (`?open=`). A second published form for the same game would be a second viewer of it.

**What is published when is the flop's rule, read one street later: the root street and the street after it at solve time, anything deeper on demand.**

- **A river** is one bundle, `r.0`. Nothing can be dealt, so nothing is ever requested of it.
- **A turn** is its turn street and then every river, all at solve time. The count is a flop's turns over again (the lines that reach a deal, times the cards left: 144 streets for the page's default tree where its flop publishes about two hundred turns), and it is cheap: `engine dump-streets` wrote those 144 rivers, with equities, in 0.3 s. A board published this way is complete at Done: the viewer finds every river in the manifest and asks the worker for nothing. `dump-streets` has no "through the river", so the worker names the seeds itself: each chance node of the turn street that has decisions under it, times each card not on the board (`ht_bundles.deal_seeds`), in batches of 48 seeds (`DEAL_SEED_BATCH`) so a command line cannot overflow.
- **A turn too big to publish whole keeps its rivers on demand**, exactly as a flop's are (`POST /api/noderequests`, the kept artifact, the pinned re-solve). A turn tree may have as many decisions as a flop tree, and publishing every river of one that size would be gigabytes; refusing it would refuse a tree smaller than flops this queue already carries. The line is a count of decisions (`NLHE_WHOLE_TREE_MAX_DECISIONS` in `watcher/ht_solve_watcher.py`, 20,000; `HT_NLHE_WHOLE_TREE_MAX_DECISIONS`), read from the solved artifact's own metadata (`decision_node_count`); an artifact that does not say is kept on demand. The manifest says which it was, per river, in the field it always had (`streets[...].extracted`), so the viewer needs no flag. A board published whole keeps no artifact (there is nothing left to serve from it), and one kept on demand keeps it under the worker's disk budget, as a flop's is.

**It is solved further than a flop, per street**, because it can be: on the page's default tree (the default ranges, `Ks 7d 2c 5h` and `Ks 7d 2c 5h 9s`, pot 5.5bb, 97.5bb behind) a river reaches hold'em's 0.2% of the pot in 0.08 s and a turn in 2.3 s.
So a river is solved to 0.02% of the pot and a turn to 0.05% (`HT_NLHE_RIVER_ACCURACY_POT_PCT`, `HT_NLHE_TURN_ACCURACY_POT_PCT`), with an iteration cap of their own (`HT_NLHE_STREET_MAX_ITERATIONS`, 6000: the flop's 2000 was chosen for iterations of about a second each, and would stop a turn a few seconds short of its target).
The time budget is the flop's (`HT_SOLVE_TIMEOUT_SECS`): a turn tree as large as the memory limit allows runs into it and is published "Stopped early" with the accuracy it reached, as a flop is.
The measurements are under "Measured" below.

**Who may queue one, and which solver runs it:**

- **`/solver` only.** A hold'em tree that starts after the flop must be `kind: "standalone"`. A sim line's and a recorded hand's are refused by name: both kinds can be routed to PioSOLVER, whose watcher publishes a flop with its turns, and a sim's job is shared between accounts.
- **Always htsolver.** While `Solve:Solver:Standalone` is `pio`, or for an admin whose override names it, the upload is refused rather than queued for a watcher that cannot publish it, the capabilities response gives that as the API layer's reason, and `POST /api/solvejobs/reroute` to `pio` leaves such a job where it is.
- **Heads-up only.** Three or more players start on the flop in both games; that rule is older than this one and unchanged.

Each layer states it where it states everything else: `EngineTreeValidator.Limits.Nlhe.Starts` lists a street with its board size as `Limits.Plo` does and wants a sizing block for exactly the streets the tree bets on; the worker's `PIPELINE_LIMITS` lists the three streets for hold'em at its top level, which is what an API from before this reads for the game (and that API's own limit still says flop, so the pairing is safe in either order); and the solve targets travel as `solve.perGame.nlhe.perStreet`, which the page prints.
Solve times are measured per board length for hold'em as they are for PLO, so a river's second never becomes a flop's estimate.
A hold'em row with no board (one from before the column was filled) counts as a flop.

**The upload** is the standalone upload with a four- or five-card board in both descriptions of the spot: `engineTree.board` and the Pio text's `#Board#` line, which must agree (`GameTreesController.ParseBoard` reads three to five cards), and `bet_sizing` for the streets the tree bets on and no others (`turn` and `river`, or `river` alone).
The refusals have codes: `street_kind` (400, a kind other than `standalone`) and `street_solver` (403, routed to PioSOLVER), both from `LaterStreetSolves`, which also answers the capabilities block and the reroute.
The job row's `Board` is every card the tree started with (`Ks7d2c5h`), which is what the owner-only overlay, the library entry and the job's "Open" link (`?open=stacks|node|board`) all key on.

**The viewer counts streets from the board the tree started on** (`cardsOutAt` and `streetDealtAt` in `frontend/src/lib/solver/postflopNode.ts`).
It used to count from three: on a turn board the first deal would have read "Pick the turn card".
The line strip's first card names the root street and shows every card that was out (`PostflopLine`'s `rootLabel` / `rootCards`, which `/compare` already passed), a turn board's one deal is the river, a river board never deals, and a line that ends with five cards out and no fold reads "Hand ends here - showdown." (it read "all-in and call" for every non-fold ending, a flop board's river check-down included).
On `/solver` the job's row says what the worker is preparing for its street: turns, rivers, or the river.

**Measured** (2026-12-25, the page's default tree, twenty threads, through the worker's own code with an in-memory store; two other sessions' solves were running on the box, so every time is an upper bound):

| | River `Ks 7d 2c 5h 9s` | Turn `Ks 7d 2c 5h` | A heavier turn |
|---|---|---|---|
| Decisions (nodes) | 10 (27) | 1,350 (3,711) | 17,224 (49,509) |
| Estimated memory | 1.1 MB | 219 MB | 1.0 GB |
| Target, reached at | 0.02%: 1,375 iterations, 0.38 s, 0.0198% | 0.05%: 1,550 iterations, 5.6 s, 0.0492% | 0.05%: 1,600 iterations, 86 s, 0.0496% |
| Published | 1 bundle, 0.13 MB | 1 turn + 144 rivers, 18.1 MB (largest 163 KB) | 1 turn + 1,008 rivers, 113 MB (largest 538 KB) |
| Publishing the rivers | - | 19.9 s (0.5 s of it `dump-streets`, in four calls) | 251 s |
| Whole job | 0.7 s | 25.8 s | 339 s |
| Artifact | 0.2 MB | 28 MB | 173 MB |

Sizes are gzipped. The heavier turn is three bet sizes (33, 75 and 150% of the pot), leads and two raise sizes on the same board, with the line raised so that it was published whole.
For scale, the same default tree on its flop (`Ks 7d 2c`) is 240,989 decisions and an estimated 9.25 GB.
What the numbers decided:

- **The targets stand.** Hold'em's 0.2% is reached in 0.08 s on the river and 2.3 s on the turn, and the tighter targets cost 0.4 and 5.6 s. Both are reached well inside the 6,000-iteration cap (1,375 to 1,750 iterations on every tree tried); the flop's cap of 2,000 would have been close enough to stop a slower tree short.
- **The time budget stays the flop's.** No turn or river measured comes near it; a turn as large as the memory limit allows is the case it exists for, and that one is published "Stopped early".
- **The line at 20,000 decisions stands.** 17,224 decisions are 113 MB and four minutes of publishing, about what a flop's publication costs, and a turn under the line is complete the moment it is Done. Publishing is the larger part of a turn's job: 20 of the default turn's 26 seconds.

**Held with the real engine** (`watcher/tests/test_later_streets.py`, with `HT_ENGINE_EXE`): the page's two uploads through `dry-run` (1,350 and 10 decisions), a turn through `Worker.process_job` with all 144 rivers, a river to its target, and a turn kept on demand whose rivers - one read from the kept artifact, one after the artifact was deleted and the board solved again from `solve.json` - are the rivers a whole publication holds, number for number (`global_freq` aside, which a street served by itself has never carried).
The same file writes the two boards the viewer's specs are driven by, `frontend/e2e/fixtures/postflop-turn-root.json` and `postflop-river-root.json`: a small real turn (its manifest lists all 144 rivers, the fixture carries two) and a small real river, as the worker published them (regenerate with `HT_ENGINE_EXE=<engine.exe> UPDATE_FIXTURES=1 python -m pytest tests/test_later_streets.py` in `watcher/`). `e2e/later-street-boards.spec.ts` opens both at desktop and phone widths, and holds the viewer's half of a turn kept on demand: the river that is dealt is asked for once, by the four cards the board is published under, and played when the manifest lists it. `e2e/solver-page.spec.ts` queues a turn and a river and follows the job's "Open" into the viewer.

**To go live** nothing but the two deploys is needed, in this order: the API (which takes the upload and enables the streets once a worker lists them), then the worker by `watcher/deploy/update.ps1`. No engine rebuild is part of it: the engine is unchanged. Until the worker is updated the page draws the turn and the river off and names the worker; a worker updated before the API changes nothing, since that API still refuses the upload.

Not done, and not verified: a turn or river queued for real (no API was deployed and the live worker was not touched, so storage, the queue and a real account are untried), the viewer on anything but the mocked lane, PioSOLVER on any of it (such a tree never reaches it), a turn or river from a recorded hand or a sim line (refused by name), and three or more players off the flop.
Two things seen in the viewer and left as they were, since neither is this change's: on a phone the line strip does not scroll to its end, so a line's closing notice ("Hand ends here...") can sit off-screen to the right until the strip is swiped, on a flop board as on these; and the solution box goes on naming the selected sim while a board from `/solver` is open.

The engine builds PioViewer's tree for the same panel settings through three opt-in tree options (`add_allin` per seat, `add_allin_max_pot_ratio`, `merge_similar_pct`), pinned line for line against PioViewer's own scripts in `watcher/fixtures/pio_trees/` (`engine/tests/test_pio_parity.cpp`).
Known differences: one-chip rounding on exact half-chip ties (Pio rounds the total half-to-even, the engine rounds the increment half away from zero), and `merge_similar_pct`, whose rule no PioViewer output on disk exercises yet.

Putting the worker on a server (install, the bench to run first, the Scheduled Task, updates) is `watcher/deploy/README.md`.
Still to do after the switch is trusted: delete the C# `EngineSolutionExporter`, `POST /api/engine/import` and the API's `publish-artifact` conversion, and route `/compare` publish mode through `ht_bundles`.

### `/solutions/plo`: a solved PLO spot, one decision at a time

`/solutions/plo` (`frontend/src/pages/plo/PloSolutions.tsx`) walks a solved Pot-Limit Omaha river, turn or flop: who is to act, each action's frequency and its top hands (by EV, or where a flop solve has none, by how often they take it), and a range report per seat.
It is the PLO half of Solutions and its own page: there is no 13x13 grid for four-card hands, and a full-range node is 178,365 hands a seat, so the selecting and aggregating happen where the artifact is and the browser is sent three small documents per decision.
What it lists is the signed-in user's own PLO solves, from `/solver` and from recorded hands, newest first, and its empty state points at `/solver`.
Its first address was `/plo`, which still redirects with its query, since a spot is a link (`PloRedirect` in `App.tsx`); the navbar lights Solutions on it.
The two halves of Solutions are joined by one switch, Hold'em | PLO (`pages/solver/GameSwitch.tsx`): always in the PLO page's solve box, and in `/solutions`' sim panel **only for an account that has a solved PLO spot** (`lib/plo/useHasPloSolves.ts`, one request to `api/plo/solves`, a yes remembered in `localStorage`).
PLO is not open to every account, and for one with nothing solved the PLO page is empty and points at a solver that refuses the game, so the switch is drawn when there is something on the other side; a solved job's "Open" on `/solver` is the other way in.
**The switch never takes the box or the line off the screen** (2026-12-25).
The PLO page used to draw a bare spinner until `api/plo/solves` had answered, so going Hold'em to PLO blanked the strip and drew it again a moment later.
It now opens as the page it is about to be (`DashboardFrame` / `StackedFrame` in `PloSolutions.tsx`, `data-testid="plo-opening"`): the box in its frame with the switch already on PLO (`SolutionBoxOpening`), the strip with its first card on the way (`PloLineOpening`), and every panel as its own skeleton.
The list is also kept for the page session, per account (`spotApi`'s `knownSolves`, which `useSpotWalk` opens on while it asks again behind it), and the switch warms it with the page's chunk on hover or focus (`warm` in `GameSwitch.tsx`), so after the first visit the real box is drawn in the first frame, for the solve about to open.
The strip is in the same place on both halves to the pixel, phone and desktop; `e2e/solutions-game-switch.spec.ts` holds the list back, samples every frame from the click on and compares the box's rectangle.
A new state of either page that has no solution to show yet draws the frame, never a spinner in its place.
The switch is in the solution box, which both halves share (`pages/solver/SolutionBox.tsx`, "The solution box" below): beside the name on the panel, and at the head of the drawer on a phone.

**It is a dashboard, laid out the way players already read a PLO solution** (2026-12-08): from 1024px wide the page is exactly the window under the navbar and never scrolls.
The top row is the solve box (`PloSolveBox.tsx`, in the frame `/solutions`' sim sits in: name, street, pot and stack, accuracy or "sampled" badge, the picker, the ranges behind its "i") and the line strip (`PloLine.tsx`, on `/solutions`' own card geometry, `pages/solver/lineCard.ts`): a card per decision listing what the seat could do with what it did picked out, a card per dealt card, and the seat to act last.
A card goes back to the choice it records; an option on it takes that action instead.
There is no Back button: the cards are the way back, as they are on `/solutions`.
Under it, a column per action (`PloStrategy.tsx`): the header is the action, its frequency and combos and is the button that plays it, and the column is its hands - four suit-coloured tiles, Freq, EV, EV diff and Weight - scrolling inside the column, which is the only thing that scrolls.
On the right (`PloSidebar.tsx`), one panel with the table (both seats, the bets, the pot and the board) and under the felt the seats' EVs and combos as a small table, the seat to act marked; then the range report as tabs: Categories, Draws (flop and turn), Cards and EV, each breakdown the same table - the whole range's bar, then a row per group with its weight and a strategy bar as long as its share.
The proportions are GTO Wizard's, measured off their page (2026-12-08): the sidebar a little under a quarter of the window, hand rows of 26 to 27px, sentence-case headings with their units (`Freq %`, `EV bb`, `EV Diff bb`).
The layout is CSS (the page is `position: fixed` under the navbar, with `min-h-0` columns), not measured pixel budgets, so it cannot go stale the way `/solutions` did, and being out of flow it cannot give the document a scrollbar whatever a panel does.
`/solutions` itself still measures: `useTopOffset` and `useWindowDimensions` now observe sizes (a `ResizeObserver` on the view's ancestors and on the root element) as well as listening for `resize`, because chrome that grows above the matrix, or a scrollbar that takes its 15px, changes the room without any event; `useWindowDimensions` ignores small height changes only on touch devices, where the URL bar causes them.

**Hand types** (2026-12-08).
The Categories and Draws tabs are the report's `hand_categories` and `draw_categories`: the acting seat's range grouped by what each hand IS on the board (a set, top pair, a wrap), computed by `engine spot` over every hand of the range (`engine/src/eval/plo_categories.hpp`; `engine/README.md` says what is theirs and what is ours).
A row opens on its "+" to the kinds under it, and its Filter button writes the row's `filter_syntax` into the search box over the strategy.

**The typed search** (2026-12-09) is GTO Wizard's "Search" above its hands, in its own language (`docs/reference/gtowizard-api/search.md` has their requests, answers, error and the counts the grammar was read from).
`AKT` is a hand with an ace, a king and a ten, `AA:$ds` double-suited aces, `>SET` a set or better, `SETT!FD` top set with no flush draw: ranks, suits, the letters that stand for either (`RROO`, `xxyy`), `[K,Q]` choices, `,` `:` `!` `( )`, the `$` shapes of the four cards, and their postflop words with `>` `<` `=`.
The search is the strategy's subject: each column shows its own frequency, combos and hands, and the readout beside the box its share (`Combos: 1.1% (2.8K / 178.4K)`).
It is in the URL (`filter=AA:$ds`), beside the spot, and it stays on as the line is walked.

- **It runs in the page, over the whole range.** Theirs is a field on the strategy request (`filter_query`) that their server evaluates. A published solve of ours has no artifact left to ask, so the selecting cannot happen where it does for the three documents: the page asks once for the acting seat's whole range (`POST api/plo/solutions/range`, `engine spot --response range`: every hand in columns, 0.6 MB gzipped for a full-range river) and every search at that decision then costs the API nothing. `lib/plo/handSearch.ts` compiles a query to a test of one hand, `lib/plo/range.ts` runs it over the range and builds what their response has (`filtered_frequency`, `filtered_combos`, `hands`, `total_hands_rows_count`, `combo_stats`): 20 to 200 ms for 178,365 hands. The range is asked for only once a search is on or the box has been focused, and only after the strategy is in, so it never waits on a street or queues one.
- **The poker has one definition, the engine's.** What a hand is on the board is not worked out in the page: the range document carries a class per hand and the table that reads it (`classes.macros`), so `SET`, `NWRAP` or `FD` mean what `engine/src/eval/plo_categories.hpp` says. The grammar is the page's, and `e2e/plo-hand-search.spec.ts` holds it to GTO Wizard's own counts over all 270,725 hands.
- **A category row's `filter_syntax` is a query**, and selects exactly the row's hands (the engine's tests hold that for every row). So a row and a typed search are one thing, and combine by typing.
- **A search that cannot be read never replaces the one that is on**, as theirs does not: the box checks what is typed (`searchSyntaxError`), says what is wrong in their words ("Invalid character: Z at position 3") and keeps the last search, with "Clear search" and the way to the reference. The "?" opens that reference (`PloSearchHelp.tsx`, rows in `lib/plo/handSearchHelp.ts`): every operator and word, searchable, a click writing it into the box. The box also offers the searches run last on this browser (`localStorage["ht.plo.searches"]`) and finds a kind of hand by its name ("top pair" offers `TP`).
- **Where a decision has no whole range**, the search falls back to what the range report lists: a query that is exactly a category's `filter_syntax` shows that category's own numbers and its fifty hands an action (`hands_by_action`, `filterSolutions` in `lib/plo/spot.ts`), and anything else is answered by the box - "only the hand types in the list can be searched here" - over the whole range's columns, never over a guess. That is a river of a solve that starts on the turn (the worker publishes no range for those), a solve published before the search, and a decision past the worker's budget. The API says so with a 404 and `code: "range_unpublished"`, never a 202: a missing range is not work for the solver.
- **Not theirs**: their Categories rows send a second field (`category_filters`, with include and exclude and a chip per row) and their "Filters" menu has "EV Difference" and "Suits" tabs; ours has the one search. Five of their words (`SDB`, `SB`, `FDBN`, `FDBN2`, `FDBNN`) are named and refused, because their definitions could not be pinned from their answers.

A solve published by an engine from before hand types has neither tab and nothing to search by, and the box says so; nothing is derived from the 200 listed hands, which would be a guess.
**The hands table's headings sort, and say what they are** (2026-12-09; `PloColumnHeading.tsx`, `lib/plo/handOrder.ts`).
A click on Hand, Freq %, EV bb, EV Diff bb or Weight lists the hands by that column from the lowest, a second from the highest, a third puts the solve's own order back; the heading shows an arrow, and on hover a sentence on what the column is (the hand's needs none).
It is one order for every action's list and it stays on as the line is walked, but it is not in the URL.
Like the search it is answered from the acting seat's whole range (`searchSolutions`' `order`), so "lowest weight" is the lightest hand the range holds and a sort asks for the range the way a search does; where a decision has no whole range the hands already listed are put in order (`sortListed`) and the page says the sort is only over those.
GTO Wizard's is the model, and theirs is a field on the request (`docs/reference/gtowizard-api/search.md`, "Column headings").

**Between decisions every panel keeps its shape** (`PloSkeletons.tsx`).
The tree arrives first, so the line strip, the table and the names of the actions are drawn at once; the strategy columns, the seats' EVs and the range report are grey placeholders in their own layout until their documents arrive, never an empty panel with a spinner in it.
The placeholders pulse only while they are on screen (`motion-safe`), and fade in after a tenth of a second so an answer that is already there never flashes them.

Below 1024px the same parts stack and the page scrolls: the solve box and the line strip in one row as on `/solutions` (the full width of the window, with hold'em's own padding, so the box does not move when the game is switched), then, no wider than 48rem, one action's hands at a time, picked from the action tiles (`StrategyTiles`).
While a line waits for its card, a street is being worked out or a line is not in the tree, that takes the columns' place and the table stays, drawn from the last decision with the action that closed it (`gameAfter` in `lib/plo/spot.ts`).

**Those documents and their requests are GTO Wizard's, field for field** (`docs/reference/gtowizard-api/`), because the owner may end up working with them:

| Ours | Theirs | Document |
|---|---|---|
| `GET api/plo/next-actions` | `GET /v4/game-points/next-actions/` | the tree: who acts, pot, stacks, the actions |
| `POST api/plo/solutions` | `POST /v4/solutions/plo/` | each action's frequency and its top `limit` hands |
| `POST api/plo/solutions/players` | `POST /v4/solutions/plo/players/` | the range report per seat |
| `POST api/plo/solutions/range` | (none; theirs searches on the server) | the acting seat's whole range, for the page's search |
| `GET api/plo/solves` | (none) | the caller's solved spots, from each artifact's own metadata |

A spot is addressed by its line, as theirs is (`flop_actions` / `turn_actions` / `river_actions`, dash-joined codes `F`, `X`, `C`, `R<street total>`, plus `board`), and the page keeps that address in its URL under the same names, so a decision is a link.
The one deliberate difference is `solve`, which names one solved spot where theirs names a catalogue entry with `gametype` + `depth`.
The responses are **`engine spot`'s bytes, passed through untouched**: the shape has one definition, in `engine/src/io/spot.cpp`, and `engine/README.md` says which fields are theirs and which are ours under their names.
Do not re-serialize or "tidy" them in the API.

**A solve that starts on the turn crosses a deal, and the card is the client's to pick**, as it is theirs.
An action that ends the turn carries `next_street: true`; the page follows it to a card picker (`DealCard`) rather than a decision, asks the API nothing for a line that is waiting for its card, and goes on with `board` set to the solve's four cards plus the one picked and an empty `river_actions`.
So a step of a line is an action or a deal (`lineSteps` in `lib/plo/spot.ts`), going back from a river's first decision is the choice of its card again, and the address in the URL is still the whole spot.

**Those bytes come from one of two places, and the solve's id says which.**

- **A GUID is a job from `/solver`, served from storage** (`PloSolveLibrary` over `IPloSolveStore` in `backend/Services/PloSolveStore.cs`). The worker wrote the documents at solve time, so the deployed API holds no artifact and runs no engine: it finds the caller's own `Done` PLO job by that id, maps the request to a blob under `plosolutions/{id}/` - the document's own, or its street's file, which is read once and kept in memory while its members are asked for ("A street is one file in storage") - and returns the document still gzipped (`Content-Encoding: gzip`, privately cacheable, since a published solve never changes).
  The check is on the `SolveJobs` row, as every other privacy rule here is: anyone else's id, a hold'em job's, or one that has not finished is a 404.
  A stored solve answers exactly the requests it was published for, and refuses anything else **by name** rather than with a document that was asked something different: `limit` 200 or 1000, `weight_from` 0.01 on the strategy and none on the range report, no zero-action combos, a flop line only on a solve that starts on the flop, and a turn line only on one that starts on the turn or the flop (a line past a deal needs its card on `board`). A line that is not a decision of the tree is a 400; one on a flop solve's street that is not up yet is the 202 above. The whole range is the one document a decision may simply not have: its request is then a 404 with `code: "range_unpublished"`, whatever the reason, and puts nothing on the queue.
- **Anything else is a file stem in `Engine:LocalArtifactsDir`** (a directory of `.hta` files), read by running `engine spot` on request (`EngineSpotLibrary` in `backend/Services/EngineSpots.cs`). This is the development path, and it is how a solve made by hand with `engine solve` is looked at.
  **The key must never be set on a deployed instance**, for the reason `Engine:LocalSolutionsDir` must not be; the `http-engine` launch profile sets both. Without it the local half is simply empty.
  What the API owns there, since everything it passes on becomes a process argument: a solve id that is a plain name inside the directory, action lines and boards matched against strict patterns before anything runs (a value can never start with a dash), `limit` capped at 1000, a concurrency cap and a timeout on the engine, and **the game** - `engine spot` reads any artifact, so `api/plo` answers "no such solve" for a hold'em one.
  Exit codes map to statuses: 1 (the engine refused the line) is a 400 carrying the engine's own sentence, 2 (an engine too old to have `spot`) is a 503.

`GET api/plo/solves` lists both and never 404s: a published row carries the job's id, the name its author typed (`label`), `source: "solver"` (or `"handHistory"` with `hand_history_id` for a recorded hand's, whose label is its two positions), and `target_exploitable_pct` + `converged` (a flop instead carries `sampled`, and an `exploitable_pct_pot` of null); a local row carries `size_bytes` instead.
The page reads a 404 there as an API from before the feature and says "not switched on yet".
The page cannot tell the two sources apart and does not need to.

The contract is pinned the way `/solver`'s is: `frontend/e2e/fixtures/plo-spots.json` is written by the backend's own test (`backend/Tests/PloSpotTests.cs`) from what the controller returned with the real engine behind it, and `frontend/e2e/plo-page.spec.ts` is driven by it.
That test needs an engine build and skips without one, which is CI's backend job: there the request validation, the gate and the game check still run, and the fixture is held only by the frontend spec, so it is a dev box with an engine that notices `engine spot` drifting from it.
After a deliberate change to `engine spot`, regenerate with `HT_ENGINE_EXE=<engine.exe> UPDATE_FIXTURES=1 dotnet test backend/HoldemToolsAPI.sln`, and the worker's published fixture too (the command is under "A Pot-Limit Omaha river").
The published path needs no engine in the backend suite: `backend/Tests/PloSolveTests.cs` serves it from that worker fixture through a fake store, so it runs in CI.
The same test class writes the turn's fixture, `frontend/e2e/fixtures/plo-turn-spots.json`, from the worker's turn fixture, and the spec deals the river card with it.
The fixtures hold a spot's whole range (`"range"`) wherever the worker publishes one - every decision of the river fixture, the turn fixture's turn decisions - and the flop fixture is published without any, which is the spec's case of a decision that has none.

**`/solutions/multiway`** (`frontend/src/pages/spots/MultiwaySolutions.tsx`, 2026-12-10) is the same walk for a hold'em flop of three or more players, and deliberately not a second implementation of it.
The address in the URL, the three requests a decision makes, the deal picker and the 202 polling are `pages/plo/useSpotWalk.ts`, shared with the PLO page; the solve box, the line strip, the table and the seats' table are the PLO page's own components (`PloSolveBox` with `game="holdem"`, `PloLine`, `SpotTable` with two hole cards, `SeatTable`).
What differs is what a decision draws.
Hold'em has a 13x13 grid, so the page asks for the acting seat's whole `range` document and `lib/spots/holdemGrid.ts` rolls it up to the 169 classes: `DecisionMatrix` (a class's cell as tall as the share of it the seat still holds), `ActionSummary` under it, whose panels play the action, and `HandBreakdown` beside it, combo by combo, for the class under the pointer or the one clicked.
It says "Sampled, N deals. Similar hands share a strategy on the turn and river; accuracy is not measured." and never prints an accuracy; the other seats' EVs are a dash, with a line saying why.
It lists the caller's hold'em documents jobs (`api/spots/solves?game=nlhe`), its empty state points at the hand recorder and at `/solver`, and its game switch goes to `/solutions/nlh` and `/solutions/plo`.
The route is URL-only (no navbar slot of its own; Solutions stays lit) and unindexed.

**The solution box** (`pages/solver/SolutionBox.tsx`) is the frame at the head of the line strip on both halves of Solutions (and on `/solutions/multiway`); `SimSelect` fills it with a sim and `PloSolveBox` with a solved spot, so the two cannot drift apart.
From Tailwind's `sm` it is a 15.5rem panel: the name (its details on hover, or kept open by a click), the Hold'em | PLO switch, one line of facts, any badges, and a row of controls.
On a phone it is one 6rem card - the name, one fact ("Stopped early" and "Sampled" take that line when they apply) and "Solutions" - and a tap opens a drawer (`ResponsiveDrawer`) with everything the panel holds, each control with its name: the switch, the sim and its filters, the Solution Library and the single-range toggle on `/solutions`; the solved-spot picker, "Solve another spot" and the ranges on `/solutions/plo`.
The drawer hands over to whatever a control opens (the sim sheet, the library) rather than sitting under it.
Specs reach a control through `e2e/fixtures/solutionBox.ts` (`openSolutionBox`, `openSolutionLibrary`), which is a no-op on the panel and a tap on the card on a phone.
The intro tour's single-range step is left out on a phone, where its target is inside the closed drawer.

The line cards of all three strips (`Line.tsx`, `PostflopLine.tsx`, `PloLine.tsx`) take their size from `pages/solver/lineCard.ts`: 5.5rem tall on a phone and 8.25rem from `sm`; a preflop card is 4.75rem wide on a phone and 6.75rem from `sm`, a postflop or PLO one 7rem and 10.25rem.

Not done: a sort that is in the URL, a running accuracy for a PLO flop (the sampled core measures none without its best response), a flop's rivers published ahead of the first deal and its turns past the worker's budget (its most played turns are, "A flop's turns are published when it is solved"), a Pot-Limit Omaha street's whole ranges as one file, MonkerSolver's half of the flop comparison (`engine/docs/plo-flop-vs-monker.md` has the tree, the settings and this solver's tables; its window is driven by hand), a MonkerSolver comparison on a turn, a measured upload concurrency (`HT_UPLOAD_WORKERS`; a blob a document, the upload was the larger part of publishing a turn, 273 s for 6,752 documents at eight; as street files the default turn is 248 blobs, whose upload has not been timed on real storage, and the publish line prints its time), a whole range (and so a typed search) on the rivers of a solve that starts on the turn and on decisions past `HT_PLO_RANGE_DECISIONS`, GTO Wizard's include/exclude category chips and its "EV Difference" and "Suits" filters, the five blocker words the search names and refuses, `ev_buckets` and the other fields `engine spot` omits, sharing a PLO solve with another account, deleting one (its documents stay under `plosolutions/` with the job row), and a MonkerSolver comparison on more than the one river that has had one.

**Building the engine on Windows: always `engine/build.ps1`** (it bootstraps vcvars64 via VsDevCmd, then CMake+Ninja).
Never call cl, cmake, or ninja directly - they are not on the ambient PATH.

Validation: Kuhn + Leduc convergence tests run in CI (`.github/workflows/engine-ci.yml`); the PioSolver comparison harness is `watcher/engine_compare.py` (needs Pio on Josh's box).

The **compare-job pipeline** makes both solvers reachable from the frontend anywhere:
`/compare` -> `POST /api/enginecompare` (EngineCompareJob row, mirror of the SolveJobs queue) -> `watcher/engine_compare_watcher.py` on Josh's PC claims it (X-Watcher-Key), solves with htsolver, and either
(a) `compare` mode: also solves the identical tree in Pio (`--solve-pio`) and uploads the per-hand comparison to ADLS `enginecompare/{id}.json.gz`, which the API proxies back to `/compare`; or
(b) `publish` mode (admin-only): POSTs the artifact to `/api/enginecompare/{id}/publish-artifact`, where the API converts it to schema-4 bundles, uploads them under `piosolutions/`, and upserts `enginesolutions-index.json` - a separate index blob merged into `piosolutionsIndex` at read time so the Pio watcher stays the sole writer of `piosolutions-index.json`.
Publish mode is the transition path to dropping PioSolver: once htsolver is trusted, solve jobs flow through it and the frontend needs no changes.
A `compare` job may also carry a `sampledConfig`: the same tree on htsolver's sampled-deal core (`algorithm.family: "sampled"`, isomorphism off), which the watcher solves AFTER the vectorized run (never beside it, so the timings stay clean, and never from a checkpoint) and uploads as a third blob, `enginecompare/{id}.sampled.htc.gz`, served by `/result/sampled`.
Both artifacts stamp a per-checkpoint `metadata.convergence` trace, and `/compare` draws the two cores' exploitability against solver time with the shared target - the honest answer to "which core converges faster" is time to that target, never iteration counts, which mean different work on the two cores.

A fourth mode, (d) `multiway`, carries **multiway POSTFLOP** (engine M8b): `POST /api/enginecompare` with `mode: "multiway"`, a real 3/4/5-card board and 3 to 9 players.
It writes **the same `.htc` payload a `compare` job writes** (`watcher/engine_compare_watcher.py` `handle_multiway` -> `engine_compare.py --ht-out`, no Pio flags), so `/compare` renders a 3-way solve in its own viewer - one line strip, one grid per loaded solver, one per-hand breakdown - with no multiway-specific view and no seat count anywhere in the render path.
That is the whole reason the payload is shared: a second shape means a second viewer, and a second viewer drifts.
It is htsolver-only because Pio cannot build an N-seat postflop tree at all, which is a different fact from Pio being disabled.
`/compare`'s builder queues one whenever its `Players` control is 3+.
The seat count IS the builder's ranges: `BuilderState.midRanges` holds one starting range per seat between OOP and the button, `TreeBuilding` renders one range card per seat in acting order (OOP / MID / BTN, named by `seatNamesFor` in `frontend/src/components/treeBuildingView.ts`, the same names the engine config and `metadata.seats` carry), and `buildEngineConfig` emits one player per range plus the core the count requires.
The count control itself stays on `/compare` rather than inside `TreeBuilding`, since that panel is shared with the PioSOLVER upload path where there is no such choice; the two heads-up-only callers simply leave `midRanges` out.
Two things the seat count changes, both stated by the payload rather than inferred: `spot.seats` names the seats, so the line strip says OOP/MID/BTN and the root-EV row shows one number per seat plus their sum against the pot (chip conservation is the first thing a MonkerSolver comparison checks); and each node carries its own pooled `pot`, because the colon node id names the betting LEVEL and turning a level into a pot needs to know how many seats matched it, which a fold makes unanswerable past two.
The SEAT COUNT also picks the engine core, and the API checks it at queue time rather than letting the watcher fail twenty minutes later: 2-3 seats have an exact vectorized showdown, 4+ require `algorithm.family: "sampled"`, and past three seats there is no nashconv and no per-hand EV - the artifact says so in `metadata.per_hand_ev`, `dump-json` omits the EV keys, and the payload's EV columns are null rather than the zeros the blobs hold.
Multiway jobs solved before 2026-09-07 hold the old `dump-json --fields rollup` JSON instead; `/compare` sniffs the payload rather than the mode and falls back to the legacy rollup view for those (`frontend/src/pages/multiwayPostflop/MultiwayResultView.tsx`), which nothing produces any more.

A third mode, (c) `pushfold`, carries the **multiway preflop** solver (engine M8a): `/multiway` -> `POST /api/enginecompare` with `mode: "pushfold"` -> the watcher solves an N-seat jam-or-fold tree with htsolver and uploads `engine.exe dump-json` output, which `/result/ht` serves back to the page.
It takes no `config.board` and never involves Pio - not because Pio is disabled but because Pio is heads-up postflop and cannot build a 4-way preflop tree at all - and it does not go through `EngineSolutionExporter`, whose schema-4 bundle contract is `oop`/`ip`-keyed and correctly refuses a 4-seat artifact.
The artifact's own 169-class rollup is the push/fold chart, so `/multiway` renders it with the same `DecisionMatrix` as `/solutions`.
Team solves also carry `metadata.team_joint`, the exact joint strategy over the 93,769 suit orbits of the (own, partner) hand pair; `/multiway` conditions a team seat's chart on the partner's exact cards with it and the session simulator plays it (engine `team_joint_json`, frontend `src/lib/sessionSim/orbits.ts`).

**`/multiway` and `/compare` are the two engines**, and the segmented control at the top of `/multiway` is what makes that legible: multiway preflop (sampled board runouts, no hand bucketing) versus heads-up postflop (exact).
Neither has a NavBar slot; both are URL-only.
`/multiway` also carries the **session simulator** (`frontend/src/lib/sessionSim/`, drawer in `frontend/src/pages/multiway/SessionSimulator.tsx`): it plays a rotation of team solves hand by hand in workers and reports session shape, bb/100, downswing depths and bust odds - see `frontend/src/pages/multiway/CLAUDE.md`.

Out of scope, recorded so it is not built speculatively: GPU code, hand abstraction/bucketing, TMECor (coordination without card visibility), any cloud SDK inside the engine.
QRE, multiway solving, and collusion modes are scheduled follow-ups whose config schema already exists - see `engine/CLAUDE.md`.

## Ask about this solution: the digest (phase 0)

`docs/ai-explanations-plan.md` plans a feature in which a user types a question on a Solutions page and a model explains the solve.
Phase 0 of it is built (2026-12-26) and is the only phase that is: **the digest, and nothing that calls a model**.
There is no key, no cost and nothing a user sees.

**The rule the feature rests on: a model is handed the conclusions of arithmetic, never the operands.**
So every total a question could need is computed in the API, from the published solve, and written as text.
`backend/Services/Explain/` is that code:

- `HoldemDigest.cs` builds the digest of one decision of a heads-up hold'em library board from its manifest and the street bundle that holds the node: the spot (board, seats, the line in words, pot and stacks, the solver and its accuracy label, the EV unit), both ranges, each action's share of the range, the other seat's reply, the range by made hand, by draw, by equity band, by card held and by hand class, the other range by made hand, and, when a hand is named, its class combo by combo.
- `HoldemHandTypes.cs` names what two hole cards are on a board (top pair, a set, a flush draw). The engine has these for Omaha only, and a library board has no engine behind it, so hold'em's are worked out in the API by the engine's rule: a hand is named by what it adds to the board. **`backend/Tests/Fixtures/explain/holdem-hand-types.json` is the specification**, a case a rule; change a rule there first. Not reviewed by a player.
- `PostflopNodePath.cs` is a port of `frontend/src/lib/solver/postflopNode.ts`: what a node id says, and the page's own label for an action, character for character (`Bet 1.4bb`, `Raise to 4.1bb`, `ALLIN`), with its size as a percent of the pot. It rounds as JavaScript's `toFixed` does, exact ties included.
- `LibraryBoards.cs` is the store (`ILibraryBoardStore`, the blobs `FilesController` serves) and `ExplainDigests`, which checks the address and who may see the board.

Things that must stay true:

- **The numbers are the solve's.** A share of the range is weighted by the bundle's reach weights: an action's combos are reach times frequency summed over the seat's hands, and its share is that over all the actions' combos, so the shares add up to 100. On the PioSOLVER fixture that is the solver's own frequency (57.6% against `global_freq` 0.5763).
- **Nothing personal is in a digest.** Seats are positions. A recorded hand's manifest carries names and hole cards (`seat_meta`); the builder never reads that key, the node name, the gametree path or a label, and a seat name that is not a position is not printed.
- **The solve's labels travel with it**, as the page states them: "Stopped early" with both figures only for `converged: false` with a measurement, no accuracy at all for a board that states none (every PioSOLVER board), and "not chips" for a board whose EVs are tournament equity, told apart by the test `nodeStats.ts` uses.
- **The bytes are deterministic** for a node: no clock, no dictionary order, invariant formatting. The selected hand's block is returned apart from the node's text, so the text is the same whoever asks.
- **A board is the caller's to read or it is "not found".** `FilesController`'s board routes check only that the caller is signed in. This does not inherit that: `PostflopLibraryOverlay.PrivateOwnerAsync` is the listing's own rule for one board, and another user's private board is a 404, for an admin too, with no blob read.

`GET api/explain/digest?stacks=&nodeName=&board=&nodeId=&hand=` (`ExplainController`) is for admins (a 403 otherwise) and is how the numbers are looked at beside the page.
An address is checked before anything is read, since it becomes a blob path.
A node with no per-hand block (a board from before schema 4, or a decision its seat never reaches) gets the 169 class averages alone, and the digest's first lines say what is missing.

The contract is pinned the way the others are.
`frontend/e2e/fixtures/explain-digests.json` is the digest of five decisions of the boards the viewer's own specs are driven by (`postflop.json`, `postflop-turn-root.json`, `postflop-river-root.json`), written by `backend/Tests/ExplainDigestTests.cs` (`UPDATE_FIXTURES=1 dotnet test backend/HoldemToolsAPI.sln`).
`frontend/e2e/explain-digest.spec.ts` holds the page's own decoding of those bundles to it: the labels and sizes (`formatPioAction`, `betPotPct`), the shares as the action summary prints them, to the digit (`computeActionAggregates` over `buildActionCombos`), the class table and each selected combo (`buildComboDetail`), both ranges and the EV unit (`buildNodeStats`), the matrix's class averages, and the seat panel and the action summary as they are drawn, on both layouts.

**The action summary on `/solutions/nlh` was wrong on a postflop decision until this phase found it, and is a share of the range since 2026-12-26.**
A postflop plate's cells are the 169 class averages (`docToJsonData`), and the summary added them up giving every hand class its full count of combos (6, 4 or 12) whatever the seat still held of it.
On the fixture it read Raise 25.1 / Call 32.1 / Fold 42.8 where the solve is 22.4 / 28.9 / 48.7, and on the river fixture Fold 35.1 where the solve is 48.5; the seat panel beside it and the matrix's cell heights were already weighted by reach.
It now takes its totals from the per-combo block: `buildActionCombos` (`frontend/src/lib/solver/comboDetail.ts`) sums reach times frequency over the seat's combos, `usePostflopSession` computes it for each plate, and `ActionSummary` takes it as `actionCombos` (`actionCombosByFile` through the views, beside `reachByFile`).
**Never add class averages up into a range-wide number.** A cell's weights can be summed over classes only when they already carry the range's reach: a preflop sim's do, and so does a summary grid scaled for it (`lib/spots/holdemGrid.ts`, which is how `/solutions/multiway` was already right); a postflop plate's do not.
A board from before schema 4 has no per-combo block, and its summary is still the old sum, since there is nothing better to make it from.

Measured (2026-12-26, the API's own code): 7,812 bytes for the widest fixture node (789 combos, 122 classes, four actions) and 466 more for a selected class; 5,233, 3,520, 3,334 and 2,863 bytes for the other four.

Not done: every later phase (the endpoint that asks a model, limits, the panel, the turns question, Omaha and three players), a cap on a digest's size, a cache, and the endpoint against real storage (it is tested with a fake store; `BlobLibraryBoardStore` has never read a blob).
`/compare` still adds class averages up in its action summary (`SolverCompare.tsx` passes its grid and no totals; `buildActionCombos(solverView.comboDetail)` is what it would pass), and so does its legacy rollup view (`pages/multiwayPostflop/MultiwayResultView.tsx`), whose payload has no per-combo data to do better from. Both are development tools and were left as they were: no spec draws either one, so a change there could not be checked.

## Commands

- Frontend: `cd frontend && npm run dev` (dev) | `npm run build` (build/type-check)
- Backend: `cd backend && dotnet run` | migrations: `dotnet ef migrations add <Name>` then `dotnet ef database update` (requires the .NET SDK, not just the runtime); tests: `dotnet test backend/HoldemToolsAPI.sln` (also run by `.github/workflows/backend-ci.yml`)
- Engine: `cd engine && ./build.ps1 -Test` (Windows; see the build rule above)
- Watcher: `cd watcher && python -m pytest -q` (fakes only, no Pio and no Azure; also run by `.github/workflows/watcher-ci.yml`)

## Frontend environment variables

`frontend/.env` is **generated, not authored**.
The one editable copy lives outside the repo, at `~/.holdemtools/env/frontend.env`
(override the directory with `HOLDEMTOOLS_ENV_DIR`).
`frontend/scripts/ensure-env.mjs` copies it into place and is wired to `predev`,
`prebuild`, and `pretest:e2e`, so `npm run dev` and `npm run build` just work.
Run it on its own with `npm run env:check`.

**Edit the canonical file, never `frontend/.env`** - the latter is overwritten on
every run (a diverging copy is saved to `frontend/.env.bak` once, then clobbered).

For the handful of settings that are genuinely **per-checkout**, write a
`frontend/.env.local`.
Vite loads it at higher precedence than `.env`, `ensure-env.mjs` never touches it,
and `.gitignore` already covers it.
`VITE_DEV_PORT` is the case that matters: every worktree receives the same
generated `.env`, and `strictPort` means two dev servers on 5173 fail rather than
drift, so a second worktree needs `echo "VITE_DEV_PORT=5174" > frontend/.env.local`.
A shell export beats both.
`playwright.config.ts` resolves the port through the same `loadEnv` call as
`vite.config.ts`, so `npm run test:e2e` follows the override instead of attaching
to a neighbouring worktree's server via `reuseExistingServer`.

This exists because `.env` is gitignored and therefore does **not** travel to a
`git worktree`.
A fresh worktree would otherwise start with no config at all, every
`import.meta.env.VITE_*` would read `undefined`, and Firebase would throw on
`initializeApp` or half-initialize silently.
Copying the file into each worktree by hand fixes that once and then rots, since
a key added in one worktree is silently missing from the others.
Deriving the in-repo copy from a single source makes that drift structurally
impossible.

`frontend/.env.example` **is committed** and is the manifest of what the app needs.
Because it is tracked it reaches every worktree for free, which is what lets a
missing key fail loudly at `npm run dev` instead of becoming an `undefined` at
runtime.
An uncommented key there is required; a commented-out key is optional.
**Add every new `VITE_*` var to it**, or `env:check` will warn that it is undocumented.

No values are committed.
Every `VITE_*` is inlined into the client bundle and shipped to browsers, so none
of them are secret in the cryptographic sense, but this repo is public and keeping
them out of it stops bots trawling GitHub from pointing a local app at the real
`gto-lite` project and burning its auth quota.
The controls that actually protect the project are the Firestore rules, HTTP
referrer restrictions on the browser API key, and App Check - not the gitignore.

The script no-ops in two cases, so it never breaks a build that does not need it:
when `USE_FIREBASE_EMULATOR=true` (the emulators supply their own offline config
and ignore `.env` entirely), and when every required variable is already present
in `process.env`, which is how Vercel and CI inject them.
The second check keys off the variables themselves rather than a vendor flag, so
it holds for any host, and a partially-configured CI still fails rather than
silently building with half a config.

## Firebase emulators (Claude Code cloud sessions)

Cloud sessions (claude.ai/code) clone from GitHub only, so the gitignored `frontend/.env` -
and with it every `VITE_FIREBASE_*` value - does not exist there.
Rather than shipping credentials, those sessions run the **Firebase Emulator Suite**.

Everything is gated behind a single flag, `USE_FIREBASE_EMULATOR=true`.
**When the flag is unset, nothing changes**: local dev and Vercel builds talk to the real
`gto-lite` project exactly as before.

| Emulator | Port | Notes |
|---|---|---|
| Auth | 9099 | |
| Firestore | 8080 | Needs a JRE - it is a Java process |
| Emulator UI | 4000 | Browse seeded users and documents |
| Hub | 4400 | Used as the "already running?" check |

Ports are fixed in `firebase.json` so the config is reproducible.
The emulators run under project id **`demo-gto-lite`**: Firebase treats a `demo-` prefix as
strictly offline, so the emulators never ask for credentials and the SDKs can never
silently fall back to the real project.

### Testing it

One command, no lifecycle to manage - it starts the emulators, seeds them, drives the real
client SDK through sign-in / tier resolution / Firestore reads and writes / rules enforcement,
then shuts everything down.
Exits non-zero on any failure.

```bash
cd frontend && npm run test:emulators   # needs firebase-tools on PATH
```

### Running it for development

```bash
firebase emulators:start --project demo-gto-lite --only auth,firestore   # terminal 1
cd frontend && node scripts/seed-emulators.mjs                           # terminal 2, idempotent
USE_FIREBASE_EMULATOR=true npm run dev
```

When driving the dev server by hand, export `VITE_STRIPE_PRICE_ID_PRO=price_pro_emulator`
(and `_PLUS`) first, so the app and the seed agree on the price ids - see the tier note above.
`npm run test:emulators` does not need this: both halves import the ids from the seed module.

In cloud sessions all three steps happen automatically via the `SessionStart` hook
`.claude/hooks/start-firebase-emulators.sh`, which no-ops unless `CLAUDE_CODE_REMOTE=true`.

### Seeded accounts

Password for all three is `emulator-password`.

| Email | Tier |
|---|---|
| `thejoshgarber@gmail.com` | pro, and matches `Admin:Emails` so admin paths are reachable |
| `pro@holdemtools.local` | pro |
| `free@holdemtools.local` | free |

The seed also writes the `products` / `prices` catalog and `courseProgress` docs, so
`useTier` and the Course pages resolve without a live Stripe extension.

Tier resolution is the one place the seed and the app have to agree on a value.
`useTier` compares each subscription's price id against `getPriceIdForTier()`, which reads
`VITE_STRIPE_PRICE_ID_PRO` / `_PLUS` - if those are unset it returns `null` and **every user
resolves to free**, no matter what is seeded.
So emulator sessions must set them to the same fakes the seed falls back to,
`price_pro_emulator` and `price_plus_emulator`.
They are not secrets, just matching identifiers.

### Wiring notes

- The flag has no `VITE_` prefix (the backend and the scripts read it too), so
  `vite.config.ts` bridges it into the bundle through `define`, alongside `VITE_VERCEL_ENV`.
- `src/lib/firebase.ts` swaps in a demo config and calls `connectAuthEmulator`;
  `src/lib/firestore.ts` calls `connectFirestoreEmulator`.
- The seed and verify scripts live in `frontend/scripts/` rather than `firebase/` because
  both import npm packages, and this repo has no root `package.json` for Node to resolve
  them from. `firebase/` holds only `firestore.rules`.
- The seed uses `firebase-admin` (a devDependency, never bundled) and reaches the emulators
  purely through `FIREBASE_AUTH_EMULATOR_HOST` / `FIRESTORE_EMULATOR_HOST`. It also sets
  `METADATA_SERVER_DETECTION=none`, without which the Admin SDK probes the GCP metadata
  server for credentials it does not need - a network call that can stall in a container.
- The API does **not** use the Firebase Admin SDK, so `FIREBASE_AUTH_EMULATOR_HOST` has no
  effect on it. `Program.cs` instead has an explicit emulator branch that accepts the
  emulator's *unsigned* (`alg: none`) tokens while still checking issuer, audience, and
  expiry. Never set `USE_FIREBASE_EMULATOR` on a deployed instance.
- Not emulated: **Functions**. The only callables the app uses belong to the deployed
  "Run Payments with Stripe" extension, whose source is not in this repo, so Stripe
  checkout and the billing portal are unavailable in emulator sessions.
- `VITE_DEV_AUTH_BYPASS` (see `src/lib/devAuth.ts`) must stay unset when using the
  emulators - it short-circuits `authedFetch` with a mock token and would shadow the
  real emulator session.

## History note

`frontend/` and `backend/` were merged in from separate repositories with `git filter-repo`
(`--to-subdirectory-filter`) so every commit's original author, email, and date were preserved.
Each original repo's `.github/workflows` moved into its subfolder during the merge, so no old
deploy workflow runs at the monorepo root.
Root-level deployment is wired up separately.
