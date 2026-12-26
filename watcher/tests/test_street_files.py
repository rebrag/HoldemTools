"""A street published as one file (plo_spots.py, layout 2).

Layout 1 uploads a blob a document, which for an exact Pot-Limit Omaha turn is
6,752 uploads; layout 2 packs every document of a street into one archive and
uploads that. What a reader is served does not change: a member of a street
file is the gzipped document layout 1 uploads, byte for byte, and these tests
hold the two to each other on every kind of tree.

The worker writes street files only once the API has said it reads them, in
its answer to the capabilities report, and a solve stays in the layout it was
published in. Everything here runs on the fakes; the committed fixtures
(tests/published.py) hold the same things to real engine output, and the
backend suite serves both layouts from them.
"""

import gzip
import json
import zipfile

import pytest

import api_client
import plo_spots
import published
from artifact_registry import ArtifactRegistry
from ht_fakes import (
    PLO_FLOP_BLOB_PATH, PLO_FLOP_LINES, PLO_FLOP_TREE, PLO_LINES, PLO_TURN_DEALS, PLO_TURN_LINES,
    FakeApi, FakeEngine, FakeFs, FakeMessage, FakeQueue, flop_engine, plo_gametree_blob, turn_engine,
)
from ht_solve_watcher import Settings, Worker, api_spot_layouts
from plo_spots import Spot
from test_multiway import BLOB_PATH as MW_BLOB_PATH, MW_TREE, mw_engine
from test_plo_job import JOB_ID, TURN_JOB_ID, _job, _turn_job

FLOP_JOB_ID = "5b0c2e1a-7d3f-4a9b-8c6e-0f1d2a3b4c5d"
DOCUMENTS = ("next-actions", "solutions-200", "solutions-1000", "players")
STREETS = plo_spots.LAYOUT_STREETS


def _worker(tmp_path, *, engine=None, fs=None, queue=None, layout=STREETS, **kw):
    """A worker whose API has said which layout it reads (None: nothing yet).
    It publishes none of a flop's turns ahead: these tests are of a street
    read when it is asked for, and tests/test_turn_prepublish.py holds the
    turns a flop publishes by itself (the same streets, byte for byte)."""
    kw.setdefault("turn_prepublish_streets", 0)
    settings = Settings(engine_exe="engine.exe", artifact_dir=str(tmp_path / "artifacts"),
                        work_dir=str(tmp_path / "work"), watcher_id="m13001", claim_poll_secs=0.01, **kw)
    worker = Worker(fs=fs or FakeFs(), api=FakeApi(), engine=engine or FakeEngine(),
                    registry=ArtifactRegistry(settings.artifact_dir, max_gb=1, ext=".hta"),
                    settings=settings, queue=queue)
    if layout is not None:
        published.api_reads(worker, layout)
    return worker, worker.fs


def _done(worker, job):
    worker.process_job(job)
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"], worker.api.reports[-1]


def _flop_job(fs, tree=None, blob_path=PLO_FLOP_BLOB_PATH, **blob):
    fs.put_json(blob_path, plo_gametree_blob(EngineTree=tree or PLO_FLOP_TREE, **blob))
    return {"id": FLOP_JOB_ID, "blobPath": blob_path, "attemptCount": 1}


def _mw_job(fs):
    return _flop_job(fs, MW_TREE, MW_BLOB_PATH, AlivePositions=[p["seat"] for p in MW_TREE["players"]],
                     ActingPos="BTN",
                     Seats=[{"Pos": p["seat"], "Name": p["seat"], "StackChips": p["stack"]}
                            for p in MW_TREE["players"]])


def _message(kind="plo", **fields):
    return FakeMessage(json.dumps({"kind": kind, "job_id": FLOP_JOB_ID, **fields}))


def _under(fs, job_id):
    """What is published under a job, in the order it went up, less the artifact."""
    base = plo_spots.solve_base(job_id) + "/"
    return [p for p in fs.uploads if p.startswith(base) and not p.endswith(".hta")]


def _members(fs, path):
    return plo_spots.unpack_street(fs.files[path])


# --------------------------------------------------------- where a decision is

