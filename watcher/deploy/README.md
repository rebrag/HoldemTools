# htsolver worker - remote runbook

How to put the headless htsolver worker (`watcher/ht_solve_watcher.py`) on a Windows Server box, keep it running, and update it.
The worker claims `htsolver` jobs from the SolveJobs queue, solves them with `engine.exe`, uploads the flop and turn bundles, and serves river streets on demand from the artifacts it keeps on local disk.
It needs no PioSOLVER, no GUI, no logged-on user and no unlocked desktop.

Everything here runs in an elevated PowerShell on the box.
Nothing in this folder contains a secret, and no step asks you to paste one anywhere except into `watcher\.env` on the box itself.

## What the box needs

| Need | Why | How |
|---|---|---|
| Windows Server 2019 or newer, x64, a CPU with AVX2 | The engine is built with `ENGINE_SIMD=AVX2` | Any Xeon from Haswell (2013) on |
| Git | To clone and to update | `winget install Git.Git`, or the installer from git-scm.com |
| Python 3.11 or newer, installed for all users | The worker | python.org installer, tick "Install for all users" and "Add to PATH" |
| Build Tools for Visual Studio 2022 with "Desktop development with C++" | `engine/build.ps1` builds `engine.exe` here | visualstudio.microsoft.com/downloads, "Tools for Visual Studio" |
| Outbound HTTPS to the API, to `*.blob.core.windows.net`, `*.dfs.core.windows.net`, `*.queue.core.windows.net`, and (install time only) to pypi.org and github.com | Claims, uploads, the river queue | No inbound port is needed |
| A disk with room for the artifact cache | Each solved board keeps a 3 to 6 GB `.hta` so rivers can be served without re-solving | 200 GB holds roughly 40 boards; the cache is LRU and re-solves on a miss |

Building on the box is the recommended way to get `engine.exe`: it is the same `build.ps1` every other machine uses, and `update.ps1` can then rebuild it.
If installing the Build Tools is not acceptable, copy a prebuilt `engine.exe` over instead and install the Microsoft Visual C++ 2015-2022 x64 runtime (`vc_redist.x64.exe`); pass it with `-EnginePath`, and replace that file by hand whenever `engine/` changes.

## First install

Clone outside any user profile, because the worker runs as `LOCAL SERVICE`, which cannot read another user's profile.

```powershell
git clone https://github.com/rebrag/HoldemTools.git C:\HoldemTools
```

```powershell
C:\HoldemTools\watcher\deploy\install.ps1
```

`install.ps1` is idempotent and does five things: creates a virtual environment from `watcher\requirements-ht.txt`, builds the engine, creates the data directories under `C:\ProgramData\HoldemTools\htsolver` (override with `-DataDir D:\htsolver` to use a bigger disk), writes a `watcher\.env` with the secrets left empty, and registers the scheduled task.

Then fill in the three `REQUIRED` values in `C:\HoldemTools\watcher\.env`:

| Key | Value |
|---|---|
| `HOLDEMTOOLS_API_BASE` | The deployed API's base URL |
| `WATCHER_API_KEY` | The App Service setting `Watcher__ApiKey` |
| `AZURE_STORAGE_CONNECTION_STRING` | The storage account's connection string (Portal, Access keys) |

Copy them from the same places the existing watcher's `.env` got them.
The file is readable only by Administrators and the worker account, and is gitignored.

## Measure the box before trusting a solve time

```powershell
C:\HoldemTools\watcher\deploy\bench.ps1
```

