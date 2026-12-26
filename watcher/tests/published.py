"""What the tests of a published documents solve share: the two layouts a
worker writes (plo_spots.py), where each one's committed fixture is kept, and
how a fake file system's blobs are read into one.

A fixture is `{"job_id", "files": {path: content}}`: real engine output through
the worker's own publishing code. A JSON blob is held parsed, and a street
file as `{member name: parsed document}`, so a change to a document shows as
a diff of that document. `tests/fixtures/` holds a street a file (layout 2);
`tests/fixtures/layout1/` holds the same five solves a document a blob, which
is what every solve published before 2026-12-26 looks like and what a worker
still writes for an API from before street files. The backend suite serves
both (backend/Tests, `Fixtures/watcher/`).
"""

import os
from typing import Any, Callable, Dict, Optional

import plo_spots

LAYOUTS = plo_spots.LAYOUTS
_FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures")


def fixture_path(name: str, layout: int) -> str:
    """The committed fixture `name` (a file name) in one layout."""
    if layout == plo_spots.LAYOUT:
        return os.path.join(_FIXTURES, "layout1", name)
    return os.path.join(_FIXTURES, name)


def api_reads(worker: Any, layout: int) -> None:
    """Have the API tell this worker what it reads, the way it does: in its
    answer to a capabilities report. Layout 1 is an API from before street
    files, which names no layouts at all."""
    worker.api.spot_layouts = None if layout == plo_spots.LAYOUT else [plo_spots.LAYOUT, layout]
    assert worker.report_capabilities_once() is True
    assert worker.publish_layout() == layout


def publish_ahead(worker: Any, job_id: str, tree: Dict[str, Any], start: Any) -> None:
    """Have a worker put ONE turn street of a flop it has solved up the way a
    flop's turns go up once its job is Done (Worker._prepublish_turns),
    without anybody asking for it. The fixtures' street-file layout holds its
    turn published this way and the older layout holds the same turn read
    off the queue, so the test that holds the two fixtures to each other
    (test_street_files.py) is also what says a turn published ahead is the
    turn a request reads; tests/test_turn_prepublish.py holds the run a job
    makes by itself, its order and its budgets."""
    from ht_solve_watcher import TurnPlan

    own_board = plo_spots.board_cards(tree["board"])
    # A budget of this one street, whatever the job itself was run with (the
    # fixtures' jobs publish none ahead, so that the fixture holds one turn
    # and not all of them).
    budget = worker.settings.turn_prepublish_streets
    worker.settings.turn_prepublish_streets = 1
    try:
        done = worker._prepublish_turns(TurnPlan(
            job_id=job_id, game=tree.get("game") or plo_spots.NLHE, board="".join(own_board),
            own_board=own_board, streets=[start]))
    finally:
        worker.settings.turn_prepublish_streets = budget
    assert done["published"] == 1 and done["stopped"] is None, done


def snapshot(fs: Any, keep: Optional[Callable[[str], bool]] = None) -> Dict[str, Any]:
    """Everything a worker published under plosolutions/ but its artifact, as
    a fixture holds it."""
    return {path: fs.json(path) for path in sorted(fs.files)
            if path.startswith(plo_spots.PREFIX + "/") and not path.endswith(".hta")
            and (keep is None or keep(path))}


def document(files: Dict[str, Any], job_id: str, key: str, name: str, *,
             layout: int, game: Optional[str] = None) -> Any:
    """One document of one decision out of a fixture's (or a snapshot's)
    files, wherever the layout keeps it. KeyError when it is not there."""
    path, member = plo_spots.locate(job_id, key, name, layout=layout, game=game)
    return files[path] if member is None else files[path][member]


def has_document(files: Dict[str, Any], job_id: str, key: str, name: str, *,
                 layout: int, game: Optional[str] = None) -> bool:
    try:
        document(files, job_id, key, name, layout=layout, game=game)
        return True
    except KeyError:
        return False


def street_files(files: Dict[str, Any]) -> Dict[str, Any]:
    """The street files among a fixture's files."""
    return {path: members for path, members in files.items() if path.endswith(plo_spots.STREET_EXT)}


def trees(files: Dict[str, Any]) -> Dict[Any, Any]:
    """Every tree document (`next-actions`) among a fixture's files, keyed by
    where it is: the documents a fresh publication is held to, since the tree
    is the part of a solve that does not move with its numbers."""
    found: Dict[Any, Any] = {}
    for path, content in files.items():
        if path.endswith("/next-actions.json.gz"):
            found[path] = content
        elif path.endswith(plo_spots.STREET_EXT):
            found.update({(path, member): doc for member, doc in content.items()
                          if member.endswith("/next-actions.json.gz")})
    return found


def load(name: str, layout: int) -> Dict[str, Any]:
    import json
    with open(fixture_path(name, layout), "r", encoding="utf-8") as f:
        return json.load(f)


def write(name: str, layout: int, job_id: str, files: Dict[str, Any],
          archives: Optional[Dict[str, bytes]] = None) -> None:
    """Write a fixture (UPDATE_FIXTURES=1). `archives` are street files as
    the worker uploaded them, byte for byte, kept in base64 beside their
    parsed form: what holds the API's reader to the bytes a worker writes."""
    import base64
    import json
    content: Dict[str, Any] = {"job_id": job_id, "files": files}
    if archives:
        content["archives"] = {path: base64.b64encode(data).decode("ascii")
                               for path, data in sorted(archives.items())}
    path = fixture_path(name, layout)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(content, f, indent=1, sort_keys=True)
        f.write("\n")
