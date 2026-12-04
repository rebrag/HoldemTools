"""A solved Pot-Limit Omaha river, published one decision at a time.

A hold'em board is published as schema-4 street bundles, a whole 13x13 grid a
node. A PLO node cannot be: a full-range river is 178,365 hands a seat, so the
selecting and the aggregating happen where the artifact is, and what a browser
is sent is `engine spot`'s three small documents for the one decision it is
looking at (engine/README.md; the monorepo CLAUDE.md, "/plo").

The deployed API has no engine and no artifact. So the worker runs `engine
spot` for EVERY decision of the tree at solve time and uploads what it printed;
the API then serves a stored document where the local path runs the engine.
That is affordable because a river tree is small: measured on the full-range
river, ten decisions are 8 seconds and 150 KB gzipped, thirty-four are 23
seconds and 700 KB.

Layout, under one prefix per job (the job id is the solve's id on /plo):

  plosolutions/{job_id}/solve.json
  plosolutions/{job_id}/spots/{line}/next-actions.json.gz
  plosolutions/{job_id}/spots/{line}/solutions-200.json.gz
  plosolutions/{job_id}/spots/{line}/solutions-1000.json.gz
  plosolutions/{job_id}/spots/{line}/players.json.gz

`{line}` is the river action line as the documents spell it (dash-joined codes,
"X-R20"), and `_root` for the empty line - an underscore is outside the
alphabet of a line, so no request can name it by accident.

The documents are the engine's bytes, gzipped and nothing else: the shape has
one definition, engine/src/io/spot.cpp. The parameters they were asked with
are the ones /plo sends (frontend/src/pages/plo/PloSolutions.tsx) and the ones
the API will serve a stored solve for (backend/Services/PloSolveStore.cs); the
three agree through tests/fixtures/plo_published.json, which this module's
tests write and the backend's read.

Pure apart from the `spot` callable it is handed: no Azure, no subprocess.
"""

from __future__ import annotations

import gzip
import json
import re
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Dict, List, Optional, Tuple

PREFIX = "plosolutions"
#: Version of the layout above; written into solve.json.
LAYOUT = 1
ROOT_LINE = "_root"
#: How many hands a strategy document lists. The page asks for the first and
#: offers the second behind "show more".
HAND_LIMITS: Tuple[int, ...] = (200, 1000)
#: Hands lighter than this are left out of a strategy document, as GTO
#: Wizard's own client asks. The range report is asked without it.
WEIGHT_FROM = 0.01
#: A tree with more decisions than this is refused before it is solved: the
#: documents are computed for every one, at up to a second each.
MAX_DECISIONS = 400

_CODE_RE = re.compile(r"^[A-Za-z0-9.]{1,12}$")
_DRY_RUN_TREE_RE = re.compile(r"tree:\s*\d+\s*nodes\s*\((\d+)\s*decision")

#: (document name, `engine spot --response`, --limit, --weight-from)
REQUESTS: Tuple[Tuple[str, str, Optional[int], Optional[float]], ...] = (
    ("next-actions", "next-actions", None, None),
    *((f"solutions-{n}", "plo", n, WEIGHT_FROM) for n in HAND_LIMITS),
    ("players", "players", None, None),
)

#: spot(response, line, limit, weight_from) -> what `engine spot` printed.
SpotFn = Callable[[str, str, Optional[int], Optional[float]], bytes]


class SpotWalkError(Exception):
    """The walk met something it cannot publish; the message is the user's."""


def solve_base(job_id: str) -> str:
    return f"{PREFIX}/{job_id}"


def spot_path(job_id: str, line: str, document: str) -> str:
    return f"{solve_base(job_id)}/spots/{line or ROOT_LINE}/{document}.json.gz"


def decisions_in_dry_run(text: str) -> Optional[int]:
    """The decision count `engine dry-run` prints ("tree: 27 nodes (10
    decision, 17 terminal)"), or None when the line is not there."""
    m = _DRY_RUN_TREE_RE.search(text or "")
    return int(m.group(1)) if m else None


def child_lines(line: str, next_actions: Dict[str, Any]) -> List[str]:
    """The lines one step past `line` that are themselves decisions on this
    street: every action that neither ends the hand nor deals a card."""
    actions = ((next_actions.get("next_actions") or {}).get("available_actions")) or []
    out: List[str] = []
    for entry in actions:
        action = (entry or {}).get("action") or {}
        if action.get("is_hand_end") or action.get("next_street"):
            continue
        code = action.get("code")
        if not isinstance(code, str) or not _CODE_RE.match(code):
            raise SpotWalkError(f"the solver named an action this pipeline cannot address: {code!r}")
        out.append(f"{line}-{code}" if line else code)
    return out


def _documents(spot: SpotFn, line: str) -> Dict[str, bytes]:
    return {name: spot(response, line, limit, weight) for name, response, limit, weight in REQUESTS}


def walk(spot: SpotFn, *, max_decisions: int = MAX_DECISIONS, workers: int = 4) -> Dict[str, Dict[str, bytes]]:
    """Every decision's documents, {line: {document name: bytes}}, breadth
    first from the root. `spot` is called from up to `workers` threads."""
    out: Dict[str, Dict[str, bytes]] = {}
    level = [""]
    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        while level:
            if len(out) + len(level) > max_decisions:
                raise SpotWalkError(
                    f"the tree has more than {max_decisions} decisions, which is more than this "
                    "worker publishes for one Pot-Limit Omaha solve; use fewer bet sizes or raises")
            nxt: List[str] = []
            for line, docs in zip(level, pool.map(lambda l: _documents(spot, l), level)):
                out[line] = docs
                try:
                    doc = json.loads(docs["next-actions"])
                except ValueError as e:
                    raise SpotWalkError(f"the solver's tree document for {line or 'the root'} is not JSON: {e}")
                nxt.extend(child_lines(line, doc))
            level = nxt
    return out


def pack(document: bytes) -> bytes:
    """Gzipped with no timestamp, so the same document is the same blob."""
    return gzip.compress(document, mtime=0)


def solve_record(*, metadata: Dict[str, Any], lines: List[str], config: Dict[str, Any],
                 watcher_id: str, solved_utc: str) -> Dict[str, Any]:
    """solve.json: what the API lists the solve from (the artifact's own
    metadata, which is all that is left of the artifact once the documents are
    up) and what the documents beside it were asked with."""
    return {
        "layout": LAYOUT,
        "game": metadata.get("game"),
        "metadata": metadata,
        "config": config,
        "documents": {
            "hand_limits": list(HAND_LIMITS),
            "weight_from": WEIGHT_FROM,
            "lines": [line or ROOT_LINE for line in lines],
        },
        "engine_version": metadata.get("solver_version"),
        "engine_build": metadata.get("engine_build"),
        "solved_utc": solved_utc,
        "watcher_id": watcher_id,
    }