This needs only `engine.exe`: no `.env`, no network.
It solves the small spot (a real recorded hand's ranges) at a handful of thread counts up to every thread, the medium spot on every thread, then the small spot twice at once with one solve pinned to each processor socket, and saves a Markdown table to `%TEMP%\htsolver-bench\bench-<hostname>.md`.
It takes about 15 minutes on a 2016 two-socket Xeon.
Paste that file back.
`-Full` sweeps all three spots at every count from one thread up and takes hours; `-Threads 10,20,40` picks the counts yourself.

How to read it:

- **Solve seconds down the thread column** is the number a user waits on. If it stops improving well before the box's thread count, more threads are not helping and `HT_THREADS` should be set to where it flattens.
- **Iterations must be the same in every row of a config.** The engine is bitwise deterministic at any thread count; a different count means something is wrong with the build.
- **The two-at-once section** says whether running two solves side by side (one per NUMA node) beats one solve on every thread. If two pinned solves each finish in about the time one unpinned solve takes, set `HT_SOLVE_SLOTS=2`, `HT_THREADS=<threads per socket>` and `HT_SLOT_AFFINITY=0-19;20-39` (the script prints the exact values for the box) in `.env`: same wait per solve, twice the throughput.

If the box is too slow for the product's promise even at its best setting, that is engine work to do under a profiler, not something to tune here.

For reference, this script's own output on the production server (two Xeon E5-2630 v4, 20 cores / 40 threads, 256 GB, 2026-11-22, 15 minutes):

| config | threads | solve s | export s | process wall s | iterations | exploitable % pot | peak GB | artifact GB |
|---|---|---|---|---|---|---|---|---|
| hh_small | 4 | 220.7 | 9.8 | 234.1 | 275 | 0.174 | 8.0 | 2.99 |
| hh_small | 8 (1.92x of 4) | 115.0 | 6.5 | 125.4 | 275 | 0.174 | 8.0 | 2.99 |
| hh_small | 10 (2.33x of 4) | 94.7 | 6.3 | 104.7 | 275 | 0.174 | 8.0 | 2.99 |
| hh_small | 20 (3.98x of 4) | 55.5 | 6.1 | 65.8 | 275 | 0.174 | 7.9 | 2.99 |
| hh_small | 40 (5.30x of 4) | 41.6 | 6.3 | 53.1 | 275 | 0.174 | 7.9 | 2.99 |
| hh_medium | 40 | 167.0 | 7.4 | 180.2 | 375 | 0.179 | 10.9 | 4.55 |
| hh_small, two at once | 20 on cpus 0-19 | 75.8 | 6.5 | 87.0 | 275 | 0.174 | 7.9 | 2.99 |
| hh_small, two at once | 20 on cpus 20-39 | 75.6 | 6.4 | 87.6 | 275 | 0.174 | 7.9 | 2.99 |

What to take from it: **one solve now uses every core** (40 threads are 5.3x four), **two pinned solves still out-produce one wide one**, by about a fifth (1.37 solves a minute against 1.13), and **one wide solve is the shorter wait** (53 s against 87 s).
So `HT_SOLVE_SLOTS=2` with one slot per socket is the throughput setting and a single slot on every thread is the latency setting; pick by whether the queue is usually deeper than one.
More, narrower slots are no longer the likely best setting: a slot's solve time now falls with every thread it is given.

The same script on the development PC (one Ryzen 9800X3D, 8 cores / 16 threads, 32 GB, 2026-11-16, 11 minutes), **taken before the engine's fork rule changed on 2026-11-22 and not re-measured since** - on the server above that change took the 40-thread row from 222.8 s to 41.6 s, so read these as a floor:

| config | threads | solve s | export s | process wall s | iterations | exploitable % pot | peak GB | artifact GB |
|---|---|---|---|---|---|---|---|---|
| hh_small | 4 | 78.6 | 12.0 | 92.5 | 275 | 0.174 | 7.9 | 2.99 |
| hh_small | 8 (1.18x of 4) | 66.5 | 11.7 | 79.9 | 275 | 0.174 | 7.9 | 2.99 |
| hh_small | 16 (1.14x of 4) | 69.2 | 11.6 | 82.3 | 275 | 0.174 | 7.8 | 2.99 |
| hh_medium | 16 | 281.6 | 15.6 | 299.2 | 375 | 0.179 | 10.9 | 4.55 |
| hh_small, two at once | 8 on cpus 0-7 | 83.7 | 13.0 | 98.5 | 275 | 0.174 | 7.9 | 2.99 |
| hh_small, two at once | 8 on cpus 8-15 | 83.2 | 12.3 | 98.8 | 275 | 0.174 | 7.9 | 2.99 |

`hh_large` (`-Full`) took 666 s of solve, 23 s of export and 17.5 GB there.

Those rows showed threads past 8 buying nothing, which was read at the time as "one solve is bound by memory, not by cores" and turned into advice to run several narrow slots.
It was the engine's traversal failing to split its work (`engine/docs/roadmap.md`, "Work-based forking"), not memory, and that advice is withdrawn.
Each slot needs the "peak GB" column in memory at once, since the peak is the artifact export, not the solve: `HT_MEMORY_LIMIT_GB` is per solve (the default 24 fits all three spots), and four slots on a 256 GB box have room to spare.

## Start it, and check it is alive

```powershell
Start-ScheduledTask -TaskName "HoldemTools htsolver worker"
```

```powershell
Get-Content C:\ProgramData\HoldemTools\htsolver\logs\ht_solve_watcher.log -Tail 40 -Wait
```

A healthy start logs the engine path, the worker id and its settings, and then sits quiet until a job arrives (it polls the claim route every few seconds without logging each poll).
While a job is solving, the engine's own lines appear there prefixed `ht|`, one per checkpoint (every `HT_CHECKPOINT_EVERY` iterations, 25 by default):

```
    ht| iter 150  nashconv 2.79  exploitable 1.395 (0.45% of pot)  ev 152.1 157.9  elapsed 96.4 s
```

The bracket is the number to watch: the solve stops when it reaches `HT_ACCURACY_POT_PCT`.
The same measurement goes to the API with the job's keepalives, which is what the site shows under the elapsed time on a pending solve.
The task starts at boot with nobody logged on, restarts itself a minute after any crash, and never runs two copies.
Reboot the box once and confirm the log resumes on its own; that is the property that replaces "PioViewer must be open on an unlocked desktop".

`Get-ScheduledTask -TaskName "HoldemTools htsolver worker" | Get-ScheduledTaskInfo` shows the last run result.

## Send it work

The API decides which solver gets a job, so nothing on the box selects it.

- `Solve__Solver__HandHistory` (App Service application setting): `pio` or `htsolver`. This is the switch for the solve offered after a recorded hand.
- `Solve__Solver__Sim`: the same for solves started from a preflop-sim line. Leave it `pio` until that path has been validated; ICM spots always stay on Pio.
- `Solve__Solver__Standalone`: the same for trees built on the site's `/solver` page. This one defaults to `htsolver`; set it to `pio` to pull those back.
- `Solve__Plo__Enabled`: `true` lets every account queue a Pot-Limit Omaha river from `/solver`. Unset or `false`, only admins can, which is how it is tried on the live site before it is opened. PLO is htsolver-only, so it is also off for everyone while `Solve__Solver__Standalone` is `pio`.

### What the `/solver` page knows about this box

The page offers only what the running system can solve, and it learns that from this worker.
At startup the worker runs `engine.exe capabilities` and posts the result, with its own pipeline limits, to the API; it repeats the post every `HT_CAPABILITIES_REPORT_SECS` (60), and those repeats are how the API knows the worker is alive.
A healthy start logs one line for it:

```
engine capabilities: 0.1.0 build 1848c5ecddd7, games kuhn, leduc, nlhe, nlhe_preflop, plo; this pipeline carries nlhe at [2] players from the ['flop']; plo at [2] players from the ['river']
```

Pot-Limit Omaha needs both halves of that line: `plo` among the engine's games (an engine built before it does not list it, and the page then names the engine as what is in the way) and `plo` in what the pipeline carries (a worker from before it reports hold'em only, and the page names the worker).
`update.ps1` brings both.