# (a decision, its street's name in the layout, its line on that street)
PLACES = [
    (Spot(), "_root", ""),                                       # the root of any tree
    (Spot(river="X-R10"), "_root", "X-R10"),                     # a river tree's decision
    (Spot(turn="X-R10"), "_root", "X-R10"),                      # a turn tree's turn
    (Spot(turn="X-X", card="2h"), "_turn/X-X/2h", ""),           # ... and its river
    (Spot(turn="X-X", card="2h", river="R10"), "_turn/X-X/2h", "R10"),
    (Spot(flop="X"), "_root", "X"),                              # a flop tree's flop
    (Spot(flop="X-X", turn_card="2h"), "_flop/X-X/2h", ""),      # ... its turn
    (Spot(flop="X-X", turn_card="2h", turn="X-R5.63"), "_flop/X-X/2h", "X-R5.63"),
    (Spot(flop="X-X", turn_card="2h", turn="X-X", card="9s"), "_flop/X-X/2h/_turn/X-X/9s", ""),
    (Spot(flop="X-X", turn_card="2h", turn="X-X", card="9s", river="X"), "_flop/X-X/2h/_turn/X-X/9s", "X"),
]


@pytest.mark.parametrize("where, street, line", PLACES)
def test_every_decision_is_on_one_street_and_a_street_is_one_file(where, street, line):
    start = plo_spots.street_start(where)
    assert plo_spots.street_key(start) == street
    assert plo_spots.street_line(where) == line
    # A street's first decision is its own start, at the top of its file.
    assert plo_spots.street_start(start) == start and plo_spots.street_line(start) == ""
    assert plo_spots.street_path("j", start) == f"plosolutions/j/streets/{street}.zip"
    key = plo_spots.key_of(where)
    assert plo_spots.locate("j", key, "players", layout=STREETS) == (
        f"plosolutions/j/streets/{street}.zip", f"{line or '_root'}/players.json.gz")
    # Layout 1 is a blob a document, as it always was.
    assert plo_spots.locate("j", key, "players") == (plo_spots.spot_path("j", key, "players"), None)


def test_an_omaha_range_stays_a_blob_and_a_holdem_range_goes_in_the_file():
    key = plo_spots.key_of(Spot(flop="X-X", turn_card="2h", turn="X"))
    blob = (plo_spots.spot_path("j", key, "range"), None)
    assert plo_spots.locate("j", key, "range", layout=STREETS, game="plo") == blob
    assert plo_spots.locate("j", key, "range", layout=STREETS) == blob
    assert plo_spots.locate("j", key, "range", layout=STREETS, game="nlhe") == (
        "plosolutions/j/streets/_flop/X-X/2h.zip", "X/range.json.gz")
    assert not plo_spots.in_street_file("range", "plo") and plo_spots.in_street_file("range", "nlhe")
    assert plo_spots.in_street_file("solutions-200", "plo")


# ------------------------------------------------------------------- the file

def test_a_street_file_holds_its_members_as_they_are_and_says_nothing_else():
    documents = {"next-actions": plo_spots.pack(b'{"a":1}\n'), "players": plo_spots.pack(b'{"b":2}\n')}
    data = plo_spots.pack_street([("", documents), ("X-R10", {"players": documents["players"]})])
    members = plo_spots.unpack_street(data)
    assert list(members) == ["_root/next-actions.json.gz", "_root/players.json.gz", "X-R10/players.json.gz"]
    assert members["_root/next-actions.json.gz"] == documents["next-actions"]
    assert gzip.decompress(members["X-R10/players.json.gz"]) == b'{"b":2}\n'
    # Stored, not deflated again: a member's bytes are in the file as they
    # are, so they can be handed on without being unpacked.
    with zipfile.ZipFile(__import__("io").BytesIO(data)) as archive:
        assert {info.compress_type for info in archive.infolist()} == {zipfile.ZIP_STORED}
        assert {info.date_time for info in archive.infolist()} == {(1980, 1, 1, 0, 0, 0)}
    assert all(member in data for member in members.values())
    # No clock and no host in it: the same street is the same blob.
    assert plo_spots.pack_street([("", documents), ("X-R10", {"players": documents["players"]})]) == data


@pytest.mark.parametrize("data", [None, b"", b"not a zip", b"PK\x05\x06" + b"\x00" * 18])
def test_bytes_that_are_not_a_whole_street_are_not_a_street_that_is_up(data):
    """An upload shows as an empty blob until its bytes are committed; an
    archive with nothing in it is no street either."""
    assert plo_spots.is_street_file(data) is False


