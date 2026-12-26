"""Fakes and contract-shaped fixtures for the htsolver watcher tests.

Nothing here touches Azure, the API or a real engine. The street documents
follow the `engine dump-streets` contract (htsolver solve-jobs plan, section
2) on a toy six-hand universe, small enough to check values by hand.
"""

from __future__ import annotations

import contextlib
import copy
import gzip
import json
import os
import threading
from typing import Any, Dict, List, Optional

from engine_proc import ChildResult

# ---------------------------------------------------------------------------
# Fake ADLS file system
# ---------------------------------------------------------------------------


class FakeFs:
    """Dict-backed stand-in for a DataLake file-system client."""

    def __init__(self) -> None:
        self.files: Dict[str, bytes] = {}
        self.uploads: List[str] = []
        self.history: Dict[str, List[bytes]] = {}
        self._lock = threading.Lock()

    def get_file_client(self, path: str) -> "_FakeFile":
        return _FakeFile(self, path)

    # conveniences for assertions
    def json(self, path: str) -> Any:
        """The blob, parsed. A street file (plo_spots.py, layout 2) reads as
        {member name: parsed document}, in the order it was packed."""
        data = self.files[path]
        if path.endswith(".zip"):
            import plo_spots
            return {name: json.loads(gzip.decompress(member))
                    for name, member in plo_spots.unpack_street(data).items()}
        if path.endswith(".gz"):
            data = gzip.decompress(data)
        return json.loads(data)

    def put_json(self, path: str, obj: Any) -> None:
        self.files[path] = json.dumps(obj).encode("utf-8")

    def versions(self, path: str) -> List[Any]:
        return [json.loads(v) for v in self.history.get(path, [])]


class _FakeFile:
    def __init__(self, fs: FakeFs, path: str) -> None:
        self.fs = fs
        self.path = path

    def upload_data(self, data: Any, overwrite: bool = True, **_: Any) -> None:
        if hasattr(data, "read"):
            data = data.read()
        raw = data.encode("utf-8") if isinstance(data, str) else bytes(data)
        with self.fs._lock:
            self.fs.files[self.path] = raw
            self.fs.uploads.append(self.path)
            self.fs.history.setdefault(self.path, []).append(raw)

    def download_file(self, **_: Any) -> "_FakeFile":
        if self.path not in self.fs.files:
            raise FileNotFoundError(self.path)
        return self

    def readall(self) -> bytes:
        return self.fs.files[self.path]

    def readinto(self, stream: Any) -> int:
        data = self.fs.files[self.path]
        stream.write(data)
        return len(data)

    def exists(self) -> bool:
        return self.path in self.fs.files


# ---------------------------------------------------------------------------
# Fake API (the api_client surface the worker uses)
# ---------------------------------------------------------------------------