If the page says **"Solver unavailable"**, the API has no report from the last five minutes (`Solve__Capabilities__StaleSeconds`, default 300): the task is stopped, the box cannot reach the API, or the engine binary is older than the `capabilities` command (the log then says so, and the fix is `update.ps1`, or replacing a prebuilt `engine.exe` by hand).
Solving itself does not depend on the report: a worker pointed at an API from before the report route logs a 404 for it every ten minutes and carries on.

Standalone solves are rate-limited per user by the API, not here: `Solve__Standalone__MaxOpenJobs` (1) and `Solve__Standalone__DailyCap` (10 in 24 hours); admins are exempt.

Changing a setting restarts the API and takes effect on the next upload; it is also the rollback.
Jobs already queued for the other solver do not move on their own: `POST /api/solvejobs/reroute` (admin) with `{"from": "htsolver", "to": "pio"}` moves them.

Before flipping the switch for everyone, an admin can send single hands to htsolver from the browser: run `localStorage.setItem("ht.solverOverride", "htsolver")` in the console on the site, record a hand, accept the solve, and remove the key afterwards.

## Update it

The worker is a long-lived process, so new code does nothing until it restarts.

```powershell
C:\HoldemTools\watcher\deploy\update.ps1
```

It pulls, reinstalls Python packages if `requirements-ht.txt` changed, asks the worker to drain (it finishes and publishes the solve it is running, then exits), rebuilds the engine if anything under `engine/` changed, and starts the task again.
A drain that outlasts `-DrainTimeoutMinutes` (default 40) is cut short; the API re-queues that job after its heartbeat goes quiet.

