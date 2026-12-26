"""Headless htsolver worker for the SolveJobs queue.

The htsolver twin of watch_adls_and_run_pio_headless.py, with no GUI at all:
it claims jobs the API routed to htsolver (`POST /api/solvejobs/claim/htsolver`),
solves each gametree's engine tree with engine.exe, and publishes the same
schema-4 manifest and street bundles the Pio watcher does, through the same
builders (extraction.py, via ht_bundles.py and publish.py). Rivers are served
on demand from the artifact it keeps locally, off a Storage Queue of its own.

It imports nothing from pywinauto, pyperclip, pyosolver or the Pio watcher
(tests/test_ht_import_set.py pins that), and needs only requirements-ht.txt.

Per job (one solve slot):
  claim -> download the gametree blob -> compose the solve config
  -> engine dry-run (a refusal, e.g. the memory estimate, fails the job)
  -> Solving: engine solve, heartbeating
  -> Extracting: dump the flop, publish it + the manifest, send the index
     entry on a heartbeat so the board lists early
  -> dump flop + turns, Uploading: publish the turns
  -> solve.json beside the manifest (what a pinned re-solve needs)
  -> Done with {stacks, node_name, board} and the final index entry.

The worker never writes piosolutions-index.json (the Pio watcher's): the API
owns enginesolutions-index.json and upserts whatever entry a report carries.

A Pot-Limit Omaha job (engine tree `game: "plo"`, a river or a turn) takes
the same claim and the same stages and publishes something else: no bundles,
no manifest, no index entry and no kept artifact, but `engine spot`'s documents
for every decision of the tree, under plosolutions/{job id}/ (plo_spots.py).
A turn's rivers are read once for each of the 48 cards, so whichever card the
page deals is already there. The API serves those to the job's owner on /plo.

A PLO FLOP is solved on the sampled core (pinned hero, external sampling,
`monker_plo` hand buckets) to a number of deals, and only its flop decisions
are published with it: its turns and rivers are a million decisions. The
artifact is kept here under the LRU budget and uploaded beside the documents,
and a turn or a river is published when somebody first deals its card, off
the same queue as hold'em's rivers (a `{"kind": "plo"}` message).

Its TURNS do not wait for that (2026-12-26): once the job is Done, and still
in its slot, the worker publishes turn streets itself - the ones behind the
flop lines the solve plays most first (plo_spots.turn_streets), each exactly
as a requested one is, until all are up or a budget of streets or seconds is
spent (HT_TURN_PREPUBLISH_STREETS, HT_TURN_PREPUBLISH_SECONDS). What is left,
and every river, is still read when its card is dealt. The same holds for a
hold'em flop of three or more seats, which is published the same way. Only a
solve laid out a street a file does this: in the older layout a street is
dozens of uploads.

Those documents go up a street a file (plo_spots.py, layout 2) once the API
has said it reads street files, which it does in its answer to the
capabilities report below (`spotLayouts`). Until it has - an API from before
them, or a report that has not been answered yet - a solve is published a
document a blob, as it always was. A solve stays in the layout it was
published in: a street of it read on request is written the same way.

Node requests (rivers, and the streets of a documents solve): a thread
receives from the `HT_NODEREQ_QUEUE_NAME` queue and hands each message to a
small pool (HT_NODEREQ_WORKERS), so a street does not wait behind another
solve's. A Storage Queue has no long poll: an empty queue is asked again
after HT_NODEREQ_POLL_SECS, which is how long a request can sit unseen. A
held artifact is dumped for the one street; an evicted one is re-solved first,
PINNED to the recorded iteration count (the solve is deterministic at a fixed
count), in a solve slot so two solves never share one. If the engine build
moved since the board was published, flop and turns are republished and every
earlier river entry is dropped, so a board never mixes two engines' output.

Capabilities: at startup the worker asks its engine what it can solve (`engine
capabilities`) and reports that document to the API, together with the limits
of this pipeline (PIPELINE_LIMITS), and repeats the report every
`HT_CAPABILITIES_REPORT_SECS` so the API knows the worker is still there. The
/solver page builds its controls from the API's reading of it. An API that
predates the route answers 404, which is logged and changes nothing here.

Drain: while `HT_DRAIN_FILE` exists the slots stop claiming and the request
thread stops receiving; once in-flight work is finished the process logs
"drained" and exits 0. A flop's turns being published ahead stop at the next
street, and the rest stay on demand. A stale drain file is deleted at startup.

Env: see watcher/.env.example (the "htsolver SolveJobs worker" section).
"""

from __future__ import annotations

import collections
import contextlib
import copy
import io
import itertools
import json
import logging
import math
import os
import re
import shutil
import socket
import sys
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from logging.handlers import RotatingFileHandler
from typing import Any, Callable, Dict, Iterator, List, Mapping, Optional, Tuple

WATCHER_DIR = os.path.dirname(os.path.abspath(__file__))
if WATCHER_DIR not in sys.path:
    sys.path.insert(0, WATCHER_DIR)

from adls_store import (  # noqa: E402
    board_base_path,
    download_json,
    download_manifest,
    upload_json,
    upload_manifest,
    upload_street_bundle,
)
from artifact_registry import ArtifactRegistry  # noqa: E402
from engine_proc import (  # noqa: E402
    ChildResult,
    engine_error_line,
    parse_progress_line,
    parse_slot_affinity,
    pin_current_thread,
    run_pinned,
    run_streamed,
)
from extraction import (  # noqa: E402
    CARD_SEG_RE,
    build_board_context,
    build_street_bundle,
    context_from_manifest,
    node_id_to_suffix,
    parse_gametree_path,
    sanitize_float,
    street_entry,
)
import ht_bundles  # noqa: E402
from ht_bundles import (  # noqa: E402
    CANONICAL_HANDS,
    board_from_tree,
    deal_seeds,
    engine_block,
    extract_from_dump,
    load_street,
    parse_gametree_blob,
)
import plo_spots  # noqa: E402
import range_presets  # noqa: E402
from publish import BoardPublisher  # noqa: E402

BASE_PREFIX = "gametrees"
SOLVER = "htsolver"
# The colon id of a tree's root, and so the seed of a board's root street.
ROOT_SEED = "r:0"
# A queue message dequeued this many times without being deleted is parked on
# the poison queue instead of being retried forever (as the Pio watcher does).
QUEUE_MAX_DEQUEUE = 5
# How long the request thread sleeps after finding the queue empty. A Storage
# Queue has no long poll, so this is how long a request can sit unseen: a
# message waits half of it on average and all of it at worst
# (HT_NODEREQ_POLL_SECS; it was a second until 2026-12-26).
NODEREQ_POLL_SECS = 0.25
# Requests served at once (HT_NODEREQ_WORKERS). One thread took them one at a
# time until 2026-12-26, so a street waited behind whatever was being read.
NODEREQ_WORKERS = 4
# The least time between two progress reports for one job (ProgressReporter).
PROGRESS_REPORT_MIN_SECS = 5.0

# What THIS PIPELINE can carry, whatever the engine can solve. The engine
# solves more than this queue publishes (a hold'em turn of three players, for
# one), and the difference has to be said by the layer
# that owns it. It is stated here once: `pipeline_refusal` enforces it on
# every job, and `capabilities_report` sends it to the API beside the engine's
# own document, so the page that offers a solve and the worker that would
# refuse it read the same table.
PIPELINE_LIMITS: Dict[str, Any] = {
    "schema": 1,
    # The core compose_solve_config asks for (it names no algorithm.family,
    # which is the vectorized one); tests/test_solve_config.py pins the two.
    "cores": ["vectorized"],
    "games": {
        "allowed": ["nlhe", "plo"],
        "reason": "This queue's worker builds and publishes No-Limit Hold'em and "
                  "Pot-Limit Omaha trees only.",
    },
    "players": {
        "allowed": [2],
        "reason": "Solutions are published as schema-4 street bundles, which are keyed "
                  "OOP / IP, so this queue carries heads-up trees only.",
    },
    # A heads-up hold'em tree starts on any of the three (2026-12-25): the
    # board it is published as has that street as its root (`_solve_and_publish`).
    # An API from before that reads this list for hold'em and still refuses a
    # turn or a river itself, so the two deploy in either order.
    "starting_streets": {
        "allowed": ["flop", "turn", "river"],
        "reason": "The worker publishes a hold'em board from the street its tree starts on, "
                  "which has to be the flop, the turn or the river.",
    },
    # A game whose limits differ from the two above states its own here, and
    # `limits_for` reads them. The two above stay No-Limit Hold'em's so that an
    # API from before this key (which ignores it) keeps reading what it read.
    "per_game": {
        # Hold'em past two seats (2026-12-10): a flop of three or more is
        # solved on the sampled core and published as per-decision documents,
        # the way a Pot-Limit Omaha flop is, so the game runs both cores and
        # takes more seats than the table's top level says. The seat list
        # here is the default ceiling's; `pipeline_limits` writes the one the
        # worker is set to (HT_NLHE_MAX_SEATS). An API from before this entry
        # reads the top level for hold'em's seats and still takes two only.
        "nlhe": {
            "players": {
                "allowed": [2, 3],
                "reason": "This queue carries a hold'em flop heads-up as street bundles and with "
                          "more seats as per-decision documents, up to the seat count this worker "
                          "has been measured at.",
            },
            "cores": ["vectorized", "sampled"],
        },
        # Pot-Limit Omaha past two seats (2026-12-10) is a flop on the
        # sampled core, as hold'em's is; a turn or a river stays heads-up
        # (`pipeline_refusal` says so, since a seat count and a street are
        # two lists here). The seat list is the default ceiling's;
        # `pipeline_limits` writes the worker's own (HT_PLO_MAX_SEATS).
        "plo": {
            "players": {
                "allowed": [2, 3],
                "reason": "This queue carries a Pot-Limit Omaha tree heads-up, and a flop with "
                          "more seats up to the seat count this worker has been measured at.",
            },
            "starting_streets": {
                "allowed": ["flop", "turn", "river"],
                "reason": "The worker publishes a Pot-Limit Omaha river or turn whole when it is "
                          "solved, and a flop's flop when it is solved and each later street "
                          "when its card is first dealt.",
            },
            # The cores a PLO tree is solved on here: a turn or a river on the
            # vectorized one, a flop on the sampled one (the engine has no
            # other way to solve one). An API from before this key reads the
            # top-level list, and so does not offer a PLO flop.
            "cores": ["vectorized", "sampled"],
        },
    },
    # The games whose jobs may name a range preset in place of a range
    # (range_presets.py). Additive: an API from before the key ignores it, and
    # an API that knows it takes a preset upload only once this is reported -
    # a worker from before presets would fail such a job on a tree with no
    # range in it, rather than refuse it by name.
    "range_presets": {
        "games": ["plo"],
        "reason": "A range preset is a Pot-Limit Omaha range: a hold'em range travels in the "
                  "upload whole.",
    },
}
# How a PLO flop is solved: the sampled core as engine/docs/plo-plan.md
# measured it. The lane count is fixed, not the slot's thread count, because
# the lanes decide which deals fold together: the same deals give the same
# strategy at any thread count only for the same lanes.
# `row_ev` keeps, beside each bucket's strategy, the mean value of each of its
# actions over the deals that reached it: the EVs `engine spot` then prints
# for a flop, which has no exact per-hand EV pass it could afford (about one
# percent of the deal rate; an engine from before the key ignores it and
# publishes a flop without EVs, as it did).
PLO_FLOP_SAMPLED: Dict[str, Any] = {
    "hero": "pinned",
    "update": "external",
    "batch": 4096,
    "lanes": 20,
    "seed": 1,
    "abstraction": {"preset": "monker_plo"},
    "row_ev": True,
}
# The engine prints a line (`iter N`) every this many deals of a sampled solve.
PLO_FLOP_PRINT_EVERY = 25_000_000
# A flop's deals follow its size (Settings.plo_flop_deals_for): this many for
# each storage cell (a bucket's action at a decision, which is what the deals
# have to fill), never fewer than the floor, never more than HT_PLO_FLOP_DEALS.
# Forty is what the page's default flop gets from a billion (27.3M cells), and
# deals per cell is the measure on which two trees eight times apart in size
# agree: the default flop is 4.7% of the pot at 4.5 a cell, 3.6% at 9 and 2.6%
# at 36; a pot-or-check flop of 3.4M cells is 5.6% at 4.8, 4.0% at 9.6, 3.0%
# at 19 and 2.4% at 38 (engine/docs/plo-plan.md, "EVs for a sampled flop").
# So a small tree stops where a large one would at the same accuracy, minutes
# sooner, and a tree the size of the default one or larger runs as before.
PLO_FLOP_DEALS_PER_CELL = 40.0
PLO_FLOP_MIN_DEALS = 20_000_000
# A flop tree with more decisions than this is refused before it is solved:
# its artifact and its memory grow with the count (the measured spot, two
# sizes a street and a raise, is 1.07 million).
MAX_PLO_FLOP_DECISIONS = 5_000_000
_STREET_OF_BOARD_CARDS = {3: "flop", 4: "turn", 5: "river"}
PLO = "plo"
NLHE = "nlhe"
# A hold'em flop of this many seats or more is a MULTIWAY one: solved on the
# sampled core and published as per-decision documents. Two seats stay on the
# exact core and the schema-4 path, untouched.
MULTIWAY_MIN_SEATS = 3
# How a multiway hold'em flop is solved: the sampled core's product path for
# three seats and more (engine/CLAUDE.md, M8g) - a pinned hero, external
# sampling, a row a hand on the flop, MonkerSolver's bucket layout after it
# (30 strength levels by 4 tiers on the turn, 30 on the river) and a row EV a
# row. The flop is per hand because that is nearly free and is most of what a
# finer layout buys: a hold'em range is at most 1,326 hands and the flop is a
# few dozen decisions, so it adds 0.02% to the cells, and at the deals this
# worker runs it takes the recorder's default three-way tree from 4.3% of the
# pot exploitable to 3.0% (engine/docs/roadmap.md, M8g, 2026-12-10; finer
# turn and river buckets bought a tenth of a point more for 2.4 to 8 times
# the memory). Runouts that are
# the same up to a relabeling of suits share their storage (a two-tone flop
# has 27M cells where a rainbow one has 45M): exact for ranges that treat
# those suits alike, and the engine shares nothing where a range does not.
# The lane count is fixed for the reason a PLO flop's is.
NLHE_MULTIWAY_SAMPLED: Dict[str, Any] = {
    "hero": "pinned",
    "update": "external",
    "batch": 4096,
    "lanes": 20,
    "seed": 1,
    "abstraction": {"preset": "monker", "flop": 0, "board_isomorphism": True},
    "row_ev": True,
}
# The deals a multiway flop is solved to follow its storage cells, as a PLO
# flop's do, between a floor and HT_MULTIWAY_DEALS.
MULTIWAY_DEALS_PER_CELL = 10.0
MULTIWAY_MIN_DEALS = 20_000_000
# A multiway flop with more decisions than this is refused before it is
# solved: past it the deals a cell inside the time budget are too few to
# publish (three seats, one size and one raise a street is 2.1 million).
MAX_MULTIWAY_DECISIONS = 4_000_000
# The most seats the engine deals a Pot-Limit Omaha flop to (its kMaxPloSeats).
PLO_ENGINE_MAX_SEATS = 6
# Why a Pot-Limit Omaha tree of three or more seats on a later street is not carried.
PLO_MULTIWAY_STREET_REASON = ("This queue carries a Pot-Limit Omaha tree of three or more players "
                              "from the flop only; a turn or a river is heads-up.")
# The same for hold'em: three seats and more are the sampled core's flop,
# published a street at a time as documents, and have no later start.
NLHE_MULTIWAY_STREET_REASON = ("This queue carries a hold'em tree of three or more players from the "
                               "flop only; a turn or a river is heads-up.")
# A heads-up hold'em tree that starts on the turn publishes EVERY river when
# it is solved, as a flop publishes every turn, unless it is too big to: past
# this many decisions (the artifact's own count, the turn's and every river's)
# the rivers are served on demand, exactly as a flop's are. The page's default
# turn is 1,350; `HT_NLHE_WHOLE_TREE_MAX_DECISIONS` moves the line.
NLHE_WHOLE_TREE_MAX_DECISIONS = 20_000
# River seeds handed to one `dump-streets` call when a turn is published whole:
# one line's 48 cards. It bounds a command line (Windows stops at about 32,000
# characters) and how many streets are held in memory between two uploads.
DEAL_SEED_BATCH = 48
# Games the engine has no suit isomorphism for: it refuses the key set true.
_NO_ISOMORPHISM = frozenset({PLO})
# A flop's turns published when it is solved (Worker._prepublish_turns): the
# most streets, and the most seconds spent on them after the job is Done and
# before its slot takes another. Measured 2026-12-26 on the pages' default
# flops (watcher/README.md, "A flop's turns, published when it is solved"):
# the heads-up Pot-Limit Omaha flop has 441 turn streets (nine flop lines
# that deal a turn, 49 cards each) and a three-way flop of either game 1,519
# (31 lines). So 600 is every turn of the first and, of a three-way flop, the
# turns behind its twelve most played lines, which on the solves measured is
# 95% of the times a turn is reached. The seconds are a ceiling, not the
# cost: all 441 were read and packed in about four minutes with their whole
# ranges, and the uploads, which nothing here could measure, come on top
# (about two minutes more, at the half second an upload took on the live
# worker that day).
TURN_PREPUBLISH_STREETS = 600
TURN_PREPUBLISH_SECONDS = 600.0
# The slot's threads a turn reader is counted as when the readers are sized
# to the slot (Settings.turn_readers_for_slot): one `engine spot --street`
# process and this process's gzip of what it wrote. On a quiet twenty-thread
# slot four readers published the default Pot-Limit Omaha flop's turns in
# 232 s and six in 212 s (two took 354 s, beside another solve), each on
# eight threads then, so a reader to five threads is where more stopped
# paying. One thread in five is also what the readers leave free
# (Settings.turn_reader_threads_for_slot): four readers on four threads each
# take 274 s, and a solve in the other slot no longer pays for them.
TURN_READER_THREADS = 5
# Read failures in a row that end a prepublication: a street the engine
# cannot read is skipped (it is asked for again when its card is dealt, and
# answered then), but several in a row are the artifact or the engine.
TURN_PREPUBLISH_MAX_FAILURES = 3
# How many published streets this process remembers it put up, so that a
# street it has already published is not looked up in storage again, and how
# many flop solves' solve.json it keeps (every street of a solve reads it).
STREETS_REMEMBERED = 20_000
SOLVES_REMEMBERED = 200
# The most uploads at once for ONE street (Worker._street_uploads). A street's
# whole ranges go up together and then its file, and HT_UPLOAD_WORKERS (eight)
# made that three waits for a Pot-Limit Omaha street of nine or more
# decisions: eight ranges, the rest, the file. The live worker's first
# street-file uploads (2026-12-26) were about half a second a wait whatever
# the blobs' size - eleven ranges and a file in 1.5 s, nine and a file in 1.5 s.
STREET_UPLOADS_AT_ONCE = 32