class FakeApi:
    def __init__(self, jobs: Optional[List[Dict[str, Any]]] = None) -> None:
        self.jobs = list(jobs or [])
        self.reports: List[Dict[str, Any]] = []
        self.claims: List[str] = []
        self.capability_reports: List[Dict[str, Any]] = []
        # False plays an API from before the capabilities route (a 404).
        self.capabilities_route = True
        # What the API answers a report with (backend SolverController). The
        # layouts are the ones it reads; None plays an API from before street
        # files, whose answer does not name any.
        self.spot_layouts: Optional[List[int]] = [1, 2]
        self._lock = threading.Lock()

    def claim_next(self, solver: str = "pio") -> Optional[Dict[str, Any]]:
        with self._lock:
            self.claims.append(solver)
            return self.jobs.pop(0) if self.jobs else None

    def report(self, job_id: str, status: Optional[str] = None, error: Optional[str] = None,
               heartbeat: bool = False, result: Optional[Dict[str, Any]] = None,
               index_entry: Optional[Dict[str, Any]] = None,
               progress: Optional[Dict[str, Any]] = None, **_: Any) -> bool:
        with self._lock:
            self.reports.append({"job_id": job_id, "status": status, "error": error,
                                 "heartbeat": heartbeat, "result": result,
                                 "index_entry": copy.deepcopy(index_entry),
                                 "progress": copy.deepcopy(progress)})
        return True

    def report_capabilities(self, report: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        with self._lock:
            self.capability_reports.append(copy.deepcopy(report))
        if not self.capabilities_route:
            return None
        answer: Dict[str, Any] = {"ok": True, "staleAfterSeconds": 300}
        if self.spot_layouts is not None:
            answer["spotLayouts"] = list(self.spot_layouts)
        return answer

    @contextlib.contextmanager
    def Heartbeat(self, job_id: str):  # noqa: N802 - mirrors api_client.Heartbeat
        yield

    def statuses(self) -> List[Optional[str]]:
        return [r["status"] for r in self.reports if r["status"]]


# ---------------------------------------------------------------------------
# Fake queue
# ---------------------------------------------------------------------------


class FakeMessage:
    def __init__(self, content: str, dequeue_count: int = 1) -> None:
        self.content = content
        self.dequeue_count = dequeue_count


class FakeQueue:
    def __init__(self, messages: Optional[List[FakeMessage]] = None) -> None:
        self.messages = list(messages or [])
        self.deleted: List[FakeMessage] = []
        self.sent: List[str] = []

    def receive_message(self, visibility_timeout: int = 30) -> Optional[FakeMessage]:
        return self.messages.pop(0) if self.messages else None

    def delete_message(self, msg: FakeMessage) -> None:
        self.deleted.append(msg)

    def send_message(self, content: str) -> None:
        self.sent.append(content)


# ---------------------------------------------------------------------------
# Contract-shaped dump-streets documents
# ---------------------------------------------------------------------------

# The artifact's compact hand dictionary (seat 0's; both seats share it).
HANDS = ["AsAh", "AdAc", "KsKh", "QsJs", "7h6h", "AhKh"]
BOARD = ["8d", "4c", "2c"]
ROOT_POT = 100

METADATA = {
    "board": "8d 4c 2c",
    "pot": ROOT_POT,
    "chip_scale": 1.0,
    "effective_stack": 400,
    "ev_chips": [46.0, 54.0],
    "final_nashconv": 0.4,
    "iterations": 640,
    "config_hash": "abc123",
    "solver_version": "0.1.0",
    "engine_build": "build-1",
    "seats": ["SB", "BTN"],
}


def seat(idx: List[int], reach: List[float], ev: List[float], eq: Optional[List[float]] = None,
         mu: Optional[List[float]] = None) -> Dict[str, Any]:
    out: Dict[str, Any] = {"idx": idx, "reach": reach, "ev": ev}
    if eq is not None:
        out["eq"] = eq
    if mu is not None:
        out["mu"] = mu
    return out


def flop_street() -> Dict[str, Any]:
    """Root decision, an IP decision, a fold terminal, a SPLIT_NODE (check
    through) and an all-in-and-call runout with nothing below it."""
    oop = seat([0, 1, 2], [1.0, 0.5, 0.25], [41.2, 12.0, 30.0], [0.71, 0.33, 0.6], [301.5, 298.0, 280.0])
    ip = seat([3, 4, 5], [1.0, 0.8, 0.6], [20.0, -5.0, 15.5], [0.4, 0.2, 0.55], [300.0, 250.0, 220.0])
    return {
        "seed": "r:0", "street": "flop", "board": list(BOARD),
        "nodes": [
            {"id": "r:0", "node_id": 0, "kind": "decision", "actor": 0, "pot": ROOT_POT,
             "commit": [0, 0], "actions": ["c", "b50"], "children": ["r:0:c", "r:0:b50"],
             "seats": [oop, ip],
             # [action][position in the actor's idx list]
             "strategy": [[0.2, 0.8, 0.5], [0.8, 0.2, 0.5]],
             "action_ev": [[40.0, 11.0, 29.0], [42.0, 13.0, 31.0]]},
            {"id": "r:0:c", "node_id": 1, "kind": "decision", "actor": 1, "pot": ROOT_POT,
             "commit": [0, 0], "actions": ["c"], "children": ["r:0:c:c"],
             "seats": [seat([0, 1, 2], [0.2, 0.4, 0.125], [5.0, 6.0, 7.0], [0.7, 0.3, 0.6], [1, 1, 1]),
                       seat([3, 4, 5], [1.0, 0.8, 0.6], [20.0, -5.0, 15.5], [0.4, 0.2, 0.55], [1, 1, 1])],
             "strategy": [[1.0, 1.0, 1.0]], "action_ev": [[20.0, -5.0, 15.5]]},
            {"id": "r:0:c:c", "node_id": 2, "kind": "chance", "has_decisions": True},
            {"id": "r:0:b50", "node_id": 3, "kind": "decision", "actor": 1, "pot": ROOT_POT,
             "commit": [50, 0], "actions": ["f", "c"], "children": ["r:0:b50:f", "r:0:b50:c"],
             "seats": [seat([0, 1, 2], [0.8, 0.1, 0.125], [60.0, 50.0, 55.0], [0.8, 0.5, 0.6], [1, 1, 1]),
                       seat([3, 4, 5], [1.0, 0.8, 0.6], [10.0, -50.0, 5.0], [0.3, 0.1, 0.4], [1, 1, 1])],
             "strategy": [[0.3, 0.9, 0.5], [0.7, 0.1, 0.5]],
             "action_ev": [[0.0, 0.0, 0.0], [12.0, -60.0, 6.0]]},
            {"id": "r:0:b50:f", "node_id": 4, "kind": "terminal", "terminal": "fold"},
            {"id": "r:0:b50:c", "node_id": 5, "kind": "chance", "has_decisions": False},
        ],
    }


def turn_street() -> Dict[str, Any]:
    return {
        "seed": "r:0:c:c:Th", "street": "turn", "board": BOARD + ["Th"],
        "nodes": [
            {"id": "r:0:c:c:Th", "node_id": 10, "kind": "decision", "actor": 0, "pot": ROOT_POT,
             "commit": [0, 0], "actions": ["c"], "children": ["r:0:c:c:Th:c"],
             "seats": [seat([0, 1], [0.2, 0.4], [5.0, 6.0], [0.7, 0.3], [1, 1]),
                       seat([3, 4, 5], [1.0, 0.8, 0.6], [20.0, -5.0, 15.5], [0.4, 0.2, 0.55], [1, 1, 1])],
             "strategy": [[1.0, 1.0]], "action_ev": [[5.0, 6.0]]},
            {"id": "r:0:c:c:Th:c", "node_id": 11, "kind": "decision", "actor": 1, "pot": ROOT_POT,
             "commit": [0, 0], "actions": ["c"], "children": ["r:0:c:c:Th:c:c"],
             "seats": [seat([0, 1], [0.2, 0.4], [5.0, 6.0], [0.7, 0.3], [1, 1]),
                       seat([3, 4, 5], [1.0, 0.8, 0.6], [20.0, -5.0, 15.5], [0.4, 0.2, 0.55], [1, 1, 1])],
             "strategy": [[1.0, 1.0, 1.0]], "action_ev": [[20.0, -5.0, 15.5]]},
            {"id": "r:0:c:c:Th:c:c", "node_id": 12, "kind": "chance", "has_decisions": True},
        ],
    }


RIVER_SEED = "r:0:c:c:Th:c:c:3d"


def river_street(seed: str = RIVER_SEED) -> Dict[str, Any]:
    return {
        "seed": seed, "street": "river", "board": BOARD + ["Th", seed.split(":")[-1]],
        "nodes": [
            {"id": seed, "node_id": 20, "kind": "decision", "actor": 0, "pot": ROOT_POT,
             "commit": [0, 0], "actions": ["c"], "children": [seed + ":c"],
             "seats": [seat([0, 1], [0.2, 0.4], [5.0, 6.0], [1.0, 0.0], [1, 1]),
                       seat([3, 4, 5], [1.0, 0.8, 0.6], [20.0, -5.0, 15.5], [0.0, 0.0, 1.0], [1, 1, 1])],
             "strategy": [[1.0, 1.0]], "action_ev": [[5.0, 6.0]]},
            {"id": seed + ":c", "node_id": 21, "kind": "terminal", "terminal": "showdown"},
        ],
    }


# A board whose tree STARTS on the turn or the river (a heads-up hold'em
# tree from /solver on four or five cards): the root street is `r:0` there,
# and a river is one dealt card below a turn root.
TURN_ROOT_BOARD = BOARD + ["Th"]
RIVER_ROOT_BOARD = BOARD + ["Th", "3d"]
TURN_ROOT_RIVER_SEED = "r:0:c:c:3d"


def turn_root_street() -> Dict[str, Any]:
    """The turn street of a turn-rooted tree: a check-through that reaches
    the river with decisions behind it, a bet that is folded to, and a bet
    called all-in, whose runout has nothing to decide."""
    doc = flop_street()
    doc["street"], doc["board"] = "turn", list(TURN_ROOT_BOARD)
    return doc


def turn_root_river(seed: str) -> Dict[str, Any]:
    """One river of that tree: `seed` is a chance node of the turn street
    plus the card dealt."""
    doc = river_street(seed)
    doc["board"] = TURN_ROOT_BOARD + [seed.split(":")[-1]]
    return doc


def river_root_street() -> Dict[str, Any]:
    """The only street of a river-rooted tree."""
    doc = river_street("r:0")
    doc["board"] = list(RIVER_ROOT_BOARD)
    return doc


def root_metadata(board: List[str], decisions: int) -> Dict[str, Any]:
    return {**METADATA, "board": " ".join(board), "decision_node_count": decisions}


def empty_street(seed: str) -> Dict[str, Any]:
    """A street the engine wrote with no decision node (nothing to show)."""
    return {"seed": seed, "street": "river", "board": BOARD + ["Th", seed.split(":")[-1]], "nodes": []}


def write_dump(out_dir: str, streets: List[Dict[str, Any]], metadata: Optional[Dict[str, Any]] = None
               ) -> Dict[str, Any]:
    """Write a dump-streets output directory exactly as the contract says."""
    os.makedirs(out_dir, exist_ok=True)
    entries = []
    for doc in streets:
        name = doc["seed"].replace(":", ".") + ".json"
        with open(os.path.join(out_dir, name), "w", encoding="utf-8") as f:
            json.dump(doc, f)
        entries.append({
            "seed": doc["seed"], "street": doc["street"], "board": doc["board"],
            "decision_nodes": sum(1 for n in doc["nodes"] if n.get("kind") == "decision"),
            "file": name,
        })
    top = {"metadata": dict(metadata or METADATA), "hands": list(HANDS), "streets": entries}
    with open(os.path.join(out_dir, "streets.json"), "w", encoding="utf-8") as f:
        json.dump(top, f)
    return top


# ---------------------------------------------------------------------------
# Fake engine
# ---------------------------------------------------------------------------


# What a solve prints, in the engine's own format (engine/src/main.cpp): a
# header, one line per checkpoint, the stop reason.
SOLVE_LINES = [
    "solve id abc123",
    "iter 25  nashconv 9.6  exploitable 4.8 (4.8% of pot)  ev 44.1 55.9  elapsed 0.4 s",
    "iter 50  nashconv 0.38  exploitable 0.19 (0.19% of pot)  ev 46 54  elapsed 0.8 s",
    "target_exploitable_pct reached",
    "wrote artifact",
]


def engine_capabilities_fixture() -> Dict[str, Any]:
    """Real `engine capabilities` output (tests/fixtures/engine_capabilities.json;
    regenerate with `engine.exe capabilities` when the document changes)."""
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures",
                        "engine_capabilities.json")
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