When a release touches more than this box, the order is: apply the database migrations, deploy the API, then run `update.ps1` here; the frontend deploys on merge.
Every pairing in between works: a new worker against an old API logs a 404 on its capabilities report and keeps solving, and a new API with an old worker reports the solver as unavailable to `/solver` (and to nothing else) until this box is updated.

### How a documents solve is laid out in storage

A Pot-Limit Omaha solve, and a hold'em flop of three or more players, is published either a blob a document (layout 1, how it always was) or a file a street (layout 2, since 2026-12-26; `watcher/README.md` has both).
Nothing on this box chooses: the API says which it takes in its answer to the worker's capabilities report, and the worker follows within a report (a minute).
The log has one line each time that answer changes:

```
[capabilities] the API takes documents layout(s) [1, 2]: new solves are published in layout 2
```

and a job's publish line names the layout it went up in (`published 1590 decision(s) as 247 blob(s), ... (layout 2, 8 uploader(s))`).

- **Either deploy order works.** A worker updated before the API hears no layouts and keeps writing layout 1. An API updated before the worker is sent layout 1 and reads it.
- **To go back to layout 1 without a deploy**, set `Solve__Spots__StreetFiles=false` on the App Service. New solves are then published a blob a document again; everything already published either way is still read.
- **An API rolled back to a build from before street files cannot read a solve published in layout 2** (it lists the solve and answers a 400 for every decision of it, "this solve's documents are missing" at its root). Set the switch to false first, so no more are made; the ones already made need the newer API.
- **A worker rolled back** is harmless: it publishes layout 1, and a street it reads on request for a layout-2 solve goes up a blob a document with its `block.json`, which the newer API still finds.
- A solve is never converted: it stays in the layout it was published in, later streets included.
- The API keeps the street files it has read lately in memory, up to `Solve__Spots__StreetCacheBytes` (64 MB unless set; `0` keeps none).

Not measured on this box or anywhere: the upload of a street file to real storage, which is what the change is for. The first layout-2 job's publish line is that measurement.

### A flop's turns, and a street that is asked for

Since 2026-12-26 a flop that is read a decision at a time (a Pot-Limit Omaha flop, or a flop of three or more players) publishes its most played TURN streets by itself, right after it is Done, instead of waiting for somebody to deal each card (`watcher/README.md`, "A flop's turns are published when it is solved").
The job's solve slot is held for it, for at most `HT_TURN_PREPUBLISH_SECONDS`, and the log has one line a job:

```
[turns] <job>: published 441 of 441 turn street(s) as 3675 blob(s), 1610687728 bytes, in 274.4s (4 reader(s) on 4 thread(s) each, whole ranges on); every turn is up
```

or, when a budget, a drain or a failed upload ended it, what stopped it and how many turns are left to be read when they are dealt.
That line is the first real measurement of what the uploads cost: about four and a half minutes (274 s) is what the default heads-up PLO flop's 441 turns took here with an in-memory store, and nothing has timed them against storage. At the half second an upload took on this box on 2026-12-26 they should come to about six and a half.

- **It only happens for a solve published a street a file** ("How a documents solve is laid out in storage" above). With `Solve__Spots__StreetFiles=false` on the App Service, or against an API from before street files, no turn is published ahead.
- **To turn it off on this box**: `HT_TURN_PREPUBLISH_STREETS=0` in `watcher\.env`, then restart the task. Every turn is then read when its card is dealt, as before. Turns already published stay and are read like any street.
- **Whole ranges are most of the bytes.** The default heads-up PLO flop's turns are 1.6 GB and 3,675 blobs a solve with them, 0.1 GB and 441 blobs with `HT_TURN_PREPUBLISH_RANGES=0`; without them a turn published ahead opens at once but cannot be searched by hand on `/solutions/plo`.
- **If the `[turns]` line keeps ending "stopped by the 600s budget"** on the default flop, the uploads are slower than assumed: raise `HT_TURN_PREPUBLISH_SECONDS`, or `HT_TURN_PREPUBLISH_READERS` (each reader uploads its own street), or turn the ranges off.
- **A drain does not wait for it.** `update.ps1`'s drain ends the run at the next street; the turns not up are read when dealt.
- **It should cost a solve in the other slot a few percent, no more.** The readers are pinned to the job's own slot (`HT_SLOT_AFFINITY`) and use four fifths of it: four readers on four threads each on a slot of twenty. Measured here, a solve in the other slot ran 2% to 5% slower while a flop's turns went up, which is what a second solve beside it costs. With the readers on all twenty CPUs it was a fifth slower: the virus scanner and the rest of what Windows does for the readers then had nowhere to run but the solving socket. So if solves slow down by a fifth whenever another job's `[turns]` line is pending, look for what filled the slot: `HT_TURN_PREPUBLISH_READERS` set by hand does not (more readers get fewer threads each), but slots that are not pinned do, since then neither are the readers.