def test_uploads_for_is_a_blob_a_document_or_a_file_a_street():
    packed = {name: plo_spots.pack(name.encode()) for name in (*DOCUMENTS, "range")}
    spots = {plo_spots.key_of(where): dict(packed)
             for where in (Spot(), Spot(turn="X"), Spot(turn="X-X", card="2h"), Spot(turn="X-X", card="2h", river="X"))}

    first, then = plo_spots.uploads_for("j", spots)
    assert then == [] and len(first) == 4 * 5
    assert first[0] == ("plosolutions/j/spots/_root/next-actions.json.gz", packed["next-actions"])

    first, then = plo_spots.uploads_for("j", spots, layout=STREETS, game="plo")
    # The ranges first, each the blob it was; then a file a street.
    assert [path for path, _ in first] == [
        f"plosolutions/j/spots/{key}/range.json.gz"
        for key in ("_root", "_turn/X", "_turn/X-X/2h/_root", "_turn/X-X/2h/X")]
    assert [path for path, _ in then] == ["plosolutions/j/streets/_root.zip", "plosolutions/j/streets/_turn/X-X/2h.zip"]
    assert list(plo_spots.unpack_street(then[0][1])) == [
        f"{line}/{name}.json.gz" for line in ("_root", "X") for name in DOCUMENTS]

    # A hold'em street keeps its ranges inside.
    first, then = plo_spots.uploads_for("j", spots, layout=STREETS, game="nlhe")
    assert first == [] and "X/range.json.gz" in plo_spots.unpack_street(then[0][1])
    with pytest.raises(ValueError):
        plo_spots.uploads_for("j", spots, layout=3)


# ------------------------------------------------- what the API said it reads

def test_a_worker_writes_street_files_only_once_the_api_has_said_it_reads_them(tmp_path):
    worker, _ = _worker(tmp_path, layout=None)
    # Nothing heard yet: the layout every API reads.
    assert worker.publish_layout() == plo_spots.LAYOUT

    worker.api.spot_layouts = [1, 2]
    assert worker.report_capabilities_once() is True
    assert worker.publish_layout() == STREETS

    # An API from before street files answers the report and names no layouts.
    worker.api.spot_layouts = None
    assert worker.report_capabilities_once() is True
    assert worker.publish_layout() == plo_spots.LAYOUT

    # One that reads only layout 1, and one that reads a layout this worker
    # does not write yet.
    for said, writes in (([1], plo_spots.LAYOUT), ([1, 2, 3], STREETS), ([3], plo_spots.LAYOUT)):
        worker.api.spot_layouts = said
        assert worker.report_capabilities_once() is True
        assert worker.publish_layout() == writes


def test_a_report_that_was_not_recorded_does_not_change_the_layout(tmp_path):
    worker, _ = _worker(tmp_path)
    assert worker.publish_layout() == STREETS
    # A 404, a blip: the API has not changed its mind, it has not been heard.
    worker.api.capabilities_route = False
    assert worker.report_capabilities_once() is False
    assert worker.publish_layout() == STREETS

    def boom(report):
        raise RuntimeError("socket closed")

    worker.api.report_capabilities = boom
    assert worker.report_capabilities_once() is False
    assert worker.publish_layout() == STREETS


def test_the_answer_is_read_only_where_it_says_layouts():
    assert api_spot_layouts({"ok": True, "spotLayouts": [1, 2]}) == (1, 2)
    for answer in ({"ok": True}, {}, True, None, {"spotLayouts": "2"}, {"spotLayouts": None}):
        assert api_spot_layouts(answer) == ()
    assert api_spot_layouts({"spotLayouts": [1, "2", True, 2.0, 2]}) == (1, 2)


def test_the_client_hands_back_what_the_api_answered(monkeypatch):
    class Resp:
        status_code = 200
        text = ""

        def __init__(self, body):
            self._body = body

        def json(self):
            if isinstance(self._body, Exception):
                raise self._body
            return self._body

    class Http:
        def __init__(self, body):
            self.body = body

        def post(self, url, **kw):
            return Resp(self.body)

    for body, answer in (({"ok": True, "staleAfterSeconds": 300, "spotLayouts": [1, 2]},
                          {"ok": True, "staleAfterSeconds": 300, "spotLayouts": [1, 2]}),
                         (ValueError("not json"), {}), ([1, 2], {}), (None, {})):
        monkeypatch.setattr(api_client, "_http", Http(body))
        assert api_client.report_capabilities({"watcherId": "w"}) == answer