class FakeEngine:
    """dry_run / solve / dump_streets over the toy street documents.

    `solve` writes a small artifact at the config's output.path and records
    the config it was given; `dump_streets` answers from the documents above
    with `metadata` (so a test can change the engine build between calls).
    """

    def __init__(self, *, dry_ok: bool = True, dry_message: str = "",
                 solve_exit: int = 0, metadata: Optional[Dict[str, Any]] = None,
                 rivers: Optional[Dict[str, Dict[str, Any]]] = None,
                 solve_gate: Optional[threading.Event] = None,
                 root_street: str = "flop") -> None:
        # The street the artifact's tree starts on. "turn" and "river" play
        # a later-street root: `r:0` is that street, `--through` refuses a
        # street before it as the real engine does, and on a turn root every
        # other seed is a river.
        self.root_street = root_street
        self.dry_ok = dry_ok
        self.dry_message = dry_message
        self.solve_exit = solve_exit
        self.metadata = dict(metadata or METADATA)
        self.rivers = rivers or {RIVER_SEED: river_street()}
        self.solve_gate = solve_gate
        self.solve_configs: List[Dict[str, Any]] = []
        self.dumps: List[Dict[str, Any]] = []
        self.calls: List[str] = []
        # What `engine capabilities` printed: real output, committed as a
        # fixture. None plays an engine build from before the command.
        self.capabilities_doc: Optional[Dict[str, Any]] = engine_capabilities_fixture()
        self.capability_calls = 0
        # The Pot-Limit Omaha path: what `dry-run` printed, the artifact's
        # metadata, the toy tree `spot` walks, and every spot call made.
        self.dry_text = "tree: 15 nodes (6 decision, 9 terminal)\n"
        self.plo_metadata: Dict[str, Any] = copy.deepcopy(PLO_METADATA)
        self.plo_tree: Dict[str, List[Dict[str, Any]]] = copy.deepcopy(PLO_SPOT_TREE)
        # Set (PLO_TURN_SPOT_TREE) to play an artifact that starts on the
        # turn: these are its turn decisions, and `plo_tree` is the river it
        # reaches after every card.
        self.plo_turn_tree: Optional[Dict[str, List[Dict[str, Any]]]] = None
        # Set (PLO_FLOP_SPOT_TREE) to play an artifact that starts on the
        # flop: these are its flop decisions, `plo_turn_tree` the turn after
        # each card and `plo_tree` the river.
        self.plo_flop_tree: Optional[Dict[str, List[Dict[str, Any]]]] = None
        self.spot_error: Optional[Exception] = None
        # Whether `spot` has the whole-range response. False plays an engine
        # from before it, which is never asked for one.
        self.has_range = False
        self.spots: List[Dict[str, Any]] = []
        # The size of every `spot_batch` call, in the order they were made.
        self.batches: List[int] = []
        # Whether `spot` reads a street in one process (`--street`). False
        # plays an engine from before it, which is asked a level at a time;
        # `streets` is every street asked for that way.
        self.has_street = False
        self.streets: List[Dict[str, Any]] = []
        # Called at the start of every `spot_street` with the street asked
        # for (flop line, turn line, board): a test's way to hold a read
        # open, or to fail one.
        self.street_gate: Optional[Any] = None
        # flop line -> {action code: how often it is taken there}: what the
        # flop's documents then say (`_said`). Empty, they say nothing, and
        # the worker takes a decision's actions as equally likely.
        self.frequencies: Dict[str, Dict[str, float]] = {}
        self._spot_lock = threading.Lock()

    def capabilities(self) -> Optional[Dict[str, Any]]:
        self.capability_calls += 1
        return copy.deepcopy(self.capabilities_doc)

    def dry_run(self, config_path: str):
        self.calls.append("dry_run")
        return self.dry_ok, self.dry_message

    def dry_run_report(self, config_path: str):
        self.calls.append("dry_run")
        return self.dry_ok, self.dry_message, self.dry_text

    def artifact_metadata(self, artifact: str) -> Dict[str, Any]:
        self.calls.append("metadata")
        assert os.path.exists(artifact), "metadata of a missing artifact"
        return copy.deepcopy(self.plo_metadata)

    def spot(self, artifact: str, response: str, *, turn_actions: str = "", board: str = "",
             river_actions: str = "", limit: Optional[int] = None,
             weight_from: Optional[float] = None, flop_actions: str = "") -> bytes:
        """One decision of the toy tree. `next-actions` is shaped as the
        engine's; the other two echo what they were asked, which is what a
        test of the publishing wants to see. A turn artifact answers a turn
        line until `board` names the river card, as the engine does."""
        assert os.path.exists(artifact), "spot on a missing artifact"
        asked: Dict[str, Any] = {"response": response, "line": river_actions,
                                 "limit": limit, "weight_from": weight_from}
        if flop_actions:
            asked["flop"] = flop_actions
        if turn_actions:
            asked["turn"] = turn_actions
        if board:
            asked["board"] = board
        with self._spot_lock:
            self.spots.append(dict(asked))
        if self.spot_error is not None:
            raise self.spot_error
        if self.plo_flop_tree is not None:
            actions, game = self._flop_spot(flop_actions, turn_actions, river_actions, board)
        elif self.plo_turn_tree is None:
            assert not turn_actions and not board, "a river artifact has no turn line and deals no card"
            actions, game = self.plo_tree[river_actions], {"board": PLO_BOARD_KEY}
        elif board:
            cards = board.split()
            assert cards[:4] == PLO_TURN_BOARD.split() and len(cards) == 5, board
            assert any(a["code"] == turn_actions.split("-")[-1] and a["next_street"]
                       for a in self.plo_turn_tree[turn_actions.rpartition("-")[0]]), turn_actions
            actions = self.plo_tree[river_actions]
            game = {"board": "".join(cards), "current_street": {"type": "RIVER"}}
        else:
            assert not river_actions, "a river line before its card"
            actions = self.plo_turn_tree[turn_actions]
            game = {"board": PLO_TURN_BOARD.replace(" ", ""), "current_street": {"type": "TURN"}}
        if response == "next-actions":
            doc: Dict[str, Any] = {"next_actions": {
                "available_actions": [{"action": dict(a)} for a in actions], "game": game}}
        else:
            doc = {"asked": asked}
            said = self._said(response, flop_actions, turn_actions, river_actions, board)
            if said is not None:
                doc.update(said)
        return (json.dumps(doc, separators=(",", ":")) + "\n").encode("utf-8")

    def _said(self, response: str, flop: str, turn: str, river: str, board: str) -> Optional[Dict[str, Any]]:
        """How often each action of a FLOP decision is taken, where a test
        set `frequencies` for its line, in the document the engine says it
        in: a Pot-Limit Omaha decision's top-hands document, a hold'em one's
        whole range (one hand, held whole)."""
        if self.plo_flop_tree is None or len(board.split()) > 3 or turn or river:
            return None
        shares = self.frequencies.get(flop)
        if shares is None:
            return None
        if response == "plo":
            return {"action_solutions": [{"action": {"code": code}, "overall_frequency": share}
                                         for code, share in shares.items()]}
        if response == "range":
            return {"range": {"actions": list(shares), "weight": [1_000_000], "weight_unit": 1e-06,
                              "frequency": [[round(share * 10_000)] for share in shares.values()],
                              "frequency_unit": 0.0001}}
        return None

    def _flop_spot(self, flop: str, turn: str, river: str, board: str):
        """A flop artifact's decision, as the engine resolves it: the flop
        line, then the turn card and line, then the river card and line. A
        line that is not one is refused as the engine refuses it."""
        from ht_solve_watcher import JobFailed

        cards = board.split()
        assert not cards or cards[:3] == PLO_FLOP_BOARD.split(), board

        def closes(tree: Dict[str, List[Dict[str, Any]]], line: str) -> bool:
            head, _, last = line.rpartition("-")
            return any(a["code"] == last and a["next_street"] for a in tree.get(head, []))

        def street(name: str) -> Dict[str, Any]:
            return {"board": "".join(cards or PLO_FLOP_BOARD.split()), "current_street": {"type": name}}

        if len(cards) <= 3:
            if turn or river or flop not in self.plo_flop_tree:
                raise JobFailed(f"engine spot failed on flop {flop} (exit 1): no such line")
            return self.plo_flop_tree[flop], street("FLOP")
        if not closes(self.plo_flop_tree, flop):
            raise JobFailed(f"engine spot failed on flop {flop} (exit 1): the flop is not closed")
        if len(cards) == 4:
            if river or turn not in (self.plo_turn_tree or {}):
                raise JobFailed(f"engine spot failed on turn {turn} (exit 1): no such line")
            return self.plo_turn_tree[turn], street("TURN")
        if not closes(self.plo_turn_tree or {}, turn) or river not in self.plo_tree:
            raise JobFailed(f"engine spot failed on river {river} (exit 1): no such line")
        return self.plo_tree[river], street("RIVER")

    def spot_has_range(self) -> bool:
        return self.has_range

    def spot_batch(self, artifact: str, requests: List[Dict[str, Any]], *, work_dir: str) -> List[bytes]:
        """`engine spot --batch`: the same answers `spot` gives, asked all at
        once, as the engine's batch form is held to."""
        with self._spot_lock:
            self.batches.append(len(requests))
        return [self.spot(artifact, **request) for request in requests]

    def spot_street(self, artifact: str, *, documents: List[Dict[str, Any]], work_dir: str,
                    flop_actions: str = "", turn_actions: str = "", board: str = "",
                    max_decisions: int = 0, threads: int = 0, affinity: Optional[List[int]] = None):
        """`engine spot --street`: one street of the toy flop tree, walked as
        the engine walks it - breadth first, an action that ends the hand or
        deals a card not followed - each decision with the documents asked,
        the answers `spot` gives. None plays an engine without the mode.
        `affinity` is noted where a caller pinned the read (a flop's turns,
        read after its solve on the slot's own cores)."""
        import plo_spots

        if not self.has_street:
            return None
        if self.street_gate is not None:
            self.street_gate(flop_actions, turn_actions, board)
        with self._spot_lock:
            asked: Dict[str, Any] = {"flop": flop_actions, "turn": turn_actions, "board": board,
                                     "documents": [d["name"] for d in documents],
                                     "max_decisions": max_decisions, "threads": threads}
            if affinity is not None:
                asked["affinity"] = list(affinity)
            self.streets.append(asked)
        cards = len(board.split())
        street = "river" if cards == 5 else "turn" if cards == 4 else "flop"

        def address(line: str) -> Dict[str, Any]:
            if street == "flop":
                return {"flop_actions": line}
            if street == "turn":
                return {"flop_actions": flop_actions, "turn_actions": line, "board": board}
            return {"flop_actions": flop_actions, "turn_actions": turn_actions, "river_actions": line,
                    "board": board}

        found: List[Any] = []
        lines = [""]
        at = 0
        while at < len(lines):
            line = lines[at]
            docs = {d["name"]: self.spot(artifact, d["response"], limit=d.get("limit"),
                                         weight_from=d.get("weight_from"), **address(line))
                    for d in documents if at < d.get("first", len(lines))}
            for entry in json.loads(docs["next-actions"])["next_actions"]["available_actions"]:
                action = entry["action"]
                if not (action.get("is_hand_end") or action.get("next_street")):
                    lines.append(f"{line}-{action['code']}" if line else action["code"])
            if max_decisions and len(lines) > max_decisions:
                raise plo_spots.SpotWalkError(plo_spots.street_too_long(street, max_decisions))
            found.append((line, docs))
            at += 1
        return found

    def solve(self, config_path: str, *, timeout: float, affinity=None, on_line=None) -> ChildResult:
        self.calls.append("solve")
        with open(config_path, "r", encoding="utf-8") as f:
            config = json.load(f)
        self.solve_configs.append(config)
        if self.solve_gate is not None:
            self.solve_gate.wait(10)
        if self.solve_exit == 0:
            path = config["output"]["path"]
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "wb") as f:
                f.write(b"HTA0" * 256)
            lines = list(SOLVE_LINES)
        else:
            lines = ["error: out of memory"]
        # As run_streamed does: every line reaches the callback as it arrives.
        for line in lines:
            if on_line is not None:
                on_line(line)
        return ChildResult(self.solve_exit, lines)

    def dump_streets(self, artifact: str, out_dir: str, *, through=None, seeds=None, equity=True):
        self.calls.append(f"dump:{through or ','.join(seeds or [])}")
        self.dumps.append({"through": through, "seeds": list(seeds or []), "equity": equity})
        assert os.path.exists(artifact), "dump-streets on a missing artifact"
        if self.root_street != "flop":
            return write_dump(out_dir, self._later_root_docs(through, seeds or []), self.metadata)
        if through == "flop":
            docs = [flop_street()]
        elif through == "turn":
            docs = [flop_street(), turn_street()]
        else:
            docs = [self.rivers.get(s) or empty_street(s) for s in seeds or []]
        return write_dump(out_dir, docs, self.metadata)

    def _later_root_docs(self, through: Optional[str], seeds: List[str]) -> List[Dict[str, Any]]:
        order = ["flop", "turn", "river"]
        if through is not None:
            if order.index(through) < order.index(self.root_street):
                # engine/src/io/dump_streets.cpp, word for word.
                raise RuntimeError(f"engine dump-streets failed (exit 1): error: --through {through} "
                                   f"is before this artifact's root street ({self.root_street})")
            return [turn_root_street()]
        root = turn_root_street if self.root_street == "turn" else river_root_street
        return [root() if s == "r:0" else self.rivers.get(s) or turn_root_river(s) for s in seeds]