A street that is still read on request (every river, and a turn past the budget) is served by a pool of `HT_NODEREQ_WORKERS` threads, off a queue that is asked every `HT_NODEREQ_POLL_SECS` when it is empty. `HT_NODEREQ_WORKERS=1` with `HT_NODEREQ_POLL_SECS=1` is the request thread exactly as it was before 2026-12-26. Each request's log line now says what it uploaded and how long the read took:

```
[plo] <job> flop X-X, turn card 2s, turn X-X, river card 7d, river (first to act): 10 decision(s) as 11 blob(s), <bytes> bytes, in <total>s (read <read>s, layout 2)
```

The difference between the two times is the upload. The one street timed so far, on the code from before this (2026-12-26, nine decisions, ten blobs), was 2.5 s on that line: 1.0 s of read and 1.5 s of upload, its ranges going up eight at a time. They go up together now, which should make it about a second.

A three-way flop's line reads `published 600 of 1519 turn street(s) as 600 blob(s), ... ; 919 left to be read when dealt`: its budget of streets is the turns behind its twelve most played flop lines.

An engine update changes solve results in the last decimals.
The worker records the engine build beside every board, so the first river request on a board solved by an older build re-solves it and republishes its flop and turns together, and a board never mixes two builds.

## Settings worth knowing (`watcher\.env`)