# --------------------------------------------------- a river, a turn: at Done

def test_a_river_goes_up_as_one_file_and_then_solve_json(tmp_path):
    worker, fs = _worker(tmp_path)
    _done(worker, _job(fs))
    base = f"plosolutions/{JOB_ID}"
    assert _under(fs, JOB_ID) == [f"{base}/streets/_root.zip", f"{base}/solve.json"]
    assert list(_members(fs, f"{base}/streets/_root.zip")) == [
        f"{line or '_root'}/{name}.json.gz" for line in PLO_LINES for name in DOCUMENTS]
    record = fs.json(f"{base}/solve.json")
    assert record["layout"] == 2
    # The decisions are listed as they always were: a key names a decision,
    # whichever blob it is in.
    assert record["documents"]["lines"] == ["_root", "X", "R10", "X-R10", "R10-R40", "X-R10-R40"]
    assert not [p for p in fs.files if "/spots/" in p or p.endswith("block.json")]


def test_a_rivers_whole_ranges_stay_blobs_and_go_up_before_its_file(tmp_path):
    engine = FakeEngine()
    engine.has_range = True
    worker, fs = _worker(tmp_path, engine=engine)
    _done(worker, _job(fs))
    base = f"plosolutions/{JOB_ID}"
    went_up = _under(fs, JOB_ID)
    ranges = [f"{base}/spots/{line or '_root'}/range.json.gz" for line in PLO_LINES]
    assert sorted(went_up[:len(ranges)]) == sorted(ranges)
    assert went_up[len(ranges):] == [f"{base}/streets/_root.zip", f"{base}/solve.json"]
    assert not [m for m in _members(fs, f"{base}/streets/_root.zip") if "range" in m]
    assert fs.json(f"{base}/solve.json")["documents"]["ranges"] == [line or "_root" for line in PLO_LINES]


def test_a_turn_is_a_file_for_the_turn_and_one_for_each_river(tmp_path):
    engine = turn_engine()
    engine.has_range = True
    worker, fs = _worker(tmp_path, engine=engine)
    _done(worker, _turn_job(fs))
    base = f"plosolutions/{TURN_JOB_ID}"
    board = "Ah Kd 7c 4s".split()
    cards = [c for c in plo_spots.DECK if c not in board]
    streets = [f"{base}/streets/_root.zip"] + [
        f"{base}/streets/_turn/{deal}/{card}.zip" for deal in PLO_TURN_DEALS for card in cards]
    ranges = [f"{base}/spots/{'_turn/' + line if line else '_root'}/range.json.gz" for line in PLO_TURN_LINES]
    went_up = _under(fs, TURN_JOB_ID)
    # 870 decisions in 145 files, where layout 1 uploads 3,486 documents.
    assert len(streets) == 145 and sorted(went_up) == sorted(streets + ranges + [f"{base}/solve.json"])
    assert went_up[-1] == f"{base}/solve.json"
    assert max(went_up.index(p) for p in ranges) < min(went_up.index(p) for p in streets)
    # The turn's file is the turn's own decisions; a river's is that river's.
    assert list(_members(fs, f"{base}/streets/_root.zip")) == [
        f"{line or '_root'}/{name}.json.gz" for line in PLO_TURN_LINES for name in DOCUMENTS]
    assert list(_members(fs, f"{base}/streets/_turn/R10-C/Qs.zip")) == [
        f"{line or '_root'}/{name}.json.gz" for line in PLO_LINES for name in DOCUMENTS]
    asked = json.loads(gzip.decompress(_members(fs, f"{base}/streets/_turn/R10-C/Qs.zip")["X-R10/players.json.gz"]))
    assert asked["asked"] == {"response": "players", "line": "X-R10", "limit": None, "weight_from": None,
                              "turn": "R10-C", "board": "Ah Kd 7c 4s Qs"}
    assert len(fs.json(f"{base}/solve.json")["documents"]["lines"]) == 870


def _spot_blobs(fs, job_id):
    """A layout-1 publication's documents: {(key, document name): bytes}."""
    prefix = f"plosolutions/{job_id}/spots/"
    found = {}
    for path, data in fs.files.items():
        if path.startswith(prefix) and path.endswith(".json.gz"):
            key, _, name = path[len(prefix):-len(".json.gz")].rpartition("/")
            found[("" if key == "_root" else key, name)] = data
    return found