def street_of(engine_tree: Mapping[str, Any]) -> Optional[str]:
    """The street a tree starts on, read off its board ("Ah Kd 7c 4s")."""
    return _STREET_OF_BOARD_CARDS.get(len(str(engine_tree.get("board") or "").split()))


def physical_memory_gb() -> Optional[float]:
    """This machine's physical memory, or None when it cannot be read."""
    try:
        if os.name == "nt":
            import ctypes

            class _Status(ctypes.Structure):
                _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                            ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                            ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                            ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                            ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]

            status = _Status()
            status.dwLength = ctypes.sizeof(_Status)
            if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
                return None
            total = int(status.ullTotalPhys)
        else:
            total = int(os.sysconf("SC_PAGE_SIZE")) * int(os.sysconf("SC_PHYS_PAGES"))
    except Exception:  # noqa: BLE001 - an unreadable machine keeps the plain limit
        return None
    return total / float(2 ** 30) if total > 0 else None


def auto_plo_memory_limit_gb(memory_limit_gb: float, solve_slots: int,
                             physical_gb: Optional[float]) -> float:
    """The memory limit a Pot-Limit Omaha solve gets when none is set: three
    quarters of the machine shared between the slots, and never less than the
    plain limit. The engine refuses a solve whose ESTIMATE is over the limit,
    and its estimate for a full-range turn is 89 GB where the solve commits
    34 (engine/docs/plo-plan.md), so the hold'em limit would refuse a solve
    this machine runs comfortably. Pure."""
    if not physical_gb or physical_gb <= 0:
        return memory_limit_gb
    return max(memory_limit_gb, math.floor(0.75 * physical_gb / max(1, solve_slots)))


def cores_for(game: str) -> List[str]:
    """The engine cores this pipeline solves a game on: its own `cores` under
    `per_game` where it has them, the table's top-level list otherwise."""
    return list((PIPELINE_LIMITS["per_game"].get(game) or {}).get("cores") or PIPELINE_LIMITS["cores"])


def limits_for(game: str, table: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """One game's seat-count and starting-street limits: its own entry under
    `per_game` where it has one, the table's top level otherwise. `table` is
    PIPELINE_LIMITS or a worker's own reading of it (`pipeline_limits`)."""
    table = PIPELINE_LIMITS if table is None else table
    own = table["per_game"].get(game) or {}
    return {key: own.get(key) or table[key] for key in ("players", "starting_streets")}


def pipeline_limits(nlhe_max_seats: int, plo_max_seats: int = 3) -> Dict[str, Any]:
    """PIPELINE_LIMITS as one worker carries it: the table, with each game's
    seat counts running up to the worker's own ceiling (HT_NLHE_MAX_SEATS,
    HT_PLO_MAX_SEATS; never below heads-up, never above what the engine
    deals: nine for hold'em, six for Pot-Limit Omaha)."""
    table = copy.deepcopy(PIPELINE_LIMITS)
    top = max(2, min(9, int(nlhe_max_seats)))
    table["per_game"][NLHE]["players"]["allowed"] = list(range(2, top + 1))
    top = max(2, min(PLO_ENGINE_MAX_SEATS, int(plo_max_seats)))
    table["per_game"][PLO]["players"]["allowed"] = list(range(2, top + 1))
    return table


def seats_of(engine_tree: Mapping[str, Any]) -> int:
    players = engine_tree.get("players")
    return len(players) if isinstance(players, list) else 0


def is_multiway(engine_tree: Mapping[str, Any]) -> bool:
    """A hold'em tree of three or more seats: the sampled core and the
    document path, where heads-up is the exact core and street bundles."""
    return (engine_tree.get("game") or NLHE) == NLHE and seats_of(engine_tree) >= MULTIWAY_MIN_SEATS


def is_multiway_plo(engine_tree: Mapping[str, Any]) -> bool:
    """A Pot-Limit Omaha tree of three or more seats. Every PLO solve is
    documents already; what the seats change is how long it is solved for
    (the multiway figures) and that `engine spot` has to read them."""
    return engine_tree.get("game") == PLO and seats_of(engine_tree) >= MULTIWAY_MIN_SEATS


def spot_seats(engine_doc: Optional[Mapping[str, Any]]) -> List[int]:
    """The seat counts this engine's `spot` reads, from its capabilities
    document: `spot.seats`, or two for a build from before the key."""
    spot = (engine_doc or {}).get("spot") if isinstance(engine_doc, Mapping) else None
    seats = spot.get("seats") if isinstance(spot, Mapping) else None
    if isinstance(seats, list) and all(isinstance(n, int) and not isinstance(n, bool) for n in seats):
        return list(seats)
    return [2]


def log(msg: str) -> None:
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}", flush=True)


class JobFailed(Exception):
    """A job that cannot succeed; the message is what the user sees."""


# =========================
# Settings
# =========================
def _env_float(env: Mapping[str, str], name: str, default: float) -> float:
    raw = (env.get(name) or "").strip()
    return float(raw) if raw else default


def _env_int(env: Mapping[str, str], name: str, default: int) -> int:
    raw = (env.get(name) or "").strip()
    return int(raw) if raw else default


def _env_flag(env: Mapping[str, str], name: str, default: bool) -> bool:
    """A switch: 0 / false / no / off turn it off, anything else set turns it
    on, and unset is the default."""
    raw = (env.get(name) or "").strip().lower()
    return default if not raw else raw not in ("0", "false", "no", "off")