| Key | Default | Meaning |
|---|---|---|
| `WATCHER_ID` | hostname | Names this box's artifact store. Keep the same value if the machine is replaced |
| `HT_ARTIFACT_MAX_GB` | 200 | LRU budget for kept artifacts. A miss costs one re-solve, never a wrong answer |
| `HT_SOLVE_SLOTS` | 1 | Solves in parallel. Raise only with `HT_SLOT_AFFINITY`, after reading the bench |
| `HT_THREADS` | 0 | Threads per solve; 0 is every hardware thread |
| `HT_SLOT_AFFINITY` | unset | One CPU list per slot, `;` separated, for one solve per NUMA node |
| `HT_MEMORY_LIMIT_GB` | 24 | A tree whose estimate exceeds this fails fast with a readable message |
| `HT_ACCURACY_POT_PCT` | 0.2 | Accuracy target, percent of the pot. Same target the Pio watcher uses |
| `HT_NLHE_TURN_ACCURACY_POT_PCT` | 0.05 | The same for a hold'em tree that starts on the turn (from `/solver`). The page's default turn reaches it in about six seconds |
| `HT_NLHE_RIVER_ACCURACY_POT_PCT` | 0.02 | The same for a hold'em tree that starts on the river, which reaches it in under a second |
| `HT_NLHE_STREET_MAX_ITERATIONS` | 6000 | The iteration cap of those two. A flop's cap is sized for iterations of about a second each and would stop a turn short |
| `HT_NLHE_WHOLE_TREE_MAX_DECISIONS` | 20000 | A hold'em turn of at most this many decisions is published with every river at solve time and keeps no artifact; a larger one serves its rivers on demand, as a flop does |
| `HT_PLO_ACCURACY_POT_PCT` | 0.02 | The same for a Pot-Limit Omaha river. Tighter because it is cheap (about 20 s for the default spot) and because at 0.2% the frequencies are still a point or two from where they settle |
| `HT_PLO_TURN_ACCURACY_POT_PCT` | 0.1 | The same for a Pot-Limit Omaha turn, which is the expensive case: the default full-range turn takes about nine minutes to reach 0.1% on twenty threads, and 0.02% would be most of the time budget |
| `HT_PLO_FLOP_DEALS` | 1000000000 | The most sampled deals a Pot-Limit Omaha flop is solved to. A flop has no accuracy target (grading one exactly costs more than solving it); a billion deals is 33.8 minutes on one socket on the measured spot, which then sits at 6.4% of the pot against a floor of about 6% for its buckets, and 23 minutes on the page's default flop, which sits at 2.6% |
| `HT_PLO_FLOP_DEALS_PER_CELL` | 40 | The deals a flop is solved to, for each storage cell of its tree (a bucket's action at a decision; the engine's dry run prints the count). Forty is what the default flop gets from a billion, so that flop and larger ones run to the cap above and a smaller tree stops sooner at about the same accuracy: a pot-or-check flop at SPR 4 runs 137 million deals in 85 s. `0` solves every flop to the cap |
| `HT_PLO_FLOP_MIN_DEALS` | 20000000 | The fewest deals the rule above asks for, however small the tree (the cap still wins) |
| `HT_PLO_FLOP_MAX_SECONDS` | 2700 | The time budget of a PLO flop: it stops there if its deals are not done, and is published with how many it ran. The worker's kill ceiling for it is this plus 900 s |
| `HT_NLHE_MAX_SEATS` | 3 | The most players a hold'em flop may have on this worker. Two are the ordinary bundle path; three and more are solved on the sampled core and published as per-decision documents. Raise it only after a flop of that many seats has been measured on the box: the engine and the API already take up to nine, and this is what the site reads as the worker's limit. Four were measured on 2026-12-25 (the monorepo `CLAUDE.md`, "Four players"): the pages' four-player default runs all its deals in about twenty minutes. Five were not |
| `HT_PLO_MAX_SEATS` | 3 | The most players a Pot-Limit Omaha flop may have on this worker (a turn or a river is always heads-up). Three are solved like any PLO flop, to the multiway figures below. Raise it only after a flop of that many seats has been measured on the box: the engine deals up to six and the API takes six. Four were measured on 2026-12-25 (the monorepo `CLAUDE.md`, "Four players"). Five were not |
| `HT_MULTIWAY_DEALS` | 1500000000 | The most sampled deals a flop of three or more players is solved to, hold'em or Pot-Limit Omaha. Like a PLO flop it has no accuracy target |
| `HT_MULTIWAY_DEALS_PER_CELL` | 10 | The deals such a flop is solved to, for each storage cell of its tree. Ten is about what the time budget below gives the recorder's default three-way tree (one bet size and one raise a street, 143 million cells: 1.39 to 1.43 billion deals in 45 minutes on two runs), so that tree runs to about its budget and a smaller one stops sooner |
| `HT_MULTIWAY_MIN_DEALS` | 20000000 | The fewest deals the rule above asks for |
| `HT_MULTIWAY_MAX_SECONDS` | 2700 | The time budget of a multiway hold'em flop; it is published with the deals it ran. The kill ceiling is this plus 900 s |
| `HT_PLO_MEMORY_LIMIT_GB` | auto | The refusal threshold for a PLO tree, in place of `HT_MEMORY_LIMIT_GB`. A full-range turn is estimated at 77 GB on twenty threads and 123 GB on forty (the estimate grows with the thread count; the measured peak at twenty was 27 GB). Unset, it is three quarters of the machine's RAM divided by `HT_SOLVE_SLOTS`, never below `HT_MEMORY_LIMIT_GB` |
| `HT_PLO_RANGE_DECISIONS` | 60 | Decisions of a solved PLO tree published with the acting seat's whole range (`range.json.gz`, about 0.6 MB for a full range), which `/solutions/plo`'s typed hand search runs over: the ones nearest the root, and never a river of a tree that starts on the turn. `0` publishes none, and the page then searches by the listed hand types only |
| `HT_SPOT_WORKERS` | 8 | `engine spot` processes run at once while a solved PLO tree is read back for publishing. Eight read the default turn's 1,590 decisions in about two minutes. Also the threads one `engine spot --street` process answers a street's documents on |
| `HT_TURN_PREPUBLISH_STREETS` | 600 | The most TURN streets (a flop line and a card each) a flop solve publishes by itself once it is Done, the ones behind its most played flop lines first ("A flop's turns, and a street that is asked for" above). The page's default heads-up PLO flop has 441, a default three-way flop of either game 1,519. `0` publishes none: every turn is then read when its card is dealt, as before |
| `HT_TURN_PREPUBLISH_SECONDS` | 600 | The most seconds spent on them, after Done, during which the job's solve slot takes no other job. A ceiling: the run ends as soon as its streets are up. `0` publishes none |
| `HT_TURN_PREPUBLISH_RANGES` | 1 | Whether a Pot-Limit Omaha turn published that way carries the whole ranges a turn read on request does, which `/solutions/plo`'s typed hand search and column sort run over. On, the default flop's 441 turns are 3,675 blobs and 1.6 GB; `0`, 441 blobs and 0.1 GB, and such a turn answers a typed search with "only the hand types in the list can be searched here". A hold'em turn's ranges are its strategy and are always published |
| `HT_TURN_PREPUBLISH_READERS` | auto | Turn streets read at once while they are published. Unset or `0`, one to every five threads of the slot: four on a slot of twenty, which is where more stopped paying on this box. Each reader gets a share of the slot's threads that leaves a fifth of them free (four each on twenty), so setting this higher gives each reader fewer threads, not the slot more work |
| `HT_NODEREQ_POLL_SECS` | 0.25 | How long the request thread sleeps after finding its queue empty. A Storage Queue has no long poll, so this is how long a request for a street can sit before the worker sees it (half of it on average), and one receive call for each interval the queue is empty. It was a fixed second until 2026-12-26 |
| `HT_NODEREQ_WORKERS` | 4 | Requests served at once. One thread took them one at a time until 2026-12-26, so a street waited behind whatever was being read. Two requests for one heads-up hold'em board still take turns |
| `HT_CAPABILITIES_REPORT_SECS` | 60 | How often the worker re-sends what it can solve to the API. Also its liveness signal for `/solver`, so keep it well under the API's 300 s staleness window. The answer to each report is where the worker learns which storage layout the API takes for a documents solve ("How a documents solve is laid out in storage" above), so it is also how soon a change there is followed |
| `HT_UPLOAD_WORKERS` | 8 | Uploads at once while a solve is published. An upload is a few round trips whatever its size, so the time follows the number of blobs: a document each in layout 1 (6,752 for an exact turn, 273 s at eight), a street each in layout 2 |
| `HT_SOLVE_TIMEOUT_SECS` | 1800 | Ceiling on one solve. A solve that has not reached the accuracy target by then is still published, marked: its manifest carries `engine.converged: false` and the accuracy it reached, and the viewer shows "Stopped early" with that number on the board. Only a solve that never measured its accuracy at all fails the job |