# ---------------------------------------------------------------------------
# A Pot-Limit Omaha river (the toy tree FakeEngine.spot walks)
# ---------------------------------------------------------------------------

PLO_BOARD_KEY = "AhKd7c4s2d"
PLO_TREE = {
    "schema": 1, "game": "plo", "board": "Ah Kd 7c 4s 2d", "pot": 2000, "chip_scale": 100,
    "players": [{"seat": "BB", "stack": 8000, "range": "AsAdKsKh,QsQdJsJd,Tc9c8c7s"},
                {"seat": "BTN", "stack": 8000, "range": "AcAdQcQd,KsKc7d7h,5s3s6h6d"}],
    "bet_sizing": {"river": {"oop": {"bets": [50], "raises": [100]},
                             "ip": {"bets": [50], "raises": [100]},
                             "allin_threshold": 0.9, "max_raises": 1}},
    "preflop_aggressor": "none",
}
PLO_BLOB_PATH = ("gametrees/2026/12/04/uid1/folder=80BB_80BTN/"
                 "101500_sa=0123456789abcdef_line=Root_pos=BTN_icm=0.json")


def _plo_action(code: str, *, ends: bool = False, deals: bool = False) -> Dict[str, Any]:
    return {"code": code, "is_hand_end": ends, "next_street": deals}