def _read(fs, job_id, key, name, game):
    path, member = plo_spots.locate(job_id, key, name, layout=STREETS, game=game)
    return fs.files[path] if member is None else _members(fs, path)[member]


@pytest.mark.parametrize("make, job, job_id", [(FakeEngine, _job, JOB_ID), (turn_engine, _turn_job, TURN_JOB_ID)],
                         ids=["river", "turn"])
def test_a_street_file_holds_the_blobs_layout_1_uploads_byte_for_byte(tmp_path, make, job, job_id):
    """The same job published both ways: every document layout 1 uploads is
    read back out of layout 2, the same bytes, and layout 2 holds nothing
    else. That is the whole of what changes."""
    stores = {}
    for layout in published.LAYOUTS:
        engine = make()
        engine.has_range = True
        worker, fs = _worker(tmp_path / str(layout), engine=engine, layout=layout)
        _done(worker, job(fs))
        stores[layout] = fs
    blobs = _spot_blobs(stores[plo_spots.LAYOUT], job_id)
    assert blobs and any(name == "range" for _, name in blobs)
    for (key, name), data in blobs.items():
        assert _read(stores[STREETS], job_id, key, name, "plo") == data, (key, name)
    held = sum(len(_members(stores[STREETS], p)) for p in stores[STREETS].files if p.endswith(".zip"))
    apart = len(_spot_blobs(stores[STREETS], job_id))
    assert held + apart == len(blobs)
    one, two = (stores[n].json(f"plosolutions/{job_id}/solve.json") for n in published.LAYOUTS)
    assert (one.pop("layout"), two.pop("layout")) == (1, 2)
    one.pop("solved_utc"), two.pop("solved_utc")
    assert one == two


def test_a_street_file_that_cannot_be_uploaded_fails_the_job_and_lists_nothing(tmp_path):
    class Flaky(FakeFs):
        def get_file_client(self, path):
            client = super().get_file_client(path)
            if path.endswith("/streets/_root.zip"):
                def boom(data, overwrite=True):
                    raise OSError("503 from storage")
                client.upload_data = boom
            return client

    worker, fs = _worker(tmp_path, fs=Flaky())
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Failed"]
    assert "could not upload 1 of 1 blobs" in worker.api.reports[-1]["error"]
    assert f"plosolutions/{JOB_ID}/solve.json" not in fs.files


# ------------------------------------------------- a flop, and a street on demand

def _flop(tmp_path, *, messages=(), ranges=True, engine=None, **kw):
    engine = engine or flop_engine()
    engine.has_range = ranges
    worker, fs = _worker(tmp_path, engine=engine, queue=FakeQueue(list(messages)), **kw)
    _done(worker, _flop_job(fs))
    return worker, fs


def _base():
    return plo_spots.solve_base(FLOP_JOB_ID)


def test_a_flop_is_one_file_its_artifact_and_then_solve_json(tmp_path):
    worker, fs = _flop(tmp_path, ranges=False)
    base = _base()
    assert [p for p in fs.uploads if p.startswith(base)] == [
        f"{base}/streets/_root.zip", f"{base}/artifact.hta", f"{base}/solve.json"]
    assert list(_members(fs, f"{base}/streets/_root.zip")) == [
        f"{line or '_root'}/{name}.json.gz" for line in PLO_FLOP_LINES for name in DOCUMENTS]
    record = fs.json(f"{base}/solve.json")
    assert record["layout"] == 2 and record["street"] == "flop" and record["documents"]["on_demand"] is True
    assert record["documents"]["lines"] == [plo_spots.key_of(Spot(flop=line)) or "_root" for line in PLO_FLOP_LINES]