`watcher\.env.example` documents every key.

## When something is wrong

| Symptom | Look at |
|---|---|
| Jobs sit at "Queued" | Is the task running? Does the log show claim polls? A 404 on the claim means the API is older than the worker |
| A job fails with a memory message | The tree is bigger than `HT_MEMORY_LIMIT_GB` allows. Raise it if the box has the RAM |
| Boards show "Stopped early" | The log's `not converged:` lines say how far each got. The solve ran out of `HT_SOLVE_TIMEOUT_SECS` before reaching `HT_ACCURACY_POT_PCT`; raise the timeout if the gap is small, and read the bench if it is not |
| River clicks spin | The log's node-request lines. "resolving" means the artifact was evicted and is being re-solved, which takes one solve |
| A Pot-Limit Omaha job fails | The job's error is on the `/solver` row. A range the engine cannot parse and a tree over the memory limit both come from `engine dry-run`, in its words; "fewer bet sizes or raises" is the cap on how many decisions one PLO solve may publish; "the engine needs updating" is an `engine.exe` without the `spot` command |
| `/solver` says "Solver unavailable" | The reason is on the page. The log's `engine capabilities` line at startup and any `[capabilities]` lines after it; see "What the `/solver` page knows about this box" |
| The task will not stay up | `logs\ht_solve_watcher.log`, then run `.venv-ht\Scripts\python.exe -u ht_solve_watcher.py` from `C:\HoldemTools\watcher` in a console to see the error directly |
| Disk filling | `HT_ARTIFACT_MAX_GB` is the cap for `artifacts\`; `work\` is per-job scratch and is emptied after each job |

Rolling back to Pio is the App Service switch above; nothing has to change on this box.