# line -> the actions there. Six decisions: the root, a check, a bet after
# either, and the raise each bet can be answered with. A fold or a call ends the hand; so
# does checking behind.
PLO_SPOT_TREE: Dict[str, List[Dict[str, Any]]] = {
    "": [_plo_action("X"), _plo_action("R10")],
    "X": [_plo_action("X", ends=True), _plo_action("R10")],
    "R10": [_plo_action("F", ends=True), _plo_action("C", ends=True), _plo_action("R40")],
    "X-R10": [_plo_action("F", ends=True), _plo_action("C", ends=True), _plo_action("R40")],
    "R10-R40": [_plo_action("F", ends=True), _plo_action("C", ends=True)],
    "X-R10-R40": [_plo_action("F", ends=True), _plo_action("C", ends=True)],
}
PLO_LINES = ["", "X", "R10", "X-R10", "R10-R40", "X-R10-R40"]

PLO_METADATA = {
    "game": "plo", "board": "Ah Kd 7c 4s 2d", "pot": 2000, "chip_scale": 100,
    "seats": ["BB", "BTN"], "stacks": [8000, 8000],
    "decision_node_count": len(PLO_LINES), "iterations": 75,
    "solver_version": "0.1.0", "engine_build": "build-1",
    "final_exploitable_pct_pot": 0.11,
    "solved": {"target_exploitable_pct": 0.2, "reached": True, "stopped_reason": "budget",
               "last_exploitable_pct_pot": 0.11},
}