def test_a_street_asked_for_goes_up_as_its_file_last_and_with_no_marker(tmp_path):
    worker, fs = _flop(tmp_path, messages=[_message(flop_actions="X-X", turn_card="2h")])
    before = len(fs.uploads)
    assert worker.drain_node_requests_once() is True
    assert len(worker.queue.deleted) == 1
    base = _base()
    street = f"{base}/streets/_flop/X-X/2h.zip"
    ranges = [f"{base}/spots/_flop/X-X/2h/{'_turn/' + line if line else '_root'}/range.json.gz"
              for line in PLO_TURN_LINES]
    # Its whole ranges first, then the file that says the street is up.
    assert sorted(fs.uploads[before:-1]) == sorted(ranges) and fs.uploads[-1] == street
    assert list(_members(fs, street)) == [
        f"{line or '_root'}/{name}.json.gz" for line in PLO_TURN_LINES for name in DOCUMENTS]
    assert not [p for p in fs.files if p.endswith("block.json")]
    # The river below it, after a turn line and its card.
    worker.queue.messages.append(_message(flop_actions="X-X", turn_card="2h", turn_actions="X-R10-C", river_card="9s"))
    assert worker.drain_node_requests_once() is True
    assert fs.uploads[-1] == f"{base}/streets/_flop/X-X/2h/_turn/X-R10-C/9s.zip"
    assert list(_members(fs, fs.uploads[-1])) == [
        f"{line or '_root'}/{name}.json.gz" for line in PLO_LINES for name in DOCUMENTS]


def test_a_flop_and_its_streets_are_the_blobs_layout_1_uploads(tmp_path):
    messages = lambda: [_message(flop_actions="X-X", turn_card="2h"),  # noqa: E731
                        _message(flop_actions="X-X", turn_card="2h", turn_actions="X-R10-C", river_card="9s")]
    stores = {}
    for layout in published.LAYOUTS:
        worker, fs = _flop(tmp_path / str(layout), messages=messages(), layout=layout, plo_range_decisions=2)
        assert worker.drain_node_requests_once() and worker.drain_node_requests_once()
        stores[layout] = fs
    blobs = _spot_blobs(stores[plo_spots.LAYOUT], FLOP_JOB_ID)
    assert len(blobs) == 3 * (len(PLO_LINES) * len(DOCUMENTS) + 2)
    for (key, name), data in blobs.items():
        assert _read(stores[STREETS], FLOP_JOB_ID, key, name, "plo") == data, (key, name)
    # Two markers in layout 1, each listing what a street file's members now say.
    markers = [p for p in stores[plo_spots.LAYOUT].files if p.endswith("/block.json")]
    assert len(markers) == 2 and not [p for p in stores[STREETS].files if p.endswith("/block.json")]
    for marker in markers:
        listed = stores[plo_spots.LAYOUT].json(marker)["decisions"]
        start = plo_spots.street_start(plo_spots.spot_of(listed[0]))
        lines = [m.split("/")[0] for m in _members(stores[STREETS], plo_spots.street_path(FLOP_JOB_ID, start))]
        assert list(dict.fromkeys(lines)) == [
            plo_spots.street_line(plo_spots.spot_of(key)) or "_root" for key in listed]


def test_a_street_that_is_up_is_not_read_again(tmp_path):
    message = dict(flop_actions="X-X", turn_card="2h")
    worker, fs = _flop(tmp_path, messages=[_message(**message), _message(**message)])
    worker.drain_node_requests_once()
    asked, uploaded = len(worker.engine.spots), len(fs.uploads)
    worker.drain_node_requests_once()
    assert (len(worker.engine.spots), len(fs.uploads)) == (asked, uploaded)
    assert len(worker.queue.deleted) == 2


@pytest.mark.parametrize("left", [b"", b"PK\x03\x04 half a file"])
def test_a_street_whose_upload_failed_halfway_is_published_again(tmp_path, left):
    """An upload is a create and then the bytes: one that died between the
    two leaves an empty blob under the street's name. That is not a street
    that is up, and the message that comes back publishes it."""
    worker, fs = _flop(tmp_path, messages=[_message(flop_actions="X-X", turn_card="2h")], ranges=False)
    street = f"{_base()}/streets/_flop/X-X/2h.zip"
    fs.files[street] = left
    assert worker.drain_node_requests_once() is True
    assert plo_spots.is_street_file(fs.files[street]) and fs.uploads[-1] == street