@dataclass
class Settings:
    engine_exe: str
    artifact_dir: str
    work_dir: str
    watcher_id: str = "ht-worker"
    artifact_max_gb: float = 200.0
    solve_slots: int = 1
    threads: int = 0
    slot_affinity: List[Optional[List[int]]] = field(default_factory=list)
    memory_limit_gb: float = 24.0
    accuracy_pot_pct: float = 0.2
    # A PLO river is solved further than a hold'em flop because it can be: it
    # takes seconds, and at 0.2% its frequencies are still a point or two from
    # where they settle (measured against MonkerSolver, engine/docs/plo-plan.md).
    plo_accuracy_pot_pct: float = 0.02
    # A PLO turn is the opposite case: a full-range one takes nine minutes to
    # reach 0.1% and twenty-five to reach 0.02% on twenty threads, and the
    # second figure is the whole time budget.
    plo_turn_accuracy_pot_pct: float = 0.1
    # 0 = the plain limit. from_env sizes it from the machine instead
    # (auto_plo_memory_limit_gb) unless HT_PLO_MEMORY_LIMIT_GB names one.
    plo_memory_limit_gb: float = 0.0
    # `engine spot` processes run at once while a PLO solve is read.
    spot_workers: int = 8
    # A flop's TURNS published when it is solved (plo_spots.turn_streets), in
    # order of how often the flop line behind each is played, until either
    # budget is spent: this many streets, or this many seconds of reading and
    # uploading them. What is left is read when its card is first dealt, as
    # every turn was until 2026-12-26. Either at 0 publishes none. Only for a
    # solve published a street a file (layout 2).
    turn_prepublish_streets: int = TURN_PREPUBLISH_STREETS
    turn_prepublish_seconds: float = TURN_PREPUBLISH_SECONDS
    # Whether a Pot-Limit Omaha turn published that way carries the whole
    # ranges a turn read on request does (plo_range_decisions), which the
    # page's typed search and column sort run over. Off, such a turn is a
    # tenth of the bytes and answers a search with `range_unpublished`.
    turn_prepublish_ranges: bool = True
    # Turn streets read at once while they are published ahead. 0 fills the
    # slot: a reader to every five of its threads, at least one.
    turn_prepublish_readers: int = 0
    # Decisions of one walk that also get the whole-range document the page's
    # hand search runs over (plo_spots.RANGE_REQUEST). 0 publishes none.
    plo_range_decisions: int = plo_spots.MAX_RANGE_DECISIONS
    # A PLO flop: the most deals it is solved to, and the wall-clock budget
    # that stops it sooner (a solve stopped by it is published, labelled with
    # the deals it reached). 1B deals is 34 minutes on one socket of M13001
    # for the measured spot (engine/docs/plo-plan.md).
    plo_flop_deals: int = 1_000_000_000
    plo_flop_max_seconds: float = 2700.0
    # ... and a smaller tree is solved to fewer: this many deals for each
    # storage cell it has, never fewer than the floor and never more than
    # plo_flop_deals (PLO_FLOP_DEALS_PER_CELL says where forty comes from).
    # 0 solves every flop to plo_flop_deals.
    plo_flop_deals_per_cell: float = PLO_FLOP_DEALS_PER_CELL
    plo_flop_min_deals: int = PLO_FLOP_MIN_DEALS
    # A hold'em flop of three or more seats: the most seats this worker takes
    # (three until four and more are measured on it), the most deals one is
    # solved to, the time budget that stops it sooner, and the deals a storage
    # cell below that cap.
    nlhe_max_seats: int = 3
    # The same ceiling for a Pot-Limit Omaha flop, which is solved to the
    # multiway figures below once it has a third seat.
    plo_max_seats: int = 3
    multiway_deals: int = 1_500_000_000
    multiway_max_seconds: float = 2700.0
    multiway_deals_per_cell: float = MULTIWAY_DEALS_PER_CELL
    multiway_min_deals: int = MULTIWAY_MIN_DEALS
    max_iterations: int = 2000
    # A heads-up hold'em tree that starts on the turn or the river is solved
    # further than a flop, because it can be: the page's default river reaches
    # the flop's 0.2% in 0.08 s and its default turn in 2.3 s. So a river goes
    # to 0.02% of the pot and a turn to 0.05% (seconds on the default tree,
    # under ninety on a turn of 17,000 decisions), under an iteration cap of
    # their own: 2000 was chosen for a flop's iterations of about a second
    # each, and stops these a little short of those targets.
    nlhe_turn_accuracy_pot_pct: float = 0.05
    nlhe_river_accuracy_pot_pct: float = 0.02
    nlhe_street_max_iterations: int = 6000
    # The most decisions a turn tree may have and still publish all its rivers
    # when it is solved (NLHE_WHOLE_TREE_MAX_DECISIONS).
    nlhe_whole_tree_max_decisions: int = NLHE_WHOLE_TREE_MAX_DECISIONS
    checkpoint_every: int = 25
    solve_timeout_secs: float = 1800.0
    claim_poll_secs: float = 5.0
    noderequest_queue_name: str = "noderequests-htsolver"
    # The request thread: how long it sleeps on an empty queue, and how many
    # requests are served at once.
    noderequest_poll_secs: float = NODEREQ_POLL_SECS
    noderequest_workers: int = NODEREQ_WORKERS
    upload_workers: int = 8
    log_dir: Optional[str] = None
    drain_file: str = ""
    capabilities_report_secs: float = 60.0

    def __post_init__(self) -> None:
        if not self.drain_file:
            self.drain_file = os.path.join(self.work_dir, "DRAIN")
        if self.solve_slots < 1:
            raise ValueError("HT_SOLVE_SLOTS must be at least 1")
        if self.slot_affinity and len(self.slot_affinity) != self.solve_slots:
            raise ValueError(
                f"HT_SLOT_AFFINITY names {len(self.slot_affinity)} CPU list(s) "
                f"for {self.solve_slots} slot(s)"
            )

    @classmethod
    def from_env(cls, env: Optional[Mapping[str, str]] = None) -> "Settings":
        env = os.environ if env is None else env
        work_dir = env.get("HT_WORK_DIR") or os.path.join(WATCHER_DIR, "ht_work")
        memory_limit_gb = _env_float(env, "HT_MEMORY_LIMIT_GB", 24.0)
        solve_slots = _env_int(env, "HT_SOLVE_SLOTS", 1)
        return cls(
            engine_exe=os.path.abspath(
                env.get("ENGINE_EXE") or os.path.join(WATCHER_DIR, "..", "engine", "build", "engine.exe")
            ),
            artifact_dir=env.get("HT_ARTIFACT_DIR") or os.path.join(WATCHER_DIR, "ht_artifacts"),
            work_dir=work_dir,
            watcher_id=env.get("WATCHER_ID") or socket.gethostname(),
            artifact_max_gb=_env_float(env, "HT_ARTIFACT_MAX_GB", 200.0),
            solve_slots=solve_slots,
            threads=_env_int(env, "HT_THREADS", 0),
            slot_affinity=parse_slot_affinity(env.get("HT_SLOT_AFFINITY")),
            memory_limit_gb=memory_limit_gb,
            accuracy_pot_pct=_env_float(env, "HT_ACCURACY_POT_PCT", 0.2),
            plo_accuracy_pot_pct=_env_float(env, "HT_PLO_ACCURACY_POT_PCT", 0.02),
            plo_turn_accuracy_pot_pct=_env_float(env, "HT_PLO_TURN_ACCURACY_POT_PCT", 0.1),
            plo_memory_limit_gb=(_env_float(env, "HT_PLO_MEMORY_LIMIT_GB", 0.0)
                                 or auto_plo_memory_limit_gb(memory_limit_gb, solve_slots,
                                                             physical_memory_gb())),
            spot_workers=_env_int(env, "HT_SPOT_WORKERS", 8),
            turn_prepublish_streets=max(0, _env_int(env, "HT_TURN_PREPUBLISH_STREETS", TURN_PREPUBLISH_STREETS)),
            turn_prepublish_seconds=max(0.0, _env_float(env, "HT_TURN_PREPUBLISH_SECONDS",
                                                       TURN_PREPUBLISH_SECONDS)),
            turn_prepublish_ranges=_env_flag(env, "HT_TURN_PREPUBLISH_RANGES", True),
            turn_prepublish_readers=max(0, _env_int(env, "HT_TURN_PREPUBLISH_READERS", 0)),
            plo_range_decisions=max(0, _env_int(env, "HT_PLO_RANGE_DECISIONS", plo_spots.MAX_RANGE_DECISIONS)),
            plo_flop_deals=_env_int(env, "HT_PLO_FLOP_DEALS", 1_000_000_000),
            plo_flop_deals_per_cell=_env_float(env, "HT_PLO_FLOP_DEALS_PER_CELL", PLO_FLOP_DEALS_PER_CELL),
            plo_flop_min_deals=_env_int(env, "HT_PLO_FLOP_MIN_DEALS", PLO_FLOP_MIN_DEALS),
            plo_flop_max_seconds=_env_float(env, "HT_PLO_FLOP_MAX_SECONDS", 2700.0),
            nlhe_max_seats=_env_int(env, "HT_NLHE_MAX_SEATS", 3),
            plo_max_seats=_env_int(env, "HT_PLO_MAX_SEATS", 3),
            multiway_deals=_env_int(env, "HT_MULTIWAY_DEALS", 1_500_000_000),
            multiway_max_seconds=_env_float(env, "HT_MULTIWAY_MAX_SECONDS", 2700.0),
            multiway_deals_per_cell=_env_float(env, "HT_MULTIWAY_DEALS_PER_CELL", MULTIWAY_DEALS_PER_CELL),
            multiway_min_deals=_env_int(env, "HT_MULTIWAY_MIN_DEALS", MULTIWAY_MIN_DEALS),
            max_iterations=_env_int(env, "HT_MAX_ITERATIONS", 2000),
            nlhe_turn_accuracy_pot_pct=_env_float(env, "HT_NLHE_TURN_ACCURACY_POT_PCT", 0.05),
            nlhe_river_accuracy_pot_pct=_env_float(env, "HT_NLHE_RIVER_ACCURACY_POT_PCT", 0.02),
            nlhe_street_max_iterations=_env_int(env, "HT_NLHE_STREET_MAX_ITERATIONS", 6000),
            nlhe_whole_tree_max_decisions=max(0, _env_int(
                env, "HT_NLHE_WHOLE_TREE_MAX_DECISIONS", NLHE_WHOLE_TREE_MAX_DECISIONS)),
            checkpoint_every=_env_int(env, "HT_CHECKPOINT_EVERY", 25),
            solve_timeout_secs=_env_float(env, "HT_SOLVE_TIMEOUT_SECS", 1800.0),
            claim_poll_secs=_env_float(env, "HT_CLAIM_POLL_SECS", 5.0),
            noderequest_queue_name=env.get("HT_NODEREQ_QUEUE_NAME") or "noderequests-htsolver",
            noderequest_poll_secs=max(0.05, _env_float(env, "HT_NODEREQ_POLL_SECS", NODEREQ_POLL_SECS)),
            noderequest_workers=max(1, _env_int(env, "HT_NODEREQ_WORKERS", NODEREQ_WORKERS)),
            upload_workers=_env_int(env, "HT_UPLOAD_WORKERS", 8),
            log_dir=env.get("HT_LOG_DIR") or None,
            drain_file=env.get("HT_DRAIN_FILE") or "",
            capabilities_report_secs=_env_float(env, "HT_CAPABILITIES_REPORT_SECS", 60.0),
        )

    def accuracy_for(self, game: Optional[str], street: Optional[str] = None) -> float:
        """The accuracy a solve of this game stops at, in percent of the pot.
        `street` is the one the tree starts on; no street is a hold'em flop
        or a PLO river."""
        if game != PLO:
            if street == "turn":
                return self.nlhe_turn_accuracy_pot_pct
            if street == "river":
                return self.nlhe_river_accuracy_pot_pct
            return self.accuracy_pot_pct
        return self.plo_turn_accuracy_pot_pct if street == "turn" else self.plo_accuracy_pot_pct

    def iterations_for(self, game: Optional[str], street: Optional[str] = None) -> int:
        """The most iterations an exact solve runs: a hold'em tree that starts
        after the flop has its own cap, since its iterations are a hundredth
        of a flop's and its target is tighter."""
        if game != PLO and street in ("turn", "river"):
            return self.nlhe_street_max_iterations
        return self.max_iterations

    def memory_limit_for(self, game: Optional[str]) -> float:
        """The memory limit the engine holds a solve of this game to."""
        if game == PLO and self.plo_memory_limit_gb > 0:
            return self.plo_memory_limit_gb
        return self.memory_limit_gb

    def plo_flop_deals_for(self, cells: Optional[int]) -> int:
        """The deals a PLO flop of `cells` storage cells is solved to: in
        proportion to its size, in whole batches, between the floor and
        plo_flop_deals. A tree whose size is not known gets plo_flop_deals."""
        return _deals_for(cells, cap=self.plo_flop_deals, per_cell=self.plo_flop_deals_per_cell,
                          floor=self.plo_flop_min_deals, batch=int(PLO_FLOP_SAMPLED["batch"]))

    def multiway_deals_for(self, cells: Optional[int]) -> int:
        """The same for a multiway hold'em flop, from its own figures."""
        return _deals_for(cells, cap=self.multiway_deals, per_cell=self.multiway_deals_per_cell,
                          floor=self.multiway_min_deals, batch=int(NLHE_MULTIWAY_SAMPLED["batch"]))

    def plo_flop_kill_secs(self) -> float:
        """The kill ceiling of a PLO flop solve: its budget, plus the setup,
        the sampled EV pass and the export that follow it."""
        return self.plo_flop_max_seconds + 900.0

    def multiway_kill_secs(self) -> float:
        return self.multiway_max_seconds + 900.0

    def limits(self) -> Dict[str, Any]:
        """The pipeline's limits as this worker carries them."""
        return pipeline_limits(self.nlhe_max_seats, self.plo_max_seats)

    def engine_max_seconds(self) -> float:
        """The engine's own time budget: the kill ceiling minus a margin to
        run the EV pass and write the artifact. A solve that runs out of time
        then ends cleanly, with metadata saying how far it got, and
        require_converged turns that into a readable failure; a kill would
        leave only "timed out"."""
        margin = min(300.0, 0.2 * self.solve_timeout_secs)
        return max(60.0, self.solve_timeout_secs - margin)

    def affinity_for_slot(self, slot: int) -> Optional[List[int]]:
        return self.slot_affinity[slot] if slot < len(self.slot_affinity) else None

    def threads_for_slot(self, slot: int) -> int:
        """HT_THREADS, or (when it is 0 = auto and the slot is pinned) the
        slot's CPU count: the engine's auto count is the whole machine."""
        cpus = self.affinity_for_slot(slot)
        if self.threads == 0 and cpus:
            return len(cpus)
        return self.threads

    def turn_readers_for_slot(self, slot: int) -> int:
        """Turn streets read at once while a flop's turns are published
        ahead: the setting, or as many as fill the slot - one to every
        TURN_READER_THREADS of its threads, which is four on a slot of
        twenty. A slot with no thread count of its own (HT_THREADS=0 and no
        pinning) shares the machine evenly."""
        if self.turn_prepublish_readers > 0:
            return self.turn_prepublish_readers
        return max(1, self._turn_slot_threads(slot) // TURN_READER_THREADS)

    def _turn_slot_threads(self, slot: int) -> int:
        """The threads a slot has for publishing a flop's turns: its own
        count, or an even share of the machine."""
        return self.threads_for_slot(slot) or max(1, (os.cpu_count() or 1) // max(1, self.solve_slots))

    def turn_reader_threads_for_slot(self, slot: int) -> int:
        """Threads EACH of those readers works on - its engine process, and
        the gzip of what that wrote: the slot's threads less one in every
        TURN_READER_THREADS, shared among the readers. Four readers on four
        threads each on a slot of twenty, so four of its CPUs stay free.

        The spare is the point. Publishing a street starts a process and
        writes and deletes tens of megabytes, and the machine's own
        housekeeping follows that work around (the virus scanner was one to
        two cores of it on the live box) pinned to nothing. With every CPU
        of the slot taken, that housekeeping ran on the OTHER slot's and a
        solve there lost a fifth of its deal rate; with a fifth left free it
        lost about two percent (monorepo CLAUDE.md, "A flop's turns are
        published when it is solved")."""
        threads = self._turn_slot_threads(slot)
        spare = max(1, threads // TURN_READER_THREADS) if threads > 1 else 0
        return max(1, (threads - spare) // max(1, self.turn_readers_for_slot(slot)))

    def prepublishes_turns(self) -> bool:
        """Whether a flop publishes any turn when it is solved."""
        return self.turn_prepublish_streets > 0 and self.turn_prepublish_seconds > 0

    @property
    def queue_visibility_secs(self) -> int:
        """A request may re-solve a whole board, so its message stays hidden
        for longer than the longest solve."""
        return int(self.solve_timeout_secs + 900)


def _deals_for(cells: Optional[int], *, cap: int, per_cell: float, floor: int, batch: int) -> int:
    """The deals a sampled flop of `cells` storage cells is solved to: in
    proportion to its size, in whole batches, between the floor and the cap.
    A tree whose size is not known, or a per-cell figure of 0, gets the cap."""
    cap = int(cap)
    if not cells or cells <= 0 or per_cell <= 0:
        return cap
    want = max(int(floor), math.ceil(cells * per_cell))
    return min(cap, -(-want // batch) * batch)


# =========================
# Solve config (pure)
# =========================
def compose_solve_config(
    engine_tree: Dict[str, Any],
    *,
    artifact_path: str,
    settings: Settings,
    threads: Optional[int] = None,
    stop_file: Optional[str] = None,
) -> Dict[str, Any]:
    """The full engine config for one job.

    The client describes WHAT the tree is (the tree block, copied verbatim);
    this worker owns HOW it is solved, so every solver knob below overrides
    anything a tree block might carry. Pure: no I/O.
    """
    cfg = copy.deepcopy(engine_tree)
    game = cfg.get("game") or "nlhe"
    if game == PLO and street_of(cfg) == "flop":
        return _compose_plo_flop_config(cfg, artifact_path=artifact_path, settings=settings,
                                        threads=threads, stop_file=stop_file)
    if is_multiway(cfg):
        return _compose_multiway_config(cfg, artifact_path=artifact_path, settings=settings,
                                        threads=threads, stop_file=stop_file)
    cfg["algorithm"] = {"update": "dcfr", "recalc": {"enabled": True}}
    if game in _NO_ISOMORPHISM:
        cfg.pop("isomorphism", None)
    else:
        cfg["isomorphism"] = True
    cfg["qre"] = {"mode": "nash"}
    budget: Dict[str, Any] = {
        "iterations": settings.iterations_for(game, street_of(cfg)),
        "target_exploitable_pct": settings.accuracy_for(game, street_of(cfg)),
        "checkpoint_every": settings.checkpoint_every,
        "max_seconds": settings.engine_max_seconds(),
    }
    if stop_file:
        budget["stop_file"] = stop_file.replace("\\", "/")
    cfg["budget"] = budget
    cfg["memory_limit_gb"] = settings.memory_limit_for(game)
    cfg["threads"] = settings.threads if threads is None else threads
    cfg["output"] = {
        "path": artifact_path.replace("\\", "/"),
        "strategy_quantize_u8": False,
        "ev_float32": True,
        "rollups_169": False,
    }
    return cfg


def _compose_plo_flop_config(cfg: Dict[str, Any], *, artifact_path: str, settings: "Settings",
                             threads: Optional[int], stop_file: Optional[str]) -> Dict[str, Any]:
    """A PLO flop's config: the sampled core, solved to a number of deals with
    no accuracy target (its exact best response costs as long as the solve,
    so it is not run per job; past two seats there is none), exported per
    bucket. Three or more seats are the same solve on a tree several times
    the size, so they take the multiway figures hold'em's do."""
    multiway = is_multiway_plo(cfg)
    cfg.pop("isomorphism", None)
    cfg["algorithm"] = {"family": "sampled", "sampled": copy.deepcopy(PLO_FLOP_SAMPLED)}
    budget: Dict[str, Any] = {
        "iterations": int(settings.multiway_deals if multiway else settings.plo_flop_deals),
        "checkpoint_every": PLO_FLOP_PRINT_EVERY,
        "best_response": False,
        "max_seconds": float(settings.multiway_max_seconds if multiway else settings.plo_flop_max_seconds),
    }
    if stop_file:
        budget["stop_file"] = stop_file.replace("\\", "/")
    cfg["budget"] = budget
    cfg["memory_limit_gb"] = settings.memory_limit_for(PLO)
    cfg["threads"] = settings.threads if threads is None else threads
    cfg["output"] = {"path": artifact_path.replace("\\", "/"), "export": "bucketed"}
    return cfg


def _compose_multiway_config(cfg: Dict[str, Any], *, artifact_path: str, settings: "Settings",
                             threads: Optional[int], stop_file: Optional[str]) -> Dict[str, Any]:
    """A hold'em flop of three or more seats: the sampled core, solved to a
    number of deals with no accuracy target, exported per bucket. Past three
    seats there is no exact best response to stop on at all, and at three it
    costs as long as the solve."""
    # The engine has no suit isomorphism past two seats and refuses the key
    # set true; the sampled core reads storage directly either way.
    cfg["isomorphism"] = False
    cfg["algorithm"] = {"family": "sampled", "sampled": copy.deepcopy(NLHE_MULTIWAY_SAMPLED)}
    budget: Dict[str, Any] = {
        "iterations": int(settings.multiway_deals),
        "checkpoint_every": PLO_FLOP_PRINT_EVERY,
        "best_response": False,
        "max_seconds": float(settings.multiway_max_seconds),
    }
    if stop_file:
        budget["stop_file"] = stop_file.replace("\\", "/")
    cfg["budget"] = budget
    cfg["memory_limit_gb"] = settings.memory_limit_for(NLHE)
    cfg["threads"] = settings.threads if threads is None else threads
    cfg["output"] = {"path": artifact_path.replace("\\", "/"), "export": "bucketed"}
    return cfg


def recorded_config(config: Dict[str, Any]) -> Dict[str, Any]:
    """The config as solve.json keeps it: everything that decides the result,
    nothing that is this machine's (paths, threads, the wall-clock budget and
    the stop file)."""
    cfg = copy.deepcopy(config)
    cfg.pop("threads", None)
    out = dict(cfg.get("output") or {})
    out.pop("path", None)
    cfg["output"] = out
    budget = dict(cfg.get("budget") or {})
    budget.pop("max_seconds", None)
    budget.pop("stop_file", None)
    cfg["budget"] = budget
    return cfg


def pinned_config(
    record: Dict[str, Any],
    *,
    artifact_path: str,
    threads: int,
    stop_file: Optional[str] = None,
) -> Dict[str, Any]:
    """The config that reproduces a published board: the recorded config with
    the iteration count pinned to what the original solve actually ran and no
    early stop of any kind (no target, no wall-clock budget)."""
    cfg = copy.deepcopy(record["config"])
    budget = dict(cfg.get("budget") or {})
    budget["iterations"] = int(record["iterations_run"])
    budget["target_exploitable_pct"] = 0
    budget.pop("max_seconds", None)
    if stop_file:
        budget["stop_file"] = stop_file.replace("\\", "/")
    else:
        budget.pop("stop_file", None)
    cfg["budget"] = budget
    cfg["threads"] = threads
    cfg["output"] = {**(cfg.get("output") or {}), "path": artifact_path.replace("\\", "/")}
    return cfg


def convergence_shortfall(metadata: Dict[str, Any]) -> Optional[str]:
    """How a solve that stopped short of its accuracy target is described, or
    None for one that reached it (or had none to reach).

    The engine always writes an artifact, even when it ran out of time or
    iterations first, and that solve is PUBLISHED: twenty-five minutes of
    work a few hundredths of a percent short of the target is worth more to
    the person who asked for it than a failed job. What makes that honest is
    that the manifest says so - `engine.converged` is false and
    `engine.exploitable_pct_pot` is the accuracy it actually reached
    (ht_bundles.engine_block) - and the viewer prints it on the board.

    Two endings are still refused, because neither can be labelled with a
    number: a solve that never measured its accuracy at all, and one that was
    stopped on request rather than by its budget.

    A pinned re-solve sets no target (it reproduces a published solve by
    iteration count), so `target_exploitable_pct` null or 0 is not a
    shortfall.
    """
    solved = metadata.get("solved") or {}
    target = solved.get("target_exploitable_pct")
    if not target or solved.get("reached") is True:
        return None
    reason = solved.get("stopped_reason") or "budget"
    iterations = metadata.get("iterations")
    got = solved.get("last_exploitable_pct_pot")
    if not isinstance(got, (int, float)) or isinstance(got, bool) or not math.isfinite(got):
        raise JobFailed(
            f"the solve stopped after {iterations} iterations ({reason}) before its accuracy was "
            f"measured even once, so there is nothing to say about how close to the {target}% "
            "target it got; raise HT_SOLVE_TIMEOUT_SECS on the worker if this tree is expected to be this hard"
        )
    if reason == "cancelled":
        raise JobFailed(
            f"the solve was stopped on request at {got:.3f}% of pot after {iterations} iterations, "
            f"short of the {target}% target"
        )
    return (f"stopped at {got:.3f}% of pot after {iterations} iterations ({reason}), "
            f"short of the {target}% target")


def pipeline_refusal(engine_tree: Dict[str, Any], table: Optional[Dict[str, Any]] = None) -> Optional[str]:
    """Why this pipeline cannot carry a tree, or None when it can. Read off
    PIPELINE_LIMITS (or `table`, a worker's own reading of it), so the refusal
    a job gets is the reason the API was told. Pure."""
    table = PIPELINE_LIMITS if table is None else table
    game = engine_tree.get("game") or "nlhe"
    if game not in table["games"]["allowed"]:
        return f"game {game!r}: {table['games']['reason']}"
    limits = limits_for(game, table)
    seats = seats_of(engine_tree)
    if seats not in limits["players"]["allowed"]:
        return f"{seats} players: {limits['players']['reason']}"
    cards = len(str(engine_tree.get("board") or "").split())
    street = street_of(engine_tree)
    if street not in limits["starting_streets"]["allowed"]:
        return (f"board {engine_tree.get('board')!r} ({cards} cards): "
                f"{limits['starting_streets']['reason']}")
    if is_multiway_plo(engine_tree) and street != "flop":
        return f"{seats} players on the {street}: {PLO_MULTIWAY_STREET_REASON}"
    if is_multiway(engine_tree) and street != "flop":
        return f"{seats} players on the {street}: {NLHE_MULTIWAY_STREET_REASON}"
    if range_presets.names_preset(engine_tree) and game not in table["range_presets"]["games"]:
        return f"a range preset in a {game!r} tree: {table['range_presets']['reason']}"
    return None


def capabilities_report(settings: "Settings", engine_doc: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """What the worker tells the API about itself: the engine's own
    capabilities document, verbatim (None when the engine build has no
    `capabilities` command, which the API reads as "solver unavailable"), and
    this pipeline's limits. `solve` is how a job is solved here - the accuracy
    it stops at and its time ceiling - for the page to print; the client never
    sets either. A game solved to a different accuracy says so under
    `solve.per_game`, and a street of it solved to another under that game's
    `per_street`; the top level stays hold'em's, as the limits' does.
    Pure."""
    return {
        "watcherId": settings.watcher_id,
        "solver": SOLVER,
        "engine": copy.deepcopy(engine_doc) if isinstance(engine_doc, dict) else None,
        "pipeline": {
            **settings.limits(),
            "solve": {
                "target_exploitable_pct": settings.accuracy_pot_pct,
                "timeout_secs": settings.solve_timeout_secs,
                "slots": settings.solve_slots,
                # A flop published as documents (Pot-Limit Omaha, or three
                # players and more): the turn streets that are up with it,
                # without anybody dealing their card - at most this many, the
                # most played first, within this many seconds - and whether a
                # Pot-Limit Omaha one has its whole ranges. Every other street
                # is read when its card is first dealt. Additive: an API from
                # before the key ignores it, and a worker from before it
                # publishes no turn ahead, which is what its absence means.
                "turns_at_solve": {
                    "max_streets": int(settings.turn_prepublish_streets) if settings.prepublishes_turns() else 0,
                    "max_seconds": float(settings.turn_prepublish_seconds) if settings.prepublishes_turns() else 0.0,
                    "whole_ranges": bool(settings.turn_prepublish_ranges),
                },
                "per_game": {NLHE: {
                    # A heads-up hold'em FLOP is the top level's. A tree that
                    # starts on the turn or the river is solved further, and
                    # says how far here; an API from before the entry prints
                    # the top level's figure for every hold'em tree.
                    "per_street": {
                        "turn": {"target_exploitable_pct": settings.accuracy_for(NLHE, "turn")},
                        "river": {"target_exploitable_pct": settings.accuracy_for(NLHE, "river")},
                    },
                    # Three seats and
                    # more are solved another way, said here: to a number of
                    # deals inside a time budget, with no accuracy target.
                    "multiway": {
                        "min_seats": MULTIWAY_MIN_SEATS,
                        "target_exploitable_pct": None,
                        "deals": int(settings.multiway_deals),
                        "max_seconds": float(settings.multiway_max_seconds),
                        "core": "sampled",
                        "abstraction": NLHE_MULTIWAY_SAMPLED["abstraction"]["preset"],
                    },
                }, PLO: {
                    "target_exploitable_pct": settings.accuracy_for(PLO),
                    # A flop of three or more seats: the multiway figures,
                    # on Pot-Limit Omaha's own buckets.
                    "multiway": {
                        "min_seats": MULTIWAY_MIN_SEATS,
                        "target_exploitable_pct": None,
                        "deals": int(settings.multiway_deals),
                        "max_seconds": float(settings.multiway_max_seconds),
                        "core": "sampled",
                        "abstraction": PLO_FLOP_SAMPLED["abstraction"]["preset"],
                    },
                    "per_street": {
                        "turn": {"target_exploitable_pct": settings.accuracy_for(PLO, "turn")},
                        # A flop has no accuracy target: it is solved to a
                        # number of deals, within a time budget.
                        "flop": {
                            "target_exploitable_pct": None,
                            "deals": int(settings.plo_flop_deals),
                            "max_seconds": float(settings.plo_flop_max_seconds),
                            "core": "sampled",
                            "abstraction": PLO_FLOP_SAMPLED["abstraction"]["preset"],
                        },
                    },
                }},
            },
        },
    }


def engine_identity(metadata: Dict[str, Any]) -> Tuple[Optional[str], Optional[str]]:
    return metadata.get("solver_version"), metadata.get("engine_build")


#: Where the API's answer to a capabilities report says which layouts of a
#: documents solve it reads (backend SolverController, SpotLayouts).
API_SPOT_LAYOUTS_KEY = "spotLayouts"


def api_spot_layouts(answer: Any) -> Tuple[int, ...]:
    """The layouts the API said it reads, out of its answer to a capabilities
    report. Empty for an answer that does not say - an API from before
    street files, which reads a document a blob and nothing else."""
    listed = answer.get(API_SPOT_LAYOUTS_KEY) if isinstance(answer, dict) else None
    if not isinstance(listed, list):
        return ()
    return tuple(n for n in listed if isinstance(n, int) and not isinstance(n, bool))


class ProgressReporter:
    """Turns the engine's per-checkpoint lines into progress reports for one
    job: the iteration it is on and how exploitable the strategy still is,
    beside the target the solve stops at.

    Called on the engine's reader thread, once per output line. Reports are
    spaced `min_interval_secs` apart, because a small tree checkpoints several
    times a second and each report is a row write on the API; a skipped
    measurement is simply superseded by the next one. Each report is also a
    keepalive, and a failed one is the API client's to log and swallow.
    """

    def __init__(self, api: Any, job_id: str, *, target_pct: float,
                 min_interval_secs: float = PROGRESS_REPORT_MIN_SECS,
                 clock: Callable[[], float] = time.monotonic) -> None:
        self.api = api
        self.job_id = job_id
        self.target_pct = target_pct
        self.min_interval_secs = min_interval_secs
        self._clock = clock
        self._last_sent: Optional[float] = None

    def __call__(self, line: str) -> None:
        progress = parse_progress_line(line)
        if progress is None:
            return
        now = self._clock()
        if self._last_sent is not None and now - self._last_sent < self.min_interval_secs:
            return
        self._last_sent = now
        self.api.report(self.job_id, heartbeat=True, progress={
            "iteration": progress["iteration"],
            "exploitable_pct": progress["exploitable_pct"],
            "target_pct": self.target_pct,
        })


#: The index `engine spot --street` writes last, beside the street's documents.
STREET_INDEX = "street.json"
#: The engine's refusal of a street longer than `--max-decisions`
#: (engine/src/io/spot.cpp, walk_street): the street's name and the cap.
STREET_TOO_LONG_RE = re.compile(
    r"the (flop|turn|river) has more than (\d+) decisions, which is more than --max-decisions allows")


# =========================
# Engine CLI
# =========================
class EngineCli:
    """engine.exe behind the calls the worker makes."""

    def __init__(self, exe: str) -> None:
        self.exe = exe
        # Set once an engine from before `spot --batch` has said so; every
        # later batch then goes one process a document, as before.
        self._no_spot_batch = False
        # Whether `spot` has the range response; asked once (spot_has_range).
        self._spot_range: Optional[bool] = None
        # Set once an engine from before `spot --street` has said so; every
        # later street is then read a level at a time, as before.
        self._no_spot_street = False

    def dry_run(self, config_path: str) -> Tuple[bool, str]:
        ok, message, _ = self.dry_run_report(config_path)
        return ok, message

    def dry_run_report(self, config_path: str) -> Tuple[bool, str, str]:
        """`dry_run`, plus everything the engine printed (the tree's size
        is in there, which a PLO job is held to before it is solved)."""
        import subprocess

        try:
            proc = subprocess.run([self.exe, "dry-run", config_path],
                                  capture_output=True, text=True, timeout=600)
        except (OSError, subprocess.TimeoutExpired) as e:
            return False, f"engine dry-run did not run: {e}", ""
        text = (proc.stderr or "") + "\n" + (proc.stdout or "")
        if proc.returncode != 0:
            return False, engine_error_line(text) or f"exit {proc.returncode}", text
        return True, engine_error_line(text), text

    def artifact_metadata(self, artifact: str) -> Dict[str, Any]:
        """The artifact's own metadata (`dump-json --meta-only`)."""
        import subprocess

        try:
            proc = subprocess.run([self.exe, "dump-json", artifact, "--meta-only"],
                                  capture_output=True, text=True, timeout=120)
        except (OSError, subprocess.TimeoutExpired) as e:
            raise JobFailed(f"the solved artifact's metadata could not be read: {e}")
        if proc.returncode != 0:
            raise JobFailed("the solved artifact's metadata could not be read: "
                            f"{engine_error_line((proc.stderr or '') + (proc.stdout or '')) or proc.returncode}")
        try:
            doc = json.loads(proc.stdout)
        except ValueError as e:
            raise JobFailed(f"the solved artifact's metadata is not JSON: {e}")
        if isinstance(doc, dict) and isinstance(doc.get("metadata"), dict):
            doc = doc["metadata"]
        if not isinstance(doc, dict):
            raise JobFailed("the solved artifact's metadata is not an object")
        return doc

    def spot(self, artifact: str, response: str, *, turn_actions: str = "", board: str = "",
             river_actions: str = "", limit: Optional[int] = None,
             weight_from: Optional[float] = None, flop_actions: str = "") -> bytes:
        """`engine spot`: one decision of a solved artifact, as the bytes
        the engine printed. They are published as they are (plo_spots.py), so
        nothing here decodes them. `board` is the whole board once a card has
        been dealt past the artifact's own (a turn tree's river)."""
        import subprocess

        argv = [self.exe, "spot", artifact, "--response", response, "--compact"]
        if flop_actions:
            argv += ["--flop-actions", flop_actions]
        if turn_actions:
            argv += ["--turn-actions", turn_actions]
        if board:
            argv += ["--board", board]
        if river_actions:
            argv += ["--river-actions", river_actions]
        if limit is not None:
            argv += ["--limit", str(int(limit))]
        if weight_from is not None:
            argv += ["--weight-from", repr(float(weight_from))]
        try:
            proc = subprocess.run(argv, capture_output=True, timeout=300)
        except (OSError, subprocess.TimeoutExpired) as e:
            raise JobFailed(f"engine spot did not run: {e}")
        if proc.returncode == 2:
            raise JobFailed("this worker's engine build has no `spot` command, so it cannot "
                            "publish a Pot-Limit Omaha solve; the engine needs updating")
        if proc.returncode != 0:
            text = (proc.stderr or b"").decode("utf-8", "replace") + "\n" + \
                   (proc.stdout or b"").decode("utf-8", "replace")
            where = ", ".join(f"{name} {value}" for name, value in (
                ("flop", flop_actions), ("turn", turn_actions), ("board", board),
                ("river", river_actions)) if value)
            raise JobFailed(f"engine spot failed on {where or 'the root'} "
                            f"(exit {proc.returncode}): {engine_error_line(text) or 'no message'}")
        return proc.stdout

    def spot_has_range(self) -> bool:
        """Whether this engine's `spot` writes the whole-range document
        (`--response range`). An engine from before it rejects the value as a
        usage error (exit 2) before it opens anything, and a current one goes
        on to fail on the file that is not there (exit 1), so asking about a
        file that does not exist tells them apart without an artifact. Asked
        once; an engine that cannot be run is taken not to have it."""
        import subprocess

        if self._spot_range is None:
            try:
                proc = subprocess.run([self.exe, "spot", "no-such-artifact.probe.hta", "--response", "range"],
                                      capture_output=True, timeout=60)
                self._spot_range = proc.returncode == 1
            except (OSError, subprocess.TimeoutExpired):
                self._spot_range = False
        return self._spot_range

    def spot_batch(self, artifact: str, requests: List[Dict[str, Any]], *, work_dir: str) -> List[bytes]:
        """`engine spot --batch`: many decisions of one artifact in ONE
        process, which opens the artifact once instead of once a document.
        Each request is `spot`'s keyword arguments plus `response`; each
        answer is the bytes `spot` returns for the same request (the engine's
        tests hold the two forms to that). An engine from before the flag
        rejects it as a usage error (exit 2), and the batch is then asked one
        document at a time."""
        import subprocess
        import tempfile

        if not requests:
            return []
        if self._no_spot_batch:
            return [self.spot(artifact, **request) for request in requests]
        os.makedirs(work_dir, exist_ok=True)
        tmp = tempfile.mkdtemp(prefix="spots-", dir=work_dir)
        try:
            body = []
            for i, request in enumerate(requests):
                entry: Dict[str, Any] = {"response": request["response"], "out": f"{i:06d}.json"}
                for key in ("flop_actions", "turn_actions", "board", "river_actions"):
                    if request.get(key):
                        entry[key] = request[key]
                if request.get("limit") is not None:
                    entry["limit"] = int(request["limit"])
                if request.get("weight_from") is not None:
                    entry["weight_from"] = float(request["weight_from"])
                body.append(entry)
            asked = os.path.join(tmp, "requests.json")
            with open(asked, "w", encoding="utf-8") as f:
                json.dump({"requests": body}, f)
            out_dir = os.path.join(tmp, "out")
            argv = [self.exe, "spot", artifact, "--batch", asked, "--out-dir", out_dir, "--compact"]
            try:
                proc = subprocess.run(argv, capture_output=True, timeout=300 + 5 * len(requests))
            except (OSError, subprocess.TimeoutExpired) as e:
                raise JobFailed(f"engine spot did not run: {e}")
            if proc.returncode == 2:
                self._no_spot_batch = True
                return [self.spot(artifact, **request) for request in requests]
            if proc.returncode != 0:
                text = (proc.stderr or b"").decode("utf-8", "replace") + "\n" + \
                       (proc.stdout or b"").decode("utf-8", "replace")
                raise JobFailed(f"engine spot failed on a batch of {len(requests)} "
                                f"(exit {proc.returncode}): {engine_error_line(text) or 'no message'}")
            answers = []
            for i in range(len(requests)):
                with open(os.path.join(out_dir, f"{i:06d}.json"), "rb") as f:
                    answers.append(f.read())
            return answers
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def spot_street(self, artifact: str, *, documents: List[Dict[str, Any]], work_dir: str,
                    flop_actions: str = "", turn_actions: str = "", board: str = "",
                    max_decisions: int = 0, threads: int = 0,
                    affinity: Optional[List[int]] = None,
                    ) -> Optional[List[Tuple[str, Dict[str, bytes]]]]:
        """`engine spot --street`: every decision of ONE street in one
        process and one opening of the artifact. The lines and the board name
        the street's first decision, as `spot` takes them; the engine walks
        the street itself and writes each decision the `documents` asked
        (plo_spots.street_documents). Returns the decisions in the engine's
        order - breadth first, the order plo_spots.walk_street reaches them
        in - each as (the street's own line, {document name: bytes}), the
        bytes `spot_batch` returns for the same request (the engine's tests
        hold the two forms to that).

        None from an engine that has no such mode: it rejects the flag as a
        usage error (exit 2), which is how `--batch` is told too, and it is
        not asked again. A street with more than `max_decisions` decisions is
        refused before anything is read, with the walk's own sentence.

        `affinity` pins the process to a CPU list, as a solve is pinned to
        its slot's: a flop's turns are read for minutes after its solve, on
        the slot that solved it, and must not wander onto the other slot's
        cores while a solve is timed there."""
        import subprocess
        import tempfile

        if self._no_spot_street:
            return None
        os.makedirs(work_dir, exist_ok=True)
        tmp = tempfile.mkdtemp(prefix="street-", dir=work_dir)
        try:
            asked = os.path.join(tmp, "documents.json")
            with open(asked, "w", encoding="utf-8") as f:
                json.dump({"documents": documents}, f)
            out_dir = os.path.join(tmp, "out")
            argv = [self.exe, "spot", artifact, "--street", asked, "--out-dir", out_dir, "--compact"]
            if flop_actions:
                argv += ["--flop-actions", flop_actions]
            if turn_actions:
                argv += ["--turn-actions", turn_actions]
            if board:
                argv += ["--board", board]
            if max_decisions > 0:
                argv += ["--max-decisions", str(int(max_decisions))]
            if threads > 0:
                argv += ["--threads", str(int(threads))]
            where = ", ".join(f"{name} {value}" for name, value in (
                ("flop", flop_actions), ("turn", turn_actions), ("board", board)) if value) or "the root"
            try:
                proc = run_pinned(argv, affinity=affinity,
                                  timeout=300 + 5 * max(1, max_decisions) * max(1, len(documents)))
            except (OSError, subprocess.TimeoutExpired) as e:
                raise JobFailed(f"engine spot did not run: {e}")
            text = (proc.stderr or b"").decode("utf-8", "replace") + "\n" + \
                   (proc.stdout or b"").decode("utf-8", "replace")
            if proc.returncode == 2:
                self._no_spot_street = True
                log(f"engine spot has no --street ({engine_error_line(text) or 'usage error'}); "
                    "streets are read a tree level at a time")
                return None
            if proc.returncode != 0:
                message = engine_error_line(text) or "no message"
                too_long = STREET_TOO_LONG_RE.search(message)
                if too_long:
                    raise plo_spots.SpotWalkError(
                        plo_spots.street_too_long(too_long.group(1), int(too_long.group(2))))
                raise JobFailed(f"engine spot failed on the street at {where} "
                                f"(exit {proc.returncode}): {message}")
            try:
                with open(os.path.join(out_dir, STREET_INDEX), "r", encoding="utf-8") as f:
                    index = json.load(f)
                found: List[Tuple[str, Dict[str, bytes]]] = []
                for decision in index["decisions"]:
                    docs: Dict[str, bytes] = {}
                    for entry in decision["files"]:
                        name = str(entry["file"])
                        if os.path.basename(name) != name:
                            raise ValueError(f"a file outside the street's directory: {name!r}")
                        with open(os.path.join(out_dir, name), "rb") as f:
                            docs[str(entry["document"])] = f.read()
                    found.append((str(decision["line"]), docs))
            except (OSError, ValueError, KeyError, TypeError) as e:
                raise JobFailed(f"engine spot's index of the street at {where} could not be read: {e}")
            return found
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def capabilities(self) -> Optional[Dict[str, Any]]:
        """`engine capabilities` as a dict, or None when this build cannot say
        (an engine from before the command exits 2 on the unknown subcommand).
        None is reported as-is: the API then calls the solver unavailable
        rather than guessing what an unknown build can do."""
        import subprocess

        try:
            proc = subprocess.run([self.exe, "capabilities"],
                                  capture_output=True, text=True, timeout=60)
        except (OSError, subprocess.TimeoutExpired) as e:
            log(f"engine capabilities did not run: {e}")
            return None
        if proc.returncode != 0:
            log(f"engine capabilities exited {proc.returncode} "
                f"({engine_error_line((proc.stderr or '') + (proc.stdout or '')) or 'no message'}); "
                "this engine build predates the command, so the solver will be reported unavailable")
            return None
        try:
            doc = json.loads(proc.stdout)
        except ValueError as e:
            log(f"engine capabilities printed something that is not JSON: {e}")
            return None
        return doc if isinstance(doc, dict) else None

    def solve(self, config_path: str, *, timeout: float,
              affinity: Optional[List[int]] = None,
              on_line: Optional[Callable[[str], None]] = None) -> ChildResult:
        return run_streamed([self.exe, "solve", config_path], timeout=timeout,
                            prefix="ht", affinity=affinity, on_line=on_line)

    def dump_streets(self, artifact: str, out_dir: str, *, through: Optional[str] = None,
                     seeds: Optional[List[str]] = None, equity: bool = True) -> Dict[str, Any]:
        return ht_bundles.run_dump_streets(self.exe, artifact, out_dir,
                                           through=through, seeds=seeds, equity=equity)


# =========================
# Small helpers
# =========================
def download_text(fs: Any, path: str) -> Optional[str]:
    try:
        return fs.get_file_client(path).download_file().readall().decode("utf-8", errors="replace")
    except Exception as e:  # noqa: BLE001
        log(f"[download] error for {path}: {e}")
        return None


def deals_in_seed(node_id: str) -> int:
    """How many cards a colon id deals below the root: 'r:0:c:c:Th' -> 1."""
    return sum(1 for seg in node_id.split(":")[2:] if CARD_SEG_RE.match(seg))


def street_of_seed(node_id: str, root_cards: int = 3) -> str:
    """The street a dealt-card seed opens on a board whose ROOT has
    `root_cards` cards: on a flop board 'r:0:c:c:Th' is a turn and two dealt
    cards a river; on a board that starts on the turn, one dealt card is
    already the river."""
    return "river" if root_cards + deals_in_seed(node_id) >= 5 else "turn"


def board_card_count(board: str) -> int:
    """'Ks7d2c5h' (or 'Ks 7d 2c 5h') -> 4."""
    return len("".join(str(board or "").split())) // 2


def parse_node_request(content: str) -> Optional[Dict[str, str]]:
    """A queue message is raw UTF-8 JSON {stacks, node_name, board, node_id,
    requested_utc}; node_id must be a colon path ending in a dealt card."""
    try:
        obj = json.loads(content)
    except ValueError:
        return None
    if not isinstance(obj, dict):
        return None
    req = {k: obj.get(k) for k in ("stacks", "node_name", "board", "node_id")}
    if not all(isinstance(v, str) and v for v in req.values()):
        return None
    segs = req["node_id"].split(":")
    if len(segs) < 3 or segs[0] != "r" or not CARD_SEG_RE.match(segs[-1]):
        return None
    return req  # type: ignore[return-value]


_GUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")


def is_plo_request(content: str) -> bool:
    """Whether a queue message asks for a street of a solve published as
    documents (`kind: "plo"`, or `"spots"` for a multiway hold'em one), which
    share the htsolver queue with heads-up hold'em's river requests."""
    try:
        obj = json.loads(content)
    except ValueError:
        return False
    return isinstance(obj, dict) and obj.get("kind") in plo_spots.STREET_REQUEST_KINDS


def parse_plo_request(content: str) -> Optional[Dict[str, Any]]:
    """{job_id, start} out of a PLO street request, or None when it is not a
    well-formed one (plo_spots.street_request holds the lines and cards)."""
    try:
        obj = json.loads(content)
    except ValueError:
        return None
    start = plo_spots.street_request(obj)
    job_id = obj.get("job_id") if isinstance(obj, dict) else None
    if start is None or not isinstance(job_id, str) or not _GUID_RE.match(job_id):
        return None
    return {"job_id": job_id.lower(), "start": start}


class _KeyedLocks:
    """One re-entrant lock per key, created on first use."""

    def __init__(self) -> None:
        self._guard = threading.Lock()
        self._locks: Dict[str, threading.RLock] = {}

    def get(self, key: str) -> "threading.RLock":
        with self._guard:
            lock = self._locks.get(key)
            if lock is None:
                lock = self._locks[key] = threading.RLock()
            return lock


class _HeldLocks:
    """One lock per name while somebody holds or waits for it, and nothing
    kept once the last of them has let go. `_KeyedLocks` keeps a lock for
    every key it ever saw, which is a board; a street is one of hundreds a
    solve, so its lock is dropped when it is free."""

    def __init__(self) -> None:
        self._guard = threading.Lock()
        self._held: Dict[str, List[Any]] = {}

    @contextlib.contextmanager
    def hold(self, name: str) -> Iterator[None]:
        with self._guard:
            entry = self._held.setdefault(name, [threading.Lock(), 0])
            entry[1] += 1
        try:
            with entry[0]:
                yield
        finally:
            with self._guard:
                entry[1] -= 1
                if entry[1] == 0:
                    self._held.pop(name, None)

    def __len__(self) -> int:
        with self._guard:
            return len(self._held)


@dataclass
class TurnPlan:
    """A flop solve's turn streets, waiting to be published once its job is
    Done (Worker._prepublish_turns): which solve, where its artifact is kept,
    and the streets in the order to publish them (plo_spots.turn_streets)."""
    job_id: str
    game: str
    board: str
    own_board: List[str]
    streets: List[plo_spots.Spot]


# =========================
# Worker
# =========================
class Worker:
    """The job and node-request logic, with every collaborator injected.

    fs        ADLS file-system client (get_file_client(path).upload_data /
              download_file().readall()); a dict-backed fake in the tests.
    api       claim_next(solver), report(job_id, ...), Heartbeat(job_id): the
              api_client module in production.
    engine    dry_run / solve / dump_streets: EngineCli in production.
    registry  ArtifactRegistry for .hta files.
    queue, poison  Storage Queue clients (receive_message / delete_message /
              send_message); None runs without node requests.

    Lock order, everywhere: solve slot, then the board's artifact lock, then
    the board's manifest lock. Holding them in one order is what keeps a job
    and a node request for the same board from deadlocking.

    A documents solve has one more, and it is the outermost for what takes
    it: a STREET's lock (`_street_locks`), held by whoever is publishing that
    street - a request off the queue, or the job's own prepublication of its
    turns - from the look whether it is up to its last upload. It is what
    makes a street asked for while it is being published ahead go up once.
    Under it a solve's artifact lock is held only to find or fetch the file,
    never while a street is read, so two streets of one solve are read side
    by side; the registry's pin keeps the file from being evicted meanwhile.
    """

    def __init__(
        self,
        *,
        fs: Any,
        api: Any,
        engine: Any,
        registry: ArtifactRegistry,
        settings: Settings,
        queue: Any = None,
        poison: Any = None,
        wait: Optional[Callable[[float], Any]] = None,
    ) -> None:
        self.fs = fs
        self.api = api
        self.engine = engine
        self.registry = registry
        self.settings = settings
        self.queue = queue
        self.poison = poison
        self._stop = threading.Event()
        self._wait = wait or self._stop.wait
        # The clock a time budget is read off (a test's to replace).
        self._monotonic: Callable[[], float] = time.monotonic
        self.slot_locks = [threading.Lock() for _ in range(settings.solve_slots)]
        self._artifact_locks = _KeyedLocks()
        self._board_locks = _KeyedLocks()
        self._engine_caps: Optional[Dict[str, Any]] = None
        self._engine_caps_read = False
        # The layouts of a documents solve the API last said it reads
        # (`spotLayouts` in its answer to the capabilities report). Empty
        # until it has said so, and from an API that says nothing.
        self._api_layouts: Tuple[int, ...] = ()
        # Documents solves: who is publishing which street, the streets this
        # process has put up (so one it published is not looked up again),
        # the turns each flop job still has to publish once it is Done, and
        # a number a street's scratch directory, so two never share one.
        self._street_locks = _HeldLocks()
        self._streets_up: "collections.OrderedDict[str, None]" = collections.OrderedDict()
        self._streets_up_guard = threading.Lock()
        self._turn_plans: Dict[str, TurnPlan] = {}
        self._street_runs = itertools.count(1)
        self._solve_records: "collections.OrderedDict[str, Dict[str, Any]]" = collections.OrderedDict()
        # Heads-up hold'em river requests: one at a time a board, as they
        # were when one thread took every request.
        self._request_locks = _KeyedLocks()
        os.makedirs(settings.work_dir, exist_ok=True)

    # --- locks -----------------------------------------------------------
    def board_lock(self, key: str) -> "threading.RLock":
        """Held around every manifest read-modify-write for one board."""
        return self._board_locks.get(key)

    def artifact_lock(self, key: str) -> "threading.RLock":
        """Held while a board's artifact is written or read."""
        return self._artifact_locks.get(key)

    @contextlib.contextmanager
    def solve_slot(self) -> Iterator[int]:
        """Any free slot, waiting for one when all are busy."""
        while True:
            for i, lock in enumerate(self.slot_locks):
                if lock.acquire(blocking=False):
                    try:
                        yield i
                    finally:
                        lock.release()
                    return
            if self.slot_locks[0].acquire(timeout=1.0):
                try:
                    yield 0
                finally:
                    self.slot_locks[0].release()
                return

    # --- drain -----------------------------------------------------------
    def draining(self) -> bool:
        return self._stop.is_set() or os.path.exists(self.settings.drain_file)

    def clear_stale_drain(self) -> None:
        try:
            os.remove(self.settings.drain_file)
            log(f"removed a stale drain file: {self.settings.drain_file}")
        except FileNotFoundError:
            pass

    # --- context / publishing -------------------------------------------
    def _board_publisher(self, *, board: str, key: str, metadata: Dict[str, Any],
                         build_ctx: Callable[[Dict[str, Any]], Dict[str, Any]],
                         target_pct: Optional[float] = None) -> BoardPublisher:
        """`target_pct` is the accuracy the board's ORIGINAL solve was asked
        for, passed when `metadata` comes from a pinned re-solve, which has no
        target of its own (ht_bundles.solve_accuracy)."""
        return BoardPublisher(
            self.fs,
            board=board,
            build_ctx=build_ctx,
            upload_workers=self.settings.upload_workers,
            engine=engine_block(metadata, watcher_id=self.settings.watcher_id, target_pct=target_pct),
            cfr_available=False,
            manifest_lock=lambda: self.board_lock(key),
        )

    @staticmethod
    def _blob_ctx_builder(board: str, blob: Dict[str, Any], blob_path: str):
        def build(ex: Dict[str, Any]) -> Dict[str, Any]:
            return build_board_context(
                board=board,
                cfr_file="",
                src_gametree_path=blob_path,
                base_prefix=BASE_PREFIX,
                stats=ex["results"],
                tree_info=ex["tree_info"],
                alive_positions=blob["alive_positions"],
                acting_pos=blob["acting_pos"],
                preflop_line=blob["preflop_line"],
                is_icm=blob["is_icm"],
                seat_meta=blob["seat_meta"],
                hand_bb=blob["hand_bb"],
                chip_scale=blob["chip_scale"],
            )
        return build

    @staticmethod
    def _manifest_ctx_builder(manifest: Dict[str, Any]):
        def build(ex: Dict[str, Any]) -> Dict[str, Any]:
            ctx = context_from_manifest(manifest, "", ex["tree_info"], base_prefix=BASE_PREFIX)
            ctx.pop("engine", None)  # the publisher's own block is the new one
            for k, v in (ex.get("results") or {}).items():
                if v is not None:
                    ctx["summary"][k] = sanitize_float(v)
            return ctx
        return build

    def _run_dir(self, name: str) -> str:
        path = os.path.join(self.settings.work_dir, name)
        shutil.rmtree(path, ignore_errors=True)
        os.makedirs(path, exist_ok=True)
        return path

    def _write_config(self, run_dir: str, config: Dict[str, Any]) -> str:
        path = os.path.join(run_dir, "config.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(config, f)
        return path

    def _solve(self, config_path: str, artifact: str, slot: int, *, timeout: float,
               on_line: Optional[Callable[[str], None]] = None) -> None:
        if os.path.exists(artifact):
            # A leftover from an earlier solve of these coordinates must not
            # pass for this solve's output if this one writes nothing.
            os.remove(artifact)
        out = self.engine.solve(config_path, timeout=timeout,
                                affinity=self.settings.affinity_for_slot(slot),
                                on_line=on_line)
        if out.returncode != 0 or not os.path.exists(artifact):
            raise JobFailed(
                f"htsolver solve failed (exit {out.returncode}): "
                f"{engine_error_line(out.text) or 'no artifact written'}"
            )
        log(f"  htsolver: {out.last_line() or 'done'}")

    # --- jobs ------------------------------------------------------------
    def process_job(self, job: Dict[str, Any], slot: int = 0) -> None:
        """Run one claimed job end to end. Never raises: every failure becomes
        a Failed report plus a log line."""
        job_id = str(job["id"])
        blob_path = job.get("blobPath") or ""
        log(f"[JOB {job_id}] slot {slot}, attempt {job.get('attemptCount')}: {blob_path}")
        run_dir = self._run_dir(f"job-{job_id}")
        try:
            result, entry = self._solve_and_publish(job_id, blob_path, run_dir, slot)
        except Exception as e:  # noqa: BLE001 - reported, never propagated
            self._turn_plans.pop(job_id, None)
            log(f"  -> job {job_id} FAILED: {e}")
            self.api.report(job_id, status="Failed", error=str(e) or type(e).__name__)
            return
        finally:
            shutil.rmtree(run_dir, ignore_errors=True)
        self.api.report(job_id, status="Done", result=result, index_entry=entry)
        log(f"  -> job {job_id} done: {result['stacks']}/{result['node_name']}/{result['board']}")
        # A flop published as documents: its turns, now that the job is Done
        # and its owner can open the flop. Still in this slot, so the next
        # solve does not share its cores with the readers.
        plan = self._turn_plans.pop(job_id, None)
        if plan is not None:
            try:
                self._prepublish_turns(plan, slot)
            except Exception as e:  # noqa: BLE001 - the job is Done; the turns are an extra
                log(f"  [turns] {job_id}: stopped ({e}); the turns not up are read when dealt")

    def _solve_and_publish(self, job_id: str, blob_path: str, run_dir: str,
                           slot: int) -> Tuple[Dict[str, str], Optional[Dict[str, Any]]]:
        raw = download_text(self.fs, blob_path)
        if raw is None:
            raise JobFailed(f"could not download gametree blob {blob_path}")
        blob = parse_gametree_blob(raw)
        if blob["is_icm"]:
            raise JobFailed("ICM solves run on PioSOLVER only; this job should not have been routed to htsolver")
        tree = blob["engine_tree"]
        if not isinstance(tree, dict):
            raise JobFailed(
                "the gametree has no engine tree (it was uploaded by a client that predates "
                "htsolver solves), so htsolver cannot solve it"
            )
        refusal = pipeline_refusal(tree, self.settings.limits())
        if refusal:
            raise JobFailed(f"this worker cannot carry the tree ({refusal})")
        board = board_from_tree(tree)
        stacks, node_name, _ = parse_gametree_path(blob_path, BASE_PREFIX)
        stacks, node_name = stacks or "nostacks", node_name or "nonode"
        if seats_of(tree) > 2 and seats_of(tree) not in spot_seats(self.engine_capabilities()):
            # Past two seats a solve is read back with `engine spot`, which
            # has to take the seat count.
            raise JobFailed(
                f"this worker's engine build reads back a solve of two seats only, so it cannot "
                f"publish one of {seats_of(tree)}; the engine needs updating")
        if is_multiway(tree):
            self._solve_and_publish_sampled_flop(job_id, tree, run_dir, slot, game=NLHE)
            return {"stacks": stacks, "node_name": node_name, "board": board}, None
        if tree.get("game") == PLO:
            # A seat that names a range preset gets its range as a file beside
            # the config; from here on the tree is an ordinary one.
            try:
                tree, presets = range_presets.resolve(
                    tree, fs=self.fs, run_dir=run_dir,
                    cache_dir=os.path.join(self.settings.work_dir, "range-presets"))
            except range_presets.PresetError as e:
                raise JobFailed(str(e))
            for used in presets:
                log(f"  {used['seat']}: range preset {used['name']!r} ({str(used['sha256'])[:12]})")
            if street_of(tree) == "flop":
                self._solve_and_publish_sampled_flop(job_id, tree, run_dir, slot, game=PLO, presets=presets)
            else:
                self._solve_and_publish_plo(job_id, tree, run_dir, slot, presets=presets)
            return {"stacks": stacks, "node_name": node_name, "board": board}, None
        key = self.registry.key(stacks, node_name, board)
        artifact = self.registry.path_for(stacks, node_name, board)
        # The street the tree starts on is the board's ROOT street: a flop
        # for every board until 2026-12-25, and since then a turn or a river
        # for a tree built on four or five cards.
        root_street = street_of(tree) or "flop"

        with self.registry.pinned(key), self.artifact_lock(key):
            config = compose_solve_config(
                tree, artifact_path=artifact, settings=self.settings,
                threads=self.settings.threads_for_slot(slot),
                stop_file=os.path.join(run_dir, "STOP"),
            )
            config_path = self._write_config(run_dir, config)
            ok, message = self.engine.dry_run(config_path)
            if not ok:
                raise JobFailed(f"the engine refused this tree: {message}")

            self.api.report(job_id, status="Solving")
            with self.api.Heartbeat(job_id):
                t0 = time.perf_counter()
                self._solve(config_path, artifact, slot, timeout=self.settings.solve_timeout_secs,
                            on_line=ProgressReporter(
                                self.api, job_id,
                                target_pct=self.settings.accuracy_for(tree.get("game") or NLHE, root_street)))
                log(f"  solved in {time.perf_counter() - t0:.1f}s")

                self.api.report(job_id, status="Extracting")
                # The root street alone first, so the board opens early.
                # `--through` names a street to stop at and is refused when
                # the tree starts after it, so a later root is asked for by
                # its seed.
                root_dir = os.path.join(run_dir, "dump-flop" if root_street == "flop" else "dump-root")
                root_dump = (
                    self.engine.dump_streets(artifact, root_dir, through="flop", equity=True)
                    if root_street == "flop"
                    else self.engine.dump_streets(artifact, root_dir, seeds=[ROOT_SEED], equity=True))
                root = extract_from_dump(root_dump, root_dir)
                metadata = root["metadata"]
                shortfall = convergence_shortfall(metadata)
                if shortfall:
                    log(f"  not converged: {shortfall}; publishing it marked as such")
                publisher = self._board_publisher(
                    board=board, key=key, metadata=metadata,
                    build_ctx=self._blob_ctx_builder(board, blob, blob_path))
                entry = publisher.publish(root)
                # The board lists as soon as its first street is up, minutes
                # before Done on a flop.
                self.api.report(job_id, heartbeat=True, index_entry=entry)

                # Then the street after it. A flop's turns are one call
                # (`--through turn`); a turn's rivers are named seed by seed;
                # a river has no street after it. `complete` is a board with
                # every street up, of which nothing can ever be requested.
                complete = root_street == "river"
                if root_street == "flop":
                    turn_dir = os.path.join(run_dir, "dump-turn")
                    full = extract_from_dump(
                        self.engine.dump_streets(artifact, turn_dir, through="turn", equity=True),
                        turn_dir, root_weight=root.get("root_weight"))
                    self.api.report(job_id, status="Uploading")
                    entry = publisher.publish(full)
                elif root_street == "turn":
                    self.api.report(job_id, status="Uploading")
                    rivers = self._publish_rivers(publisher, artifact, run_dir, root_dir, root_dump, root)
                    complete = rivers is not None
                    entry = rivers or entry

                version, build = engine_identity(metadata)
                record = {
                    "config": recorded_config(config),
                    "iterations_run": metadata.get("iterations"),
                    "engine_version": version,
                    "engine_build": build,
                    "artifact_bytes": os.path.getsize(artifact),
                    "solved_utc": datetime.now(timezone.utc).isoformat(),
                    "watcher_id": self.settings.watcher_id,
                }
                base = board_base_path(publisher.stacks, publisher.node_name, board)
                if not upload_json(self.fs, f"{base}/solve.json", record):
                    raise JobFailed("could not upload solve.json (rivers would not be re-solvable)")

            if complete:
                # Every street of the board is published, so no request will
                # ever read this artifact: it is not kept, and takes none of
                # the disk budget a flop's rivers are served from. (A street
                # whose upload failed is the one case that asks again, and it
                # is re-solved from solve.json like any evicted board.)
                try:
                    os.remove(artifact)
                except OSError as e:
                    log(f"  could not remove {artifact}: {e}")
            else:
                self.registry.touch(stacks, node_name, board)
            for evicted in self.registry.enforce_budget():
                log(f"  evicted {evicted.get('board')} ({evicted.get('stacks')}); "
                    "its rivers will re-solve on demand")
        return {"stacks": publisher.stacks, "node_name": publisher.node_name, "board": board}, entry

    def _publish_rivers(self, publisher: BoardPublisher, artifact: str, run_dir: str, root_dir: str,
                        root_dump: Dict[str, Any], root: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """Publish every river of a board whose tree starts on the turn, the
        way a flop board's every turn is published when it is solved. Returns
        the board's index entry, or None when the tree is too big for that
        (settings.nlhe_whole_tree_max_decisions): its rivers are then served
        on demand, as a flop's are, and nothing here was published.

        `dump-streets --through` stops at the turn, so the rivers are named
        here: each line of the turn street that reaches a deal with decisions
        behind it, times each card left (ht_bundles.deal_seeds). They go a
        line's worth at a time, which bounds the command line and what is
        held in memory between two uploads."""
        decisions = root["metadata"].get("decision_node_count")
        cap = self.settings.nlhe_whole_tree_max_decisions
        if not isinstance(decisions, int) or isinstance(decisions, bool) or decisions > cap:
            log(f"  {decisions} decisions is past the {cap} a turn publishes whole; "
                "its rivers are served on demand")
            return None
        root_entry = next((e for e in root_dump.get("streets") or [] if e.get("seed") == ROOT_SEED), None)
        if root_entry is None:
            raise JobFailed("the turn street is missing from its own dump")
        seeds = deal_seeds(load_street(root_dir, root_entry))
        t0 = time.perf_counter()
        entry: Optional[Dict[str, Any]] = None
        published = 0
        for start in range(0, len(seeds), DEAL_SEED_BATCH):
            batch_dir = os.path.join(run_dir, f"dump-rivers-{start // DEAL_SEED_BATCH}")
            part = extract_from_dump(
                self.engine.dump_streets(artifact, batch_dir, seeds=seeds[start:start + DEAL_SEED_BATCH],
                                         equity=True),
                batch_dir, root_weight=root.get("root_weight"))
            published += len(part["streets"])
            # The root street rides along (the publisher skips it, as already
            # up): the manifest's pot is read off its first node on every pass.
            part["streets"] = {ROOT_SEED: root["streets"][ROOT_SEED], **part["streets"]}
            entry = publisher.publish(part)
            shutil.rmtree(batch_dir, ignore_errors=True)
        log(f"  published {published} river street(s) of {decisions} decision(s) "
            f"in {time.perf_counter() - t0:.1f}s")
        # No line reaches a deal with decisions behind it (every line folds
        # or is all-in): the turn street is the whole board.
        return entry if entry is not None else publisher.publish(root)

    def _solve_and_publish_plo(self, job_id: str, tree: Dict[str, Any], run_dir: str, slot: int,
                               presets: Optional[List[Dict[str, Any]]] = None) -> None:
        """A Pot-Limit Omaha river or turn: solve it, then publish `engine
        spot`'s documents for every decision (plo_spots.py) - a turn's river
        decisions once for each card that can come. Nothing is kept here
        afterwards - the documents are the whole published solve, so the
        artifact lives and dies in the job's run directory - and nothing is
        indexed: the solve is listed for its owner from the job row."""
        street = street_of(tree)
        artifact = os.path.join(run_dir, "solve.hta")
        config = compose_solve_config(
            tree, artifact_path=artifact, settings=self.settings,
            threads=self.settings.threads_for_slot(slot),
            stop_file=os.path.join(run_dir, "STOP"),
        )
        config_path = self._write_config(run_dir, config)
        ok, message, printed = self.engine.dry_run_report(config_path)
        if not ok:
            raise JobFailed(f"the engine refused this tree: {message}")
        decisions = plo_spots.decisions_in_dry_run(printed)
        cap = plo_spots.max_decisions_for(street)
        if decisions is not None and decisions > cap:
            raise JobFailed(
                f"the tree has {decisions} decisions, and this worker publishes at most {cap} for one "
                f"Pot-Limit Omaha solve that starts on the {street}"
                + (" (a turn's count holds its river decisions once for each of the 48 cards)"
                   if street == "turn" else "")
                + "; use fewer bet sizes or raises")

        self.api.report(job_id, status="Solving")
        with self.api.Heartbeat(job_id):
            t0 = time.perf_counter()
            self._solve(config_path, artifact, slot, timeout=self.settings.solve_timeout_secs,
                        on_line=ProgressReporter(
                            self.api, job_id, target_pct=self.settings.accuracy_for(PLO, street)))
            log(f"  solved in {time.perf_counter() - t0:.1f}s")

            self.api.report(job_id, status="Extracting")
            metadata = self.engine.artifact_metadata(artifact)
            if metadata.get("game") != PLO:
                raise JobFailed(f"the solved artifact is a {metadata.get('game')!r} one, not Pot-Limit Omaha")
            shortfall = convergence_shortfall(metadata)
            if shortfall:
                log(f"  not converged: {shortfall}; publishing it marked as such")
            t0 = time.perf_counter()
            own_board = plo_spots.board_cards(tree.get("board"))
            read_level = self._spot_reader(artifact, own_board, run_dir)

            try:
                spots = plo_spots.walk(batch=read_level, workers=max(1, self.settings.spot_workers),
                                       packed=True, ranges=self._range_budget())
            except plo_spots.SpotWalkError as e:
                raise JobFailed(str(e))
            expected = metadata.get("decision_node_count")
            if isinstance(expected, int) and not isinstance(expected, bool) and expected != len(spots):
                raise JobFailed(
                    f"the walk reached {len(spots)} decisions and the artifact holds {expected}, "
                    "so some of the tree would have no document; nothing was published")
            log(f"  read {len(spots)} decision(s) in {time.perf_counter() - t0:.1f}s")

            self.api.report(job_id, status="Uploading")
            t_upload = time.perf_counter()
            layout = self.publish_layout()
            uploads = self._upload_documents(job_id, spots, layout=layout, game=PLO)
            # Last: it is what the API lists the solve from.
            record = plo_spots.solve_record(
                metadata=metadata, lines=list(spots), config=recorded_config(config),
                watcher_id=self.settings.watcher_id,
                solved_utc=datetime.now(timezone.utc).isoformat(),
                ranges=plo_spots.ranged_keys(spots), presets=presets, layout=layout)
            if not upload_json(self.fs, f"{plo_spots.solve_base(job_id)}/solve.json", record):
                raise JobFailed("could not upload solve.json (the solve would not be listed)")
            # The time is what HT_UPLOAD_WORKERS is tuned against: an upload
            # is round trips, not bandwidth, so it follows the number of
            # blobs - a document each in layout 1, a street each in layout 2.
            log(f"  published {len(spots)} decision(s) as {len(uploads)} blob(s), "
                f"{sum(len(d) for _, d in uploads)} bytes, "
                f"under {plo_spots.solve_base(job_id)} in {time.perf_counter() - t_upload:.1f}s "
                f"(layout {layout}, {self.settings.upload_workers} uploader(s))")

    # --- Pot-Limit Omaha helpers ------------------------------------------
    def _range_budget(self, game: str = PLO) -> int:
        """How many decisions of a walk get the whole-range document: the
        setting, or none on an engine from before the response. A hold'em
        decision always has its range (plo_spots.requests_for)."""
        if game == NLHE:
            return plo_spots.ALL_RANGES
        if self.settings.plo_range_decisions <= 0 or not self.engine.spot_has_range():
            return 0
        return self.settings.plo_range_decisions

    def _spot_reader(self, artifact: str, own_board: List[str],
                     run_dir: str) -> Callable[[List[plo_spots.SpotAsk]], List[bytes]]:
        """What a walk reads a slice of a level through: one `engine spot
        --batch` process. The board is named once a line has dealt a card."""
        def request(response: str, where: plo_spots.Spot, limit: Optional[int],
                    weight: Optional[float]) -> Dict[str, Any]:
            dealt = [card for card in (where.turn_card, where.card) if card]
            asked: Dict[str, Any] = {"response": response, "turn_actions": where.turn,
                                     "board": " ".join(own_board + dealt) if dealt else "",
                                     "river_actions": where.river, "limit": limit, "weight_from": weight}
            if where.flop:
                asked["flop_actions"] = where.flop
            return asked

        def read_level(asks: List[plo_spots.SpotAsk]) -> List[bytes]:
            return self.engine.spot_batch(artifact, [request(*ask) for ask in asks], work_dir=run_dir)
        return read_level

    def _street_reader(self, artifact: str, own_board: List[str], run_dir: str,
                       affinity: Optional[List[int]] = None,
                       threads: Optional[int] = None) -> plo_spots.StreetFn:
        """What a walk asks for a whole street at once: one `engine spot
        --street` process, which opens the artifact once where a walk through
        `_spot_reader` opens it for every slice of every tree level. It
        answers None on an engine without the mode, and the walk then reads
        the street through `_spot_reader` as it always did. The engine
        answers the street's documents on as many threads as a level had
        reader processes (HT_SPOT_WORKERS), or on `threads` of them.
        `affinity` pins the process to a slot's cores (a flop's turns, read
        after its solve)."""
        def read_street(start: plo_spots.Spot, documents: List[Dict[str, Any]],
                        max_decisions: int) -> Optional[List[Tuple[str, Dict[str, bytes]]]]:
            dealt = [card for card in (start.turn_card, start.card) if card]
            asked: Dict[str, Any] = dict(
                documents=documents, work_dir=run_dir,
                flop_actions=start.flop, turn_actions=start.turn,
                board=" ".join(own_board + dealt) if dealt else "",
                max_decisions=max_decisions, threads=max(1, threads or self.settings.spot_workers))
            if affinity:
                asked["affinity"] = list(affinity)
            return self.engine.spot_street(artifact, **asked)
        return read_street

    def _read_street(self, artifact: str, own_board: List[str], start: plo_spots.Spot, *,
                     game: str, ranges: int,
                     affinity: Optional[List[int]] = None,
                     threads: Optional[int] = None) -> Dict[str, Dict[str, bytes]]:
        """Every decision of one street of a kept flop artifact, gzipped and
        ready to upload (plo_spots.walk_street), read in a scratch directory
        of its own: streets are read side by side, by requests and by a job
        publishing its turns. `affinity` keeps the whole of it to a CPU
        list - the engine process, and the threads here that gzip what it
        wrote - and `threads` is how many of each it gets (HT_SPOT_WORKERS
        when a request reads a street)."""
        run_dir = self._run_dir(f"street-{next(self._street_runs)}")
        workers = max(1, threads or self.settings.spot_workers)
        try:
            return plo_spots.walk_street(
                self._spot_reader(artifact, own_board, run_dir), start,
                workers=workers, packed=True, ranges=ranges, game=game,
                street_reader=self._street_reader(artifact, own_board, run_dir, affinity, workers),
                on_thread=(lambda: pin_current_thread(affinity)) if affinity else None)
        finally:
            shutil.rmtree(run_dir, ignore_errors=True)

    # --- which streets are up, as far as this process knows ---------------
    @staticmethod
    def _street_name(job_id: str, start: plo_spots.Spot) -> str:
        return f"{job_id}/{plo_spots.street_key(start)}"

    def _street_known_up(self, name: str) -> bool:
        with self._streets_up_guard:
            return name in self._streets_up

    def _note_street_up(self, name: str) -> None:
        with self._streets_up_guard:
            self._streets_up[name] = None
            self._streets_up.move_to_end(name)
            while len(self._streets_up) > STREETS_REMEMBERED:
                self._streets_up.popitem(last=False)

    def publish_layout(self) -> int:
        """The layout a NEW solve's documents are published in
        (plo_spots.py): a street a file once the API has said it reads
        those, a document a blob until then. The API says so in its answer
        to the capabilities report; one from before street files says
        nothing, and is still sent what it reads."""
        return (plo_spots.LAYOUT_STREETS if plo_spots.LAYOUT_STREETS in self._api_layouts
                else plo_spots.LAYOUT)

    def _street_uploads(self, spots: Dict[str, Dict[str, bytes]]) -> int:
        """Uploads at once for ONE street's documents: as many as it has
        decisions, so its whole ranges go up together rather than
        HT_UPLOAD_WORKERS at a time, and never fewer than that setting nor
        more than STREET_UPLOADS_AT_ONCE."""
        return max(1, self.settings.upload_workers, min(len(spots), STREET_UPLOADS_AT_ONCE))

    def _upload_documents(self, job_id: str, spots: Dict[str, Dict[str, bytes]], *,
                          layout: int = plo_spots.LAYOUT,
                          game: Optional[str] = None, quiet: bool = False,
                          at_once: Optional[int] = None) -> List[Tuple[str, bytes]]:
        """Every document of a walk, gzipped, from the upload pool, as the
        layout has them (plo_spots.uploads_for): a blob each, or a file a
        street with the documents kept out of the files going up before any
        street does. Returns what went up. Raises JobFailed naming the first
        failure. `quiet` leaves the packing line out (hundreds of streets
        published one after another say it once, in their own total).
        `at_once` is the pool's size where it is not HT_UPLOAD_WORKERS: one
        street's publishers pass `_street_uploads`."""
        from concurrent.futures import ThreadPoolExecutor

        t0 = time.perf_counter()
        first, then = plo_spots.uploads_for(job_id, spots, layout=layout, game=game)
        if then and not quiet:
            log(f"  packed {len(then)} street file(s) in {time.perf_counter() - t0:.2f}s")

        def put(item: Tuple[str, bytes]) -> Optional[str]:
            path, data = item
            try:
                self.fs.get_file_client(path).upload_data(data, overwrite=True)
                return None
            except Exception as e:  # noqa: BLE001
                return f"{path}: {e}"

        what = "documents" if layout == plo_spots.LAYOUT else "blobs"
        with ThreadPoolExecutor(max_workers=max(1, at_once or self.settings.upload_workers)) as pool:
            for group in (first, then):
                failed = [err for err in pool.map(put, group) if err]
                if failed:
                    raise JobFailed(f"could not upload {len(failed)} of {len(first) + len(then)} {what} "
                                    f"({failed[0]})")
        return first + then

    def _read_blob(self, path: str) -> Optional[bytes]:
        """A blob's bytes, or None when it is not there or cannot be read."""
        try:
            return self.fs.get_file_client(path).download_file().readall()
        except Exception:  # noqa: BLE001
            return None

    def _upload_artifact(self, job_id: str, artifact: str) -> str:
        """The flop artifact, beside its documents: what a worker that does
        not hold it reads a later street from, the same file, so a street
        published tomorrow is the strategy the flop was published from."""
        path = plo_spots.artifact_path(job_id)
        size = os.path.getsize(artifact)
        t0 = time.perf_counter()
        try:
            with open(artifact, "rb") as f:
                self.fs.get_file_client(path).upload_data(f, overwrite=True, length=size, max_concurrency=4)
        except Exception as e:  # noqa: BLE001
            raise JobFailed(f"could not upload the solved artifact ({e}), so its turns and rivers "
                            "could not be read anywhere else")
        log(f"  uploaded the artifact ({size / 1e9:.2f} GB) to {path} in {time.perf_counter() - t0:.1f}s")
        return path

    def _fetch_artifact(self, path: str, target: str) -> None:
        """A flop artifact this worker does not hold, from storage. Written
        to a side file and renamed, so a failed download leaves nothing that
        looks like an artifact."""
        part = target + ".part"
        t0 = time.perf_counter()
        os.makedirs(os.path.dirname(target), exist_ok=True)
        try:
            with open(part, "wb") as f:
                self.fs.get_file_client(path).download_file(max_concurrency=4).readinto(f)
            os.replace(part, target)
        finally:
            if os.path.exists(part):
                os.remove(part)
        log(f"  fetched {path} ({os.path.getsize(target) / 1e9:.2f} GB) in {time.perf_counter() - t0:.1f}s")

    def _solve_and_publish_sampled_flop(self, job_id: str, tree: Dict[str, Any], run_dir: str, slot: int,
                                        *, game: str,
                                        presets: Optional[List[Dict[str, Any]]] = None) -> None:
        """A flop solved on the sampled core - a Pot-Limit Omaha one, or a
        hold'em one of three or more seats: solved to a number of deals, its
        flop decisions published, and the artifact kept here and beside the
        documents, where the turns and rivers are read from when somebody
        deals their card (handle_plo_request). solve.json goes up last, since
        it is what lists the solve. `game` picks the figures (the deals, the
        budget, the tree's ceiling) and the documents a decision has; the
        artifact is kept under the game's name and the job's id."""
        # Three or more seats, of either game, are solved to the multiway
        # figures; a heads-up Pot-Limit Omaha flop to its own.
        multiway = seats_of(tree) >= MULTIWAY_MIN_SEATS
        name = ("multiway Pot-Limit Omaha" if multiway else "Pot-Limit Omaha") if game == PLO \
            else "multiway hold'em"
        max_decisions = MAX_MULTIWAY_DECISIONS if multiway else MAX_PLO_FLOP_DECISIONS
        deals_for = self.settings.multiway_deals_for if multiway else self.settings.plo_flop_deals_for
        kill_secs = self.settings.multiway_kill_secs() if multiway else self.settings.plo_flop_kill_secs()
        board = board_from_tree(tree)
        own_board = plo_spots.board_cards(tree.get("board"))
        key = self.registry.key(game, job_id, board)
        artifact = self.registry.path_for(game, job_id, board)
        with self.registry.pinned(key), self.artifact_lock(key):
            config = compose_solve_config(
                tree, artifact_path=artifact, settings=self.settings,
                threads=self.settings.threads_for_slot(slot),
                stop_file=os.path.join(run_dir, "STOP"),
            )
            config_path = self._write_config(run_dir, config)
            ok, message, printed = self.engine.dry_run_report(config_path)
            if not ok:
                raise JobFailed(f"the engine refused this tree: {message}")
            decisions = plo_spots.decisions_in_dry_run(printed)
            if decisions is not None and decisions > max_decisions:
                raise JobFailed(
                    f"the tree has {decisions} decisions, and this worker solves a {name} flop "
                    f"of at most {max_decisions}; use fewer bet sizes or raises")
            # A street is published whole, the flop now and each later one
            # when its card is dealt: one too long to publish is refused here
            # rather than after the solve (an engine from before the line
            # prints none, and the walk then says so itself).
            streets = plo_spots.streets_in_dry_run(printed) or {}
            longest = max(streets, key=lambda s: streets[s]) if streets else None
            if longest and streets[longest] > plo_spots.MAX_STREET_DECISIONS:
                raise JobFailed(
                    f"the {longest} has up to {streets[longest]} decisions, and this worker publishes "
                    f"at most {plo_spots.MAX_STREET_DECISIONS} for one street; use fewer bet sizes or raises")
            # The deals follow the tree's size, which only the dry run knows.
            cells = plo_spots.cells_in_dry_run(printed)
            deals = deals_for(cells)
            if deals != config["budget"]["iterations"]:
                config["budget"]["iterations"] = deals
                config_path = self._write_config(run_dir, config)
            log(f"  {cells if cells is not None else 'unknown'} storage cells: solving to {deals} deals")

            self.api.report(job_id, status="Solving")
            with self.api.Heartbeat(job_id):
                t0 = time.perf_counter()
                self._solve(config_path, artifact, slot, timeout=kill_secs)
                log(f"  solved in {time.perf_counter() - t0:.1f}s")

                self.api.report(job_id, status="Extracting")
                metadata = self.engine.artifact_metadata(artifact)
                if metadata.get("game") != game:
                    raise JobFailed(f"the solved artifact is a {metadata.get('game')!r} one, not a {game!r} one")
                deals, asked = metadata.get("iterations"), metadata.get("requested_iterations")
                if isinstance(deals, int) and isinstance(asked, int) and deals < asked:
                    log(f"  stopped at {deals} of {asked} deals ({(metadata.get('solved') or {}).get('stopped_reason')}); "
                        "publishing it marked as such")
                t0 = time.perf_counter()
                try:
                    spots = plo_spots.walk_street(self._spot_reader(artifact, own_board, run_dir), plo_spots.Spot(),
                                                  workers=max(1, self.settings.spot_workers), packed=True,
                                                  ranges=self._range_budget(game), game=game,
                                                  street_reader=self._street_reader(artifact, own_board, run_dir))
                except plo_spots.SpotWalkError as e:
                    raise JobFailed(str(e))
                log(f"  read the flop's {len(spots)} decision(s) in {time.perf_counter() - t0:.1f}s")

                self.api.report(job_id, status="Uploading")
                t_upload = time.perf_counter()
                layout = self.publish_layout()
                uploads = self._upload_documents(job_id, spots, layout=layout, game=game,
                                                 at_once=self._street_uploads(spots))
                kept = self._upload_artifact(job_id, artifact)
                record = plo_spots.solve_record(
                    metadata=metadata, lines=list(spots), config=recorded_config(config),
                    watcher_id=self.settings.watcher_id,
                    solved_utc=datetime.now(timezone.utc).isoformat(), street="flop", artifact=kept,
                    ranges=plo_spots.ranged_keys(spots), presets=presets, layout=layout)
                if not upload_json(self.fs, f"{plo_spots.solve_base(job_id)}/solve.json", record):
                    raise JobFailed("could not upload solve.json (the solve would not be listed)")
                plan = self._plan_turns(job_id, spots, game=game, board=board, own_board=own_board,
                                        layout=layout)
                log(f"  published the flop's {len(spots)} decision(s) as {len(uploads)} blob(s) under "
                    f"{plo_spots.solve_base(job_id)} in {time.perf_counter() - t_upload:.1f}s "
                    f"(layout {layout}); "
                    + (f"{len(plan.streets)} turn street(s) to publish once the job is Done, rivers on demand"
                       if plan is not None else "turns and rivers on demand"))
            self.registry.touch(game, job_id, board)
        for evicted in self.registry.enforce_budget():
            log(f"  evicted {evicted.get('board')} ({evicted.get('stacks')}); "
                "it is fetched again or re-solved when next asked for")

    def _plan_turns(self, job_id: str, flop: Dict[str, Dict[str, bytes]], *, game: str, board: str,
                    own_board: List[str], layout: int) -> Optional[TurnPlan]:
        """Note the turn streets a flop job will publish once it is Done
        (`_prepublish_turns`), in the order to publish them, from the flop's
        own documents. None, and nothing noted, where none is published
        ahead: a solve laid out a document a blob (a street there is dozens
        of uploads, which is what a street a file was made to end), a budget
        of nothing, or a flop whose turns cannot be listed - which costs the
        job nothing, since every turn is then read when it is dealt."""
        if layout != plo_spots.LAYOUT_STREETS or not self.settings.prepublishes_turns():
            return None
        try:
            streets = [start for start, _ in plo_spots.turn_streets(flop, game)]
        except plo_spots.SpotWalkError as e:
            log(f"  the flop's turns could not be listed ({e}); each is read when it is dealt")
            return None
        if not streets:
            return None
        plan = TurnPlan(job_id=job_id, game=game, board=board, own_board=list(own_board), streets=streets)
        self._turn_plans[job_id] = plan
        return plan

    def _prepublish_turns(self, plan: TurnPlan, slot: int = 0) -> Dict[str, Any]:
        """Publish a flop solve's turn streets without waiting for anybody to
        deal their card: each one read and uploaded exactly as a street asked
        for on the queue is (a street file, with a Pot-Limit Omaha street's
        whole ranges up before it), in the plan's order - the turns behind
        the flop lines the solve plays most first - until every one is up or
        a budget is spent: settings.turn_prepublish_streets of them, or
        turn_prepublish_seconds. What is left is read when its card is dealt.

        Run by the job's slot once the job is Done, so the flop opens the
        moment it is solved, the solve's measured time is the solve's, and
        the readers have the slot's cores to themselves: they are pinned to
        them, and they leave a fifth of them free, which is what keeps the
        work off the other slot's (settings.turn_reader_threads_for_slot).
        Requests off the queue go on being served meanwhile, on their
        own threads: a street is published under its own lock, so one asked
        for while it is being read here waits for that one street and finds
        it up, and one asked for first is skipped here. Either way it goes up
        once, the same bytes.

        Nothing here can fail the job or refuse a street. A street the engine
        cannot read is skipped and left to be asked for (a request is what
        writes a street's refusal); several in a row, a failed upload or a
        drain end the run, and the turns not up stay on demand. Returns what
        was done, which is also what the log line says."""
        from concurrent.futures import ThreadPoolExecutor

        settings = self.settings
        streets = plan.streets[:max(0, settings.turn_prepublish_streets)]
        readers = max(1, min(settings.turn_readers_for_slot(slot), len(streets) or 1))
        threads = settings.turn_reader_threads_for_slot(slot)
        # A hold'em street's ranges are its strategy; a Pot-Limit Omaha one's
        # are the extra the setting is about.
        ranges = self._range_budget(plan.game) if (plan.game == NLHE or settings.turn_prepublish_ranges) else 0
        affinity = settings.affinity_for_slot(slot)
        done: Dict[str, Any] = {"turns": len(plan.streets), "budget": len(streets), "published": 0,
                                "already_up": 0, "unread": 0, "blobs": 0, "bytes": 0, "ranges": ranges > 0,
                                "readers": readers, "threads": threads, "stopped": None}
        tally = threading.Lock()
        stop = threading.Event()
        failures = [0]
        t0 = time.perf_counter()
        deadline = self._monotonic() + settings.turn_prepublish_seconds
        key = self.registry.key(plan.game, plan.job_id, plan.board)

        def halt(why: str) -> None:
            with tally:
                if done["stopped"] is None:
                    done["stopped"] = why
            stop.set()

        def one(start: plo_spots.Spot) -> None:
            if stop.is_set():
                return
            if self._monotonic() >= deadline:
                return halt(f"the {settings.turn_prepublish_seconds:g}s budget")
            if self.draining():
                return halt("a drain")
            name = self._street_name(plan.job_id, start)
            with self._street_locks.hold(name):
                if self._street_known_up(name):
                    with tally:
                        done["already_up"] += 1
                    return
                try:
                    spots = self._read_street(artifact, plan.own_board, start, game=plan.game,
                                              ranges=ranges, affinity=affinity, threads=threads)
                except (JobFailed, plo_spots.SpotWalkError) as e:
                    with tally:
                        done["unread"] += 1
                        failures[0] += 1
                        often = failures[0] >= TURN_PREPUBLISH_MAX_FAILURES
                    log(f"  [turns] {plan.job_id} {start.describe()}: not read ({e}); left to be asked for")
                    if often:
                        halt(f"{failures[0]} streets in a row that could not be read")
                    return
                try:
                    uploads = self._upload_documents(plan.job_id, spots, layout=plo_spots.LAYOUT_STREETS,
                                                     game=plan.game, quiet=True,
                                                     at_once=self._street_uploads(spots))
                except JobFailed as e:
                    return halt(f"an upload that failed ({e})")
                self._note_street_up(name)
            with tally:
                failures[0] = 0
                done["published"] += 1
                done["blobs"] += len(uploads)
                done["bytes"] += sum(len(data) for _, data in uploads)

        with self.registry.pinned(key):
            artifact = self.registry.lookup(plan.game, plan.job_id, plan.board)
            if artifact is None:
                done["stopped"] = "the artifact is not held here"
            elif streets:
                # The readers' own threads stay on the slot's cores too: they
                # read and gzip what the engine wrote.
                with ThreadPoolExecutor(max_workers=readers, thread_name_prefix="turns",
                                        initializer=lambda: pin_current_thread(affinity)) as pool:
                    list(pool.map(one, streets))
                self.registry.touch(plan.game, plan.job_id, plan.board)
        done["seconds"] = round(time.perf_counter() - t0, 1)
        up = done["published"] + done["already_up"]
        left = done["turns"] - up
        log(f"  [turns] {plan.job_id}: published {done['published']} of {done['turns']} turn street(s) "
            f"as {done['blobs']} blob(s), {done['bytes']} bytes, in {done['seconds']:.1f}s "
            f"({readers} reader(s) on {threads} thread(s) each, whole ranges {'on' if done['ranges'] else 'off'}"
            + (f", {done['already_up']} already up" if done["already_up"] else "")
            + (f", {done['unread']} not read" if done["unread"] else "")
            + (f"; stopped by {done['stopped']}" if done["stopped"] else "")
            + (f"); {left} left to be read when dealt" if left else "); every turn is up"))
        return done

    def _solve_record(self, job_id: str) -> Optional[Dict[str, Any]]:
        """A published flop solve's solve.json, remembered: every street of
        a solve needs it and it never changes once the solve is Done."""
        with self._streets_up_guard:
            record = self._solve_records.get(job_id)
            if record is not None:
                self._solve_records.move_to_end(job_id)
                return record
        record = download_json(self.fs, f"{plo_spots.solve_base(job_id)}/solve.json")
        if isinstance(record, dict) and record.get("street") == "flop" and record.get("artifact"):
            self._remember_solve(job_id, record)
        return record if isinstance(record, dict) else None

    def _remember_solve(self, job_id: str, record: Dict[str, Any]) -> None:
        with self._streets_up_guard:
            self._solve_records[job_id] = record
            self._solve_records.move_to_end(job_id)
            while len(self._solve_records) > SOLVES_REMEMBERED:
                self._solve_records.popitem(last=False)

    def handle_plo_request(self, req: Dict[str, Any]) -> None:
        """Publish one street of a flop solve that was published as documents
        (a Pot-Limit Omaha flop, or a multiway hold'em one; the solve's own
        solve.json says which): every decision of the turn
        after a flop line and its card, or of the river after a turn line and
        its card. It goes up in the layout the solve was published in
        (solve.json `layout`): a document a blob and then the street's
        block.json, or the street's one file, which needs no marker. Raises
        on a transient failure (storage) so the message redelivers; a street
        that cannot be read (the line is not one the tree has) gets a
        block.json carrying the reason, in either layout, which the API
        passes on instead of waiting for ever.

        The whole of it runs under the street's own lock, which the job that
        solved the flop also takes for each turn it publishes ahead
        (`_prepublish_turns`): whichever of the two reaches a street second
        finds it up and does nothing."""
        job_id, start = req["job_id"], req["start"]
        name = self._street_name(job_id, start)
        with self._street_locks.hold(name):
            if self._street_known_up(name):
                log(f"  [plo] {job_id} {start.describe()}: already published")
                return
            marker = plo_spots.block_path(job_id, start)
            if self.fs.get_file_client(marker).exists():
                log(f"  [plo] {job_id} {start.describe()}: already published")
                return
            record = self._solve_record(job_id)
            if not isinstance(record, dict) or record.get("street") != "flop" or not record.get("artifact"):
                log(f"  [plo] {job_id}: not a published flop solve; dropping {start.describe()}")
                return
            layout = record.get("layout", plo_spots.LAYOUT)
            if layout not in plo_spots.LAYOUTS:
                log(f"  [plo] {job_id}: published in layout {layout!r}, which this worker does not write; "
                    f"dropping {start.describe()}")
                return
            # A street a file is up when its file is: whole, since an upload that
            # failed halfway leaves an empty blob behind it.
            if layout == plo_spots.LAYOUT_STREETS and plo_spots.is_street_file(
                    self._read_blob(plo_spots.street_path(job_id, start))):
                self._note_street_up(name)
                log(f"  [plo] {job_id} {start.describe()}: already published")
                return
            own_board = plo_spots.board_cards((record.get("metadata") or {}).get("board"))
            dealt = [c for c in (start.turn_card, start.card) if c]
            if len(own_board) != 3 or any(c in own_board for c in dealt):
                self._refuse_street(marker, f"{' '.join(dealt)} cannot be dealt on {''.join(own_board)}")
                return
            board = "".join(own_board)
            # The game the solve is of: what its artifact is kept under and which
            # documents a decision has. A record from before the key is PLO's.
            game = record.get("game") if record.get("game") in (PLO, NLHE) else PLO
            key = self.registry.key(game, job_id, board)
            with self.registry.pinned(key):
                # The artifact's lock for as long as it takes to find the
                # file or fetch it, and no longer: the pin keeps it here
                # while the street is read, and another street of the same
                # solve is read beside this one.
                with self.artifact_lock(key):
                    artifact = self.registry.lookup(game, job_id, board)
                    if artifact is None:
                        artifact = self.registry.path_for(game, job_id, board)
                        self._fetch_artifact(record["artifact"], artifact)
                t0 = time.perf_counter()
                try:
                    spots = self._read_street(artifact, own_board, start, game=game,
                                              ranges=self._range_budget(game))
                except (JobFailed, plo_spots.SpotWalkError) as e:
                    self._refuse_street(marker, str(e))
                    return
                t_read = time.perf_counter() - t0
                uploads = self._upload_documents(job_id, spots, layout=layout, game=game,
                                                 at_once=self._street_uploads(spots))
                if layout == plo_spots.LAYOUT and not upload_json(self.fs, marker, {
                        "decisions": [k or plo_spots.ROOT_LINE for k in spots],
                        "engine_build": record.get("engine_build"),
                        "published_utc": datetime.now(timezone.utc).isoformat()}):
                    raise RuntimeError(f"could not upload {marker}")
                self._note_street_up(name)
                log(f"  [plo] {job_id} {start.describe()}: {len(spots)} decision(s) as "
                    f"{len(uploads)} blob(s), {sum(len(data) for _, data in uploads)} bytes, in "
                    f"{time.perf_counter() - t0:.1f}s (read {t_read:.1f}s, layout {layout})")
                self.registry.touch(game, job_id, board)
        self.registry.enforce_budget()

    def _refuse_street(self, marker: str, reason: str) -> None:
        log(f"  [plo] {marker}: {reason}")
        if not upload_json(self.fs, marker, {"error": reason}):
            raise RuntimeError(f"could not upload {marker}")

    def slot_loop(self, slot: int) -> None:
        log(f"slot {slot} up (threads {self.settings.threads_for_slot(slot) or 'auto'}, "
            f"cpus {self.settings.affinity_for_slot(slot) or 'any'})")
        lock = self.slot_locks[slot]
        while not self.draining():
            if not lock.acquire(timeout=1.0):
                continue
            job = None
            try:
                if not self.draining():
                    job = self.api.claim_next(SOLVER)
                    if job is not None:
                        self.process_job(job, slot)
            finally:
                lock.release()
            if job is None:
                self._wait(self.settings.claim_poll_secs)
        log(f"slot {slot} stopped claiming (drain)")

    # --- node requests ---------------------------------------------------
    def handle_node_request(self, req: Dict[str, str]) -> None:
        """Serve one on-demand street. Raises on a transient failure so the
        message redelivers; returns on success and on requests that can never
        succeed (no manifest, not an htsolver board).

        One at a time a BOARD: requests are served side by side
        (HT_NODEREQ_WORKERS), and two for one board must not both decide its
        artifact is gone and each take a solve slot to bring it back. Boards
        do not wait for each other."""
        key = self.registry.key(req["stacks"], req["node_name"], req["board"])
        with self._request_locks.get(key):
            self._serve_node_request(req)

    def _serve_node_request(self, req: Dict[str, str]) -> None:
        stacks, node_name, board, node_id = req["stacks"], req["node_name"], req["board"], req["node_id"]
        key = self.registry.key(stacks, node_name, board)
        suffix = node_id_to_suffix(node_id)
        base = board_base_path(stacks, node_name, board)

        # Phase 1: decide, and flag a re-solve so the viewer says so.
        with self.board_lock(key):
            manifest = download_manifest(self.fs, stacks, node_name, board)
            if manifest is None:
                log(f"  [nodereq] no manifest for {board}; dropping {node_id}")
                return
            solver = (manifest.get("engine") or {}).get("solver")
            if solver != SOLVER:
                log(f"  [nodereq] {board} is not an htsolver board ({solver or 'pio'}); refusing {node_id}")
                return
            streets = manifest.setdefault("streets", {})
            if (streets.get(suffix) or {}).get("extracted"):
                log(f"  [nodereq] {board} {node_id}: already extracted")
                return
            # A board's root may be the turn or the river, and then fewer
            # cards can come: none below a river, one below a turn. A request
            # past the river names no street, and must not cost a re-solve.
            root_cards = board_card_count(manifest.get("board") or board)
            if root_cards + deals_in_seed(node_id) > 5:
                log(f"  [nodereq] {board} {node_id}: deals past the river; dropping it")
                return
            # Requests for one board are handled one at a time (the caller
            # holds the board's request lock), so a second request for this
            # board cannot start a second re-solve here; a job re-solving the
            # same coordinates is serialized by the artifact lock instead.
            held = self.registry.lookup(stacks, node_name, board) is not None
            if not held:
                streets[suffix] = {
                    "street": street_of_seed(node_id, root_cards),
                    "file": f"streets/{suffix}.json.gz",
                    "extracted": False,
                    "status": "resolving",
                    "requested_utc": datetime.now(timezone.utc).isoformat(),
                }
                upload_manifest(self.fs, base, manifest)

        record: Optional[Dict[str, Any]] = None
        if not held:
            try:
                record = self._resolve(key, stacks, node_name, board)
            except Exception:
                self._drop_entry(key, stacks, node_name, board, suffix)
                raise

        # Phase 3: extract (and republish when the engine moved).
        with self.registry.pinned(key), self.artifact_lock(key):
            artifact = self.registry.lookup(stacks, node_name, board)
            if artifact is None:
                raise RuntimeError(f"{board}: no artifact after re-solve")
            run_dir = self._run_dir(f"req-{abs(hash((key, node_id))) % 10**10}")
            try:
                dump_dir = os.path.join(run_dir, "dump")
                dump = self.engine.dump_streets(artifact, dump_dir, seeds=[node_id], equity=True)
                ex = extract_from_dump(dump, dump_dir)
                with self.board_lock(key):
                    manifest = download_manifest(self.fs, stacks, node_name, board)
                    if manifest is None:
                        raise RuntimeError(f"{board}: manifest vanished")
                    if record is not None and engine_identity(ex["metadata"]) != (
                            record.get("engine_version"), record.get("engine_build")):
                        manifest = self._republish(manifest, record, ex["metadata"], artifact,
                                                   run_dir, key, suffix, base)
                    streets = manifest.setdefault("streets", {})
                    walk = ex["streets"].get(node_id)
                    if not walk or not walk["views"]:
                        log(f"  [nodereq] {board} {node_id}: no decision nodes; removing the entry")
                        streets.pop(suffix, None)
                        upload_manifest(self.fs, base, manifest)
                        return
                    ctx = context_from_manifest(manifest, "", ex["tree_info"], base_prefix=BASE_PREFIX)
                    bundle = build_street_bundle(node_id, walk["views"], walk["nodes_meta"], ctx, CANONICAL_HANDS)
                    if not upload_street_bundle(self.fs, base, bundle):
                        raise RuntimeError(f"{board}: bundle upload failed for {node_id}")
                    streets[suffix] = street_entry(suffix, bundle["street"], len(walk["views"]))
                    manifest["updated_utc"] = datetime.now(timezone.utc).isoformat()
                    upload_manifest(self.fs, base, manifest)
                    log(f"  [nodereq] {board} {node_id}: extracted {len(walk['views'])} node(s)")
            finally:
                shutil.rmtree(run_dir, ignore_errors=True)
            self.registry.touch(stacks, node_name, board)

    def _drop_entry(self, key: str, stacks: str, node_name: str, board: str, suffix: str) -> None:
        """Undo a 'resolving' flag after a failed re-solve, so the viewer is
        not left waiting on a street nobody is producing."""
        try:
            with self.board_lock(key):
                manifest = download_manifest(self.fs, stacks, node_name, board)
                entry = ((manifest or {}).get("streets") or {}).get(suffix) or {}
                if manifest is not None and entry.get("status") == "resolving":
                    manifest["streets"].pop(suffix, None)
                    upload_manifest(self.fs, board_base_path(stacks, node_name, board), manifest)
        except Exception as e:  # noqa: BLE001
            log(f"  [nodereq] could not clear the resolving flag on {board}: {e}")

    def _resolve(self, key: str, stacks: str, node_name: str, board: str) -> Dict[str, Any]:
        """Re-solve an evicted board, pinned to its recorded iterations, in a
        solve slot. Returns the solve.json record it reproduced."""
        base = board_base_path(stacks, node_name, board)
        record = download_json(self.fs, f"{base}/solve.json")
        if not isinstance(record, dict) or not record.get("config") or not record.get("iterations_run"):
            raise RuntimeError(f"{board}: no usable solve.json; cannot re-solve")
        log(f"  [nodereq] {board}: artifact not held here; re-solving pinned to "
            f"{record['iterations_run']} iterations")
        with self.solve_slot() as slot:
            with self.registry.pinned(key), self.artifact_lock(key):
                if self.registry.lookup(stacks, node_name, board) is not None:
                    return record  # another path produced it while we waited
                artifact = self.registry.path_for(stacks, node_name, board)
                run_dir = self._run_dir(f"resolve-{abs(hash(key)) % 10**10}")
                try:
                    config = pinned_config(record, artifact_path=artifact,
                                           threads=self.settings.threads_for_slot(slot),
                                           stop_file=os.path.join(run_dir, "STOP"))
                    path = self._write_config(run_dir, config)
                    self._solve(path, artifact, slot, timeout=self.settings.solve_timeout_secs + 600)
                finally:
                    shutil.rmtree(run_dir, ignore_errors=True)
                self.registry.touch(stacks, node_name, board)
                self.registry.enforce_budget()
        return record

    def _republish(self, manifest: Dict[str, Any], record: Dict[str, Any], metadata: Dict[str, Any],
                   artifact: str, run_dir: str, key: str, keep_suffix: str, base: str) -> Dict[str, Any]:
        """The engine build moved since this board was published: republish
        flop and turns from the new artifact and drop every river extracted
        from the old one, so no board mixes two engines' output. A board
        whose root is the turn republishes that one street (`--through turn`
        is everything of it down to the turn) and drops its rivers the same
        way; one whose root is the river has only the street being served,
        which is asked for by its seed, since `--through` refuses a root
        past the street it names."""
        board = manifest["board"]
        log(f"  [nodereq] {board}: engine changed ({record.get('engine_version')}/"
            f"{record.get('engine_build')} -> {metadata.get('solver_version')}/"
            f"{metadata.get('engine_build')}); republishing flop and turns")
        streets = manifest.setdefault("streets", {})
        for sfx in [s for s, e in streets.items() if e.get("street") == "river" and s != keep_suffix]:
            streets.pop(sfx, None)
        upload_manifest(self.fs, base, manifest)

        turn_dir = os.path.join(run_dir, "dump-turn")
        full = extract_from_dump(
            self.engine.dump_streets(artifact, turn_dir, seeds=[ROOT_SEED], equity=True)
            if board_card_count(board) >= 5
            else self.engine.dump_streets(artifact, turn_dir, through="turn", equity=True),
            turn_dir)
        # The artifact in hand is a pinned re-solve with no target of its own;
        # the board keeps the one its original solve was measured against, so
        # a board that stopped short still says so after the rebuild.
        budget = (record.get("config") or {}).get("budget") or {}
        publisher = self._board_publisher(board=board, key=key, metadata=full["metadata"],
                                          build_ctx=self._manifest_ctx_builder(manifest),
                                          target_pct=budget.get("target_exploitable_pct"))
        publisher.publish(full)

        version, build = engine_identity(full["metadata"])
        upload_json(self.fs, f"{base}/solve.json", {
            **record, "engine_version": version, "engine_build": build,
            "artifact_bytes": os.path.getsize(artifact),
        })
        return download_manifest(self.fs, manifest["stacks"], manifest["node_name"], board) or manifest

    def _receive_request(self) -> Any:
        """The next message on the request queue, or None when it is empty
        or could not be asked."""
        if self.queue is None:
            return None
        try:
            return self.queue.receive_message(visibility_timeout=self.settings.queue_visibility_secs)
        except Exception as e:  # noqa: BLE001
            log(f"  [nodereq] queue receive failed: {e}")
            return None

    def drain_node_requests_once(self) -> bool:
        """Receive and handle at most one message. True when one was taken.

        One message a receive, as the Pio watcher does: a batch receive under
        the long visibility timeout would let later messages age toward the
        poison threshold while an earlier re-solve runs."""
        msg = self._receive_request()
        if msg is None:
            return False
        self._serve_request(msg)
        return True

    def _serve_request(self, msg: Any) -> None:
        """Handle one received message to its end: served and deleted, parked,
        or left to redeliver. Never raises."""
        content = msg.content or ""
        if (msg.dequeue_count or 0) >= QUEUE_MAX_DEQUEUE:
            log(f"  [nodereq] poison message after {msg.dequeue_count} dequeues; parking: {content[:200]}")
            self._park(msg)
            return
        if is_plo_request(content):
            plo = parse_plo_request(content)
            if plo is None:
                log(f"  [plo] unparseable message; parking: {content[:200]}")
                self._park(msg)
                return
            log(f"  [plo] {plo['job_id']} {plo['start'].describe()}")
            try:
                self.handle_plo_request(plo)
            except Exception as e:  # noqa: BLE001 - redelivers after the visibility timeout
                log(f"  [plo] ERROR for {plo['job_id']}: {e} (message will redeliver)")
                return
            try:
                self.queue.delete_message(msg)
            except Exception as e:  # noqa: BLE001
                log(f"  [plo] failed to delete a handled message: {e}")
            return
        req = parse_node_request(content)
        if req is None:
            log(f"  [nodereq] unparseable message; parking: {content[:200]}")
            self._park(msg)
            return
        log(f"  [nodereq] {req['board']} {req['node_id']}")
        try:
            self.handle_node_request(req)
        except Exception as e:  # noqa: BLE001 - redelivers after the visibility timeout
            log(f"  [nodereq] ERROR for {req['board']} {req['node_id']}: {e} (message will redeliver)")
            return
        try:
            self.queue.delete_message(msg)
        except Exception as e:  # noqa: BLE001
            log(f"  [nodereq] failed to delete a handled message: {e}")

    def _park(self, msg: Any) -> None:
        """Copy to the poison queue, then delete. A failed copy keeps the
        original for redelivery - better retried than silently lost."""
        try:
            if self.poison is not None:
                self.poison.send_message(msg.content)
        except Exception as e:  # noqa: BLE001
            log(f"  [nodereq] failed to park poison message: {e}")
            return
        try:
            self.queue.delete_message(msg)
        except Exception as e:  # noqa: BLE001
            log(f"  [nodereq] failed to delete parked message: {e}")

    def node_request_loop(self) -> None:
        """Receive requests and serve them on a small pool
        (settings.noderequest_workers), so a street does not wait behind
        whatever is being read - another solve's street, or a hold'em board
        waiting for a solve slot to be re-solved in.

        A message is received only when a server is free to take it, one a
        receive, so none sits here hidden from the queue while it ages. An
        empty queue is asked again after settings.noderequest_poll_secs: a
        Storage Queue has no long poll, so that sleep is how long a request
        can wait unseen. A drain stops the receiving and returns once the
        requests in flight are finished."""
        from concurrent.futures import ThreadPoolExecutor

        workers = max(1, self.settings.noderequest_workers)
        free = threading.Semaphore(workers)

        def serve(msg: Any) -> None:
            try:
                self._serve_request(msg)
            except Exception as e:  # noqa: BLE001 - a server never dies of a request
                log(f"  [nodereq] ERROR serving a request: {e} (message will redeliver)")
            finally:
                free.release()

        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="noderequest") as pool:
            while not self.draining():
                if not free.acquire(timeout=0.2):
                    continue  # every server is busy: receive nothing
                msg = self._receive_request()
                if msg is None:
                    free.release()
                    self._wait(self.settings.noderequest_poll_secs)
                    continue
                pool.submit(serve, msg)
            log("node requests stopped receiving (drain)")

    # --- capabilities ----------------------------------------------------
    def engine_capabilities(self) -> Optional[Dict[str, Any]]:
        """The engine's capabilities document, asked once: the binary does not
        change under a running worker (update.ps1 drains it first)."""
        if not self._engine_caps_read:
            self._engine_caps = self.engine.capabilities()
            self._engine_caps_read = True
        return self._engine_caps

    def report_capabilities_once(self) -> bool:
        """Send the report, and keep what the API answered about itself: the
        layouts of a documents solve it reads (`publish_layout`). Never
        raises: what the worker can solve does not depend on anyone having
        heard about it. A report that was not recorded changes nothing - a
        blip is not the API changing its mind - and one that was answered
        with no layouts is an API from before street files."""
        try:
            report = capabilities_report(self.settings, self.engine_capabilities())
            answer = self.api.report_capabilities(report)
        except Exception as e:  # noqa: BLE001
            log(f"  [capabilities] report failed: {e}")
            return False
        if answer is None or answer is False:
            return False
        layouts = api_spot_layouts(answer)
        if layouts != self._api_layouts:
            self._api_layouts = layouts
            log(f"  [capabilities] the API takes documents layout(s) {list(layouts) or '(none named)'}: "
                f"new solves are published in layout {self.publish_layout()}")
        return True

    def capabilities_loop(self) -> None:
        """Report now, then every capabilities_report_secs until the worker
        stops claiming. The repeats are the liveness signal: the API calls the
        solver unavailable once the last report is old."""
        while not self.draining():
            self.report_capabilities_once()
            deadline = time.monotonic() + max(1.0, self.settings.capabilities_report_secs)
            while not self.draining() and time.monotonic() < deadline:
                self._stop.wait(1.0)

    # --- process ---------------------------------------------------------
    def run(self) -> int:
        """Start every slot and the node-request thread; return 0 once a
        drain has let all of them finish their in-flight work."""
        self.clear_stale_drain()
        threads = [
            threading.Thread(target=self.slot_loop, args=(i,), name=f"slot-{i}", daemon=True)
            for i in range(self.settings.solve_slots)
        ]
        if self.queue is not None:
            threads.append(threading.Thread(target=self.node_request_loop, name="noderequests", daemon=True))
        for t in threads:
            t.start()
        # Not one of `threads`: a drain must not wait on a report's timer, and
        # as a daemon it dies with the process.
        threading.Thread(target=self.capabilities_loop, name="capabilities", daemon=True).start()
        try:
            while any(t.is_alive() for t in threads):
                for t in threads:
                    t.join(timeout=0.5)
        except KeyboardInterrupt:
            log("Ctrl+C: stopping after in-flight work (create the drain file to do this remotely)")
            self._stop.set()
            for t in threads:
                t.join()
        log("drained")
        return 0


# =========================
# Process setup
# =========================
class _TeeToLog(io.TextIOBase):
    """A text stream writing to the console and, line by line, to a logger."""

    def __init__(self, stream: Any, logger: logging.Logger) -> None:
        self._stream = stream
        self._logger = logger
        self._buf = ""
        self._lock = threading.Lock()

    def write(self, s: str) -> int:
        self._stream.write(s)
        with self._lock:
            self._buf += s
            while "\n" in self._buf:
                line, self._buf = self._buf.split("\n", 1)
                self._logger.info(line)
        return len(s)

    def flush(self) -> None:
        self._stream.flush()


def setup_logging(log_dir: Optional[str]) -> None:
    """Rotating file logs under HT_LOG_DIR, in addition to stdout."""
    if not log_dir:
        return
    os.makedirs(log_dir, exist_ok=True)
    logger = logging.getLogger("ht_solve_watcher")
    logger.setLevel(logging.INFO)
    logger.propagate = False
    handler = RotatingFileHandler(os.path.join(log_dir, "ht_solve_watcher.log"),
                                  maxBytes=20 * 1024 * 1024, backupCount=10, encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
    logger.addHandler(handler)
    sys.stdout = _TeeToLog(sys.stdout, logger)  # type: ignore[assignment]
    sys.stderr = _TeeToLog(sys.stderr, logger)  # type: ignore[assignment]


def _storage(settings: Settings) -> Tuple[Any, Any, Any]:
    """ADLS file system + node-request queue and its poison sibling.
    Imported here, not at module level, so the module (and its tests) load
    without any Azure SDK."""
    from azure.core.exceptions import ResourceExistsError
    from azure.storage.filedatalake import DataLakeServiceClient
    from azure.storage.queue import QueueClient

    conn = os.getenv("AZURE_STORAGE_CONNECTION_STRING")
    if not conn:
        raise SystemExit("AZURE_STORAGE_CONNECTION_STRING is not set; see watcher/.env.example")
    container = os.getenv("AZURE_STORAGE_CONTAINER", "onlinerangedata")
    fs = DataLakeServiceClient.from_connection_string(conn).get_file_system_client(container)
    main_q = QueueClient.from_connection_string(conn, settings.noderequest_queue_name)
    poison = QueueClient.from_connection_string(conn, f"{settings.noderequest_queue_name}-poison")
    for client in (main_q, poison):
        try:
            client.create_queue()
        except ResourceExistsError:
            pass
    return fs, main_q, poison


def main() -> int:
    try:
        from dotenv import load_dotenv

        load_dotenv(os.path.join(WATCHER_DIR, ".env"))
    except Exception:  # noqa: BLE001 - python-dotenv is optional
        pass
    import api_client

    settings = Settings.from_env()
    setup_logging(settings.log_dir)
    if not api_client.enabled():
        log("HOLDEMTOOLS_API_BASE / WATCHER_API_KEY not set; see watcher/.env.example")
        return 2
    if not os.path.exists(settings.engine_exe):
        log(f"engine binary not found at {settings.engine_exe} (build engine/ or set ENGINE_EXE)")
        return 2
    fs, queue, poison = _storage(settings)
    registry = ArtifactRegistry(settings.artifact_dir, max_gb=settings.artifact_max_gb, ext=".hta")
    log(f"htsolver worker {settings.watcher_id} up: engine {settings.engine_exe}, "
        f"{settings.solve_slots} slot(s), artifacts {settings.artifact_dir} "
        f"(budget {settings.artifact_max_gb:.0f} GB), queue {settings.noderequest_queue_name}, "
        f"drain file {settings.drain_file}")
    log(f"Pot-Limit Omaha: a river to {settings.accuracy_for(PLO)}% of the pot, a turn to "
        f"{settings.accuracy_for(PLO, 'turn')}%, memory limit {settings.memory_limit_for(PLO):g} GB "
        f"(hold'em {settings.memory_limit_gb:g} GB), {settings.spot_workers} spot reader(s)")
    log("a flop's turns: "
        + (f"up to {settings.turn_prepublish_streets} published when it is solved, within "
           f"{settings.turn_prepublish_seconds:g}s, whole ranges {'on' if settings.turn_prepublish_ranges else 'off'}"
           if settings.prepublishes_turns() else "none published ahead (a budget is 0)")
        + f"; requests: {settings.noderequest_workers} at once, an empty queue asked again after "
          f"{settings.noderequest_poll_secs:g}s")
    worker = Worker(fs=fs, api=api_client, engine=EngineCli(settings.engine_exe),
                    registry=registry, settings=settings, queue=queue, poison=poison)
    caps = worker.engine_capabilities()
    if caps is not None:
        engine = caps.get("engine") or {}
        log(f"engine capabilities: {engine.get('version')} build {engine.get('build')}, "
            f"games {', '.join(sorted((caps.get('games') or {}).keys())) or 'none'}; "
            "this pipeline carries " + "; ".join(
                f"{game} at {limits_for(game)['players']['allowed']} players from the "
                f"{limits_for(game)['starting_streets']['allowed']}"
                for game in PIPELINE_LIMITS["games"]["allowed"]))
    return worker.run()


if __name__ == "__main__":
    sys.exit(main())