# The same spot one street earlier: a tree that starts on the turn. Six turn
# decisions, three of whose lines see a river (check-check, bet-call and
# check-bet-call), and the river above after each of the 48 cards, which the
# engine's tree holds as one subtree a card: 6 + 3 x 48 x 6 = 870 decisions.
# Calling the raise is all-in, which ends the hand with no river decision.
PLO_TURN_BOARD = "Ah Kd 7c 4s"
PLO_TURN_TREE = {
    **PLO_TREE, "board": PLO_TURN_BOARD,
    "bet_sizing": {"turn": {"oop": {"bets": [50], "raises": [100]},
                            "ip": {"bets": [50], "raises": [100]},
                            "allin_threshold": 0.9, "max_raises": 1},
                   "river": PLO_TREE["bet_sizing"]["river"]},
}
PLO_TURN_SPOT_TREE: Dict[str, List[Dict[str, Any]]] = {
    "": [_plo_action("X"), _plo_action("R10")],
    "X": [_plo_action("X", deals=True), _plo_action("R10")],
    "R10": [_plo_action("F", ends=True), _plo_action("C", deals=True), _plo_action("R40")],
    "X-R10": [_plo_action("F", ends=True), _plo_action("C", deals=True), _plo_action("R40")],
    "R10-R40": [_plo_action("F", ends=True), _plo_action("C", ends=True)],
    "X-R10-R40": [_plo_action("F", ends=True), _plo_action("C", ends=True)],
}
PLO_TURN_LINES = ["", "X", "R10", "X-R10", "R10-R40", "X-R10-R40"]
PLO_TURN_DEALS = ["X-X", "R10-C", "X-R10-C"]
PLO_TURN_NODES = len(PLO_TURN_LINES) + len(PLO_TURN_DEALS) * 48 * len(PLO_LINES)
PLO_TURN_METADATA = {**PLO_METADATA, "board": PLO_TURN_BOARD, "decision_node_count": PLO_TURN_NODES}