@pytest.mark.parametrize("fields, why", [
    (dict(flop_actions="X-R10", turn_card="2h"), "a line that deals no card"),
    (dict(flop_actions="X-X", turn_card="Ah"), "a card on the board"),
])
def test_a_street_that_cannot_be_published_is_answered_where_it_always_was(tmp_path, fields, why):
    """`{error}` in a block.json where the street's first decision would be:
    the one thing a street a file still writes there, and what the API reads
    when the street's file is not there."""
    worker, fs = _flop(tmp_path, messages=[_message(**fields), _message(**fields)])
    worker.drain_node_requests_once()
    start = Spot(flop=fields["flop_actions"], turn_card=fields["turn_card"])
    marker = fs.json(plo_spots.block_path(FLOP_JOB_ID, start))
    assert "error" in marker and "decisions" not in marker, why
    assert plo_spots.street_path(FLOP_JOB_ID, start) not in fs.files
    # Answered once: the same message again asks the engine nothing.
    asked = len(worker.engine.spots)
    worker.drain_node_requests_once()
    assert len(worker.engine.spots) == asked and len(worker.queue.deleted) == 2


@pytest.mark.parametrize("fails", ["range.json.gz", ".zip"])
def test_a_storage_failure_leaves_the_message_to_redeliver_and_no_street_up(tmp_path, fails):
    worker, fs = _flop(tmp_path, messages=[_message(flop_actions="X-X", turn_card="2h")])
    real = fs.get_file_client

    def flaky(path):
        client = real(path)
        if "/_flop/X-X/2h" in path and path.endswith(fails):
            def refuse(*_a, **_k):
                raise OSError("throttled")
            client.upload_data = refuse
        return client

    fs.get_file_client = flaky
    worker.drain_node_requests_once()
    assert worker.queue.deleted == []
    # A range that failed stops the street's file from going up at all.
    assert f"{_base()}/streets/_flop/X-X/2h.zip" not in fs.files
    assert not [p for p in fs.files if p.endswith("block.json")]


def test_a_holdem_street_keeps_its_ranges_in_its_file(tmp_path):
    worker, fs = _worker(tmp_path, engine=mw_engine(),
                         queue=FakeQueue([_message("spots", flop_actions="X-X", turn_card="2h")]))
    _done(worker, _mw_job(fs))
    assert worker.drain_node_requests_once() is True
    base = _base()
    assert sorted(_under(fs, FLOP_JOB_ID)) == sorted([
        f"{base}/streets/_root.zip", f"{base}/streets/_flop/X-X/2h.zip", f"{base}/solve.json"])
    names = ("next-actions", "players", "range")
    assert list(_members(fs, f"{base}/streets/_flop/X-X/2h.zip")) == [
        f"{line or '_root'}/{name}.json.gz" for line in PLO_TURN_LINES for name in names]
    record = fs.json(f"{base}/solve.json")
    assert record["layout"] == 2 and record["game"] == "nlhe"
    # Every decision has its range, and none of them is a blob of its own.
    assert record["documents"]["ranges"] == record["documents"]["lines"]


# ------------------------------------------------ a solve stays in its layout

def test_a_street_of_a_solve_published_a_document_a_blob_is_written_that_way(tmp_path):
    """A flop published before the API read street files, and a turn of it
    dealt after: the street goes up as the flop did, with its block.json,
    because that is where a reader of this solve looks."""
    worker, fs = _flop(tmp_path, messages=[_message(flop_actions="X-X", turn_card="2h")],
                       layout=plo_spots.LAYOUT, ranges=False)
    assert fs.json(f"{_base()}/solve.json")["layout"] == 1
    published.api_reads(worker, STREETS)
    assert worker.drain_node_requests_once() is True
    start = Spot(flop="X-X", turn_card="2h")
    assert "decisions" in fs.json(plo_spots.block_path(FLOP_JOB_ID, start))
    assert plo_spots.spot_path(FLOP_JOB_ID, plo_spots.key_of(start), "players") in fs.files
    assert not [p for p in fs.files if p.endswith(".zip")]


def test_a_street_of_a_solve_published_as_files_is_a_file_whatever_the_api_says_now(tmp_path):
    worker, fs = _flop(tmp_path, messages=[_message(flop_actions="X-X", turn_card="2h")], ranges=False)
    # The switch that stops NEW solves being published as files was flipped.
    published.api_reads(worker, plo_spots.LAYOUT)
    assert worker.drain_node_requests_once() is True
    assert plo_spots.is_street_file(fs.files[f"{_base()}/streets/_flop/X-X/2h.zip"])
    assert not [p for p in fs.files if "/spots/" in p]