def turn_engine(**kw: Any) -> "FakeEngine":
    """A FakeEngine whose artifact starts on the turn."""
    engine = FakeEngine(**kw)
    engine.plo_turn_tree = copy.deepcopy(PLO_TURN_SPOT_TREE)
    engine.plo_metadata = copy.deepcopy(PLO_TURN_METADATA)
    engine.dry_text = f"tree: 2180 nodes ({PLO_TURN_NODES} decision, 1307 terminal)\n"
    return engine


# The same spot two streets earlier: a tree that starts on the FLOP, solved on
# the sampled core. Its flop is the turn tree's shape one street up, its turn
# after each card is the turn tree's turn, and its river the river above. Only
# the flop is published with the job; a turn or a river when it is asked for.
PLO_FLOP_BOARD = "Ah Kd 7c"
PLO_FLOP_TREE = {
    **PLO_TREE, "board": PLO_FLOP_BOARD,
    "bet_sizing": {"flop": PLO_TURN_TREE["bet_sizing"]["turn"],
                   "turn": PLO_TURN_TREE["bet_sizing"]["turn"],
                   "river": PLO_TREE["bet_sizing"]["river"]},
}
PLO_FLOP_SPOT_TREE = copy.deepcopy(PLO_TURN_SPOT_TREE)
PLO_FLOP_LINES = list(PLO_TURN_LINES)
PLO_FLOP_DEALS = list(PLO_TURN_DEALS)
PLO_FLOP_METADATA = {
    "game": "plo", "board": PLO_FLOP_BOARD, "pot": 2000, "chip_scale": 100,
    "seats": ["BB", "BTN"], "stacks": [8000, 8000],
    "decision_node_count": 41_502, "iterations": 1_000_000, "requested_iterations": 1_000_000,
    "solver_version": "0.1.0", "engine_build": "build-1", "export": "bucketed",
    "hand_abstraction": True, "per_hand_ev": False, "final_exploitable_pct_pot": None,
    "sampled": {"hero": "pinned", "update": "external", "batch": 4096, "lanes": 20, "seed": 1},
    "abstraction": {"preset": "monker_plo", "method": "levels"},
    "solved": {"target_exploitable_pct": None, "reached": None, "stopped_reason": "budget",
               "last_exploitable_pct_pot": None},
}
PLO_FLOP_BLOB_PATH = ("gametrees/2026/12/07/uid1/folder=80BB_80BTN/"
                      "002000_sa=fedcba9876543210_line=Root_pos=BTN_icm=0.json")


def flop_engine(**kw: Any) -> "FakeEngine":
    """A FakeEngine whose artifact starts on the flop."""
    engine = FakeEngine(**kw)
    engine.plo_flop_tree = copy.deepcopy(PLO_FLOP_SPOT_TREE)
    engine.plo_turn_tree = copy.deepcopy(PLO_TURN_SPOT_TREE)
    engine.plo_metadata = copy.deepcopy(PLO_FLOP_METADATA)
    engine.dry_text = "tree: 90000 nodes (41502 decision, 48498 terminal)\n"
    return engine


# ---------------------------------------------------------------------------
# A gametree blob the API would write
# ---------------------------------------------------------------------------

ENGINE_TREE = {
    "schema": 1, "game": "nlhe", "board": "8d 4c 2c", "pot": ROOT_POT, "chip_scale": 1,
    "players": [{"seat": "SB", "stack": 400, "range": "AA,KK"},
                {"seat": "BTN", "stack": 400, "range": "QJs,76s,AKs"}],
    "bet_sizing": {"flop": {"oop": {"bets": [50]}, "ip": {"bets": [50]}}, "turn": {}, "river": {}},
    "preflop_aggressor": "none",
}

BLOB_PATH = "gametrees/2026/11/16/uid1/folder=400SB_400BTN/Root_Call_pos=SB_icm=0.json"
STACKS = "400SB_400BTN"
NODE_NAME = "Root_Call_pos=SB_icm=0"
BOARD_KEY = "8d4c2c"
BASE = f"piosolutions/{STACKS}/{NODE_NAME}/{BOARD_KEY}"


def plo_gametree_blob(**overrides: Any) -> Dict[str, Any]:
    """What the API writes for a standalone Pot-Limit Omaha upload: no Pio
    text, and everything else derived from the tree."""
    blob = {
        "Text": "",
        "EngineTree": copy.deepcopy(PLO_TREE),
        "Solver": "htsolver",
        "AlivePositions": ["BB", "BTN"],
        "ActingPos": "BTN",
        "Line": ["Root"],
        "IsICM": False,
        "Seats": [{"Pos": "BB", "Name": "BB", "StackChips": 8000},
                  {"Pos": "BTN", "Name": "BTN", "StackChips": 8000}],
        "BigBlind": None,
        "ChipScale": None,
    }
    blob.update(overrides)
    return blob


def gametree_blob(**overrides: Any) -> Dict[str, Any]:
    blob = {
        "Text": "#Board#8d 4c 2c\n#Pot#100\n",
        "EngineTree": copy.deepcopy(ENGINE_TREE),
        "Solver": "htsolver",
        "AlivePositions": ["SB", "BTN"],
        "ActingPos": "SB",
        "Line": ["Root", "Call"],
        "IsICM": False,
        "Seats": [{"Pos": "SB", "Name": "Hero", "StackChips": 400, "Hero": True, "Cards": ["As", "Ah"]},
                  {"Pos": "BTN", "Name": "Villain", "StackChips": 400}],
        "BigBlind": 2,
        "ChipScale": 1,
    }
    blob.update(overrides)
    return blob