def test_a_solve_with_no_layout_named_is_one_from_before_there_were_two(tmp_path):
    worker, fs = _flop(tmp_path, messages=[_message(flop_actions="X-X", turn_card="2h")],
                       layout=plo_spots.LAYOUT, ranges=False)
    record = fs.json(f"{_base()}/solve.json")
    del record["layout"]
    fs.put_json(f"{_base()}/solve.json", record)
    published.api_reads(worker, STREETS)
    worker.drain_node_requests_once()
    assert "decisions" in fs.json(plo_spots.block_path(FLOP_JOB_ID, Spot(flop="X-X", turn_card="2h")))


def test_a_solve_in_a_layout_this_worker_does_not_write_is_left_alone(tmp_path):
    worker, fs = _flop(tmp_path, messages=[_message(flop_actions="X-X", turn_card="2h")], ranges=False)
    record = fs.json(f"{_base()}/solve.json")
    fs.put_json(f"{_base()}/solve.json", {**record, "layout": 3})
    uploaded, asked = len(fs.uploads), len(worker.engine.spots)
    assert worker.drain_node_requests_once() is True
    assert (len(fs.uploads), len(worker.engine.spots)) == (uploaded, asked)
    assert len(worker.queue.deleted) == 1


# ------------------------------------------- the committed fixtures, both ways

FIXTURES = [("plo_published.json", "plo"), ("plo_turn_published.json", "plo"), ("plo_flop_published.json", "plo"),
            ("mw_flop_published.json", "nlhe"), ("plo_mw_flop_published.json", "plo")]


@pytest.mark.parametrize("name, game", FIXTURES)
def test_the_two_fixtures_of_a_solve_hold_the_same_documents(name, game):
    """Real engine output, published a document a blob and a street a file:
    every document of the first is in the second, the same document, and the
    second holds nothing more. The backend suite serves each of them, so this
    is what makes the two answers one (backend/Tests/PloStreetFileTests.cs
    holds the same from its side)."""
    one, two = (published.load(name, layout) for layout in published.LAYOUTS)
    job_id = one["job_id"]
    assert two["job_id"] == job_id
    base = plo_spots.solve_base(job_id)
    prefix = f"{base}/spots/"
    documents = {path: doc for path, doc in one["files"].items() if path.endswith(".json.gz")}
    assert documents
    for path, doc in documents.items():
        key, _, document = path[len(prefix):-len(".json.gz")].rpartition("/")
        key = "" if key == "_root" else key
        assert published.document(two["files"], job_id, key, document, layout=STREETS, game=game) == doc, path
    held = sum(len(members) for members in published.street_files(two["files"]).values())
    apart = sum(1 for path in two["files"] if path.endswith(".json.gz"))
    assert held + apart == len(documents)
    # A whole range is apart only in a Pot-Limit Omaha solve.
    assert all(path.endswith("/range.json.gz") for path in two["files"] if path.endswith(".json.gz"))
    assert apart == 0 or game == "plo"
    # solve.json says which layout it is, and nothing else differs. (The
    # config's hash moves with the run's own paths, not with the solve.)
    records = [dict(f["files"][f"{base}/solve.json"]) for f in (one, two)]
    assert [r.pop("layout") for r in records] == [1, 2]
    for record in records:
        record["metadata"] = {k: v for k, v in record["metadata"].items() if k != "config_hash"}
    assert records[0] == records[1]
    # A marker a street in layout 1; none in layout 2, where each of those
    # streets is a file whose members are the decisions the marker listed.
    markers = {path: doc for path, doc in one["files"].items() if path.endswith("/block.json")}
    assert not [path for path in two["files"] if path.endswith("/block.json")]
    for marker, doc in markers.items():
        start = plo_spots.street_start(plo_spots.spot_of(doc["decisions"][0]))
        assert plo_spots.block_path(job_id, start) == marker
        members = two["files"][plo_spots.street_path(job_id, start)]
        assert {member.split("/")[0] for member in members} == {
            plo_spots.street_line(plo_spots.spot_of(key)) or "_root" for key in doc["decisions"]}
    # And a file for each street the documents are on, no more.
    streets = {plo_spots.street_path(job_id, plo_spots.street_start(plo_spots.spot_of(
        "" if key == "_root" else key))) for key in {path[len(prefix):].rpartition("/")[0] for path in documents}}
    assert set(published.street_files(two["files"])) == streets
