"""A Pot-Limit Omaha FLOP job: solved on the sampled core, its flop decisions
published with the job, and every later street published when somebody first
deals its card - off the htsolver queue, from the artifact this worker keeps
or, when it does not hold it, the copy uploaded beside the documents.

The layout is plo_spots.py's (a flop tree's turn is a turn tree's keys under
`_flop/{flop line}/{turn card}/`), and the API reads it (backend/Services/
PloSolveStore.cs); tests/fixtures/plo_flop_published.json pins the two to real
engine output. Regenerate it with an engine build:

    HT_ENGINE_EXE=<engine.exe> UPDATE_FIXTURES=1 python -m pytest tests/test_plo_flop.py
"""

import json
import os

import pytest

import plo_spots
from artifact_registry import ArtifactRegistry
from ht_fakes import (
    PLO_FLOP_BLOB_PATH, PLO_FLOP_BOARD, PLO_FLOP_DEALS, PLO_FLOP_LINES, PLO_FLOP_TREE, PLO_LINES,
    PLO_TURN_DEALS, PLO_TURN_LINES, FakeApi, FakeEngine, FakeFs, FakeMessage, FakeQueue, flop_engine,
    plo_gametree_blob,
)
from ht_solve_watcher import (
    MAX_PLO_FLOP_DECISIONS, PLO_FLOP_SAMPLED, EngineCli, Settings, Worker, capabilities_report,
    compose_solve_config, cores_for, parse_plo_request, pipeline_refusal, recorded_config,
)
from plo_spots import Spot
from test_plo_job import _scrub

JOB_ID = "5b0c2e1a-7d3f-4a9b-8c6e-0f1d2a3b4c5d"
_HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURE = os.path.join(_HERE, "fixtures", "plo_flop_published.json")
# The upload /solver emits for its default PLO flop (a frontend spec holds it
# to the page's builder; the backend suite posts it).
PAGE_FLOP_UPLOAD = os.path.join(_HERE, "..", "..", "frontend", "e2e", "fixtures", "solver-plo-flop-upload.json")
# The upload the hand recorder emits for a Pot-Limit Omaha hand that was
# heads-up to the flop (frontend/e2e/hand-history-plo-solve.spec.ts plays the
# hand and writes it; the backend suite posts it).
HAND_FLOP_UPLOAD = os.path.join(_HERE, "..", "..", "frontend", "e2e", "fixtures", "handhistory-plo-upload.json")
DOCUMENTS = ("next-actions", "solutions-200", "solutions-1000", "players")


def _settings(tmp_path, **kw):
    return Settings(engine_exe="engine.exe", artifact_dir=str(tmp_path / "artifacts"),
                    work_dir=str(tmp_path / "work"), watcher_id="m13001", claim_poll_secs=0.01, **kw)


def _worker(tmp_path, *, engine=None, fs=None, queue=None, **kw):
    settings = _settings(tmp_path, **kw)
    worker = Worker(fs=fs or FakeFs(), api=FakeApi(), engine=engine or flop_engine(),
                    registry=ArtifactRegistry(settings.artifact_dir, max_gb=1, ext=".hta"),
                    settings=settings, queue=queue)
    return worker, worker.fs


def _job(fs, tree=None):
    fs.put_json(PLO_FLOP_BLOB_PATH, plo_gametree_blob(EngineTree=tree or PLO_FLOP_TREE))
    return {"id": JOB_ID, "blobPath": PLO_FLOP_BLOB_PATH, "attemptCount": 1}


def _solved(tmp_path, **kw):
    worker, fs = _worker(tmp_path, **kw)
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"], worker.api.reports[-1]
    return worker, fs


def _message(**fields):
    return FakeMessage(json.dumps({"kind": "plo", "job_id": JOB_ID, **fields}))


def _base():
    return plo_spots.solve_base(JOB_ID)


# ------------------------------------------------------------------ the job

def test_a_flop_is_solved_on_the_sampled_core_to_a_number_of_deals(tmp_path):
    settings = _settings(tmp_path, plo_flop_deals=123_000_000, plo_flop_max_seconds=600)
    config = compose_solve_config(PLO_FLOP_TREE, artifact_path="C:\\a\\b.hta", settings=settings,
                                  threads=20, stop_file="C:\\w\\STOP")
    assert config["algorithm"] == {"family": "sampled", "sampled": PLO_FLOP_SAMPLED}
    assert config["algorithm"]["sampled"]["lanes"] == 20  # fixed, whatever the slot's threads
    assert config["budget"] == {"iterations": 123_000_000, "checkpoint_every": 25_000_000,
                                "best_response": False, "max_seconds": 600.0, "stop_file": "C:/w/STOP"}
    assert config["output"] == {"path": "C:/a/b.hta", "export": "bucketed"}
    assert config["threads"] == 20
    assert "isomorphism" not in config and "qre" not in config
    # The tree is the client's, as every job's is.
    for key in ("board", "pot", "players", "bet_sizing"):
        assert config[key] == PLO_FLOP_TREE[key]
    # solve.json keeps what decides the result and nothing of this machine's.
    kept = recorded_config(config)
    assert "threads" not in kept and "path" not in kept["output"]
    assert "max_seconds" not in kept["budget"] and "stop_file" not in kept["budget"]


def test_a_flop_is_inside_the_pipeline_and_its_core_is_reported():
    assert pipeline_refusal(PLO_FLOP_TREE) is None
    assert cores_for("plo") == ["vectorized", "sampled"]
    assert cores_for("nlhe") == ["vectorized", "sampled"]


def test_the_report_says_how_a_flop_is_solved(tmp_path):
    report = capabilities_report(_settings(tmp_path, plo_flop_deals=5, plo_flop_max_seconds=60), None)
    flop = report["pipeline"]["solve"]["per_game"]["plo"]["per_street"]["flop"]
    assert flop == {"target_exploitable_pct": None, "deals": 5, "max_seconds": 60.0,
                    "core": "sampled", "abstraction": "monker_plo"}
    assert report["pipeline"]["per_game"]["plo"]["cores"] == ["vectorized", "sampled"]


def test_a_flop_job_publishes_its_flop_its_artifact_and_then_solve_json(tmp_path):
    worker, fs = _solved(tmp_path)
    base = _base()
    flop_keys = [plo_spots.key_of(Spot(flop=line)) for line in PLO_FLOP_LINES]
    for key in flop_keys:
        for name in DOCUMENTS:
            assert plo_spots.spot_path(JOB_ID, key, name) in fs.files
    # Nothing past the flop: a turn is published when its card is dealt.
    assert not any("/_flop/" in p and p.count("/") > 5 for p in fs.files if p.startswith(base + "/spots/_flop/"))
    assert not any(p.endswith("/block.json") for p in fs.files)
    # The artifact beside the documents, and solve.json last of all.
    assert fs.files[plo_spots.artifact_path(JOB_ID)] == b"HTA0" * 256
    published = [p for p in fs.uploads if p.startswith(base)]
    assert published[-1] == f"{base}/solve.json"
    assert published.index(plo_spots.artifact_path(JOB_ID)) < published.index(f"{base}/solve.json")
    record = fs.json(f"{base}/solve.json")
    assert record["street"] == "flop"
    assert record["artifact"] == plo_spots.artifact_path(JOB_ID)
    assert record["documents"]["on_demand"] is True
    assert record["documents"]["lines"] == [k or "_root" for k in flop_keys]
    assert record["metadata"]["board"] == PLO_FLOP_BOARD
    # The artifact is kept here for the streets to come.
    assert worker.registry.lookup("plo", JOB_ID, PLO_FLOP_BOARD.replace(" ", "")) is not None


def test_the_flop_is_read_with_its_lines_and_no_board(tmp_path):
    worker, _ = _solved(tmp_path)
    asked = worker.engine.spots
    assert {a.get("flop", "") for a in asked} == set(PLO_FLOP_LINES)
    assert all("board" not in a and "turn" not in a for a in asked)


def test_a_flop_with_too_many_decisions_fails_before_it_is_solved(tmp_path):
    engine = flop_engine()
    engine.dry_text = f"tree: 1 nodes ({MAX_PLO_FLOP_DECISIONS + 1} decision, 0 terminal)\n"
    worker, fs = _worker(tmp_path, engine=engine)
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Failed"]
    assert "fewer bet sizes" in worker.api.reports[-1]["error"]
    assert "solve" not in engine.calls


def test_a_flops_deals_follow_its_size_between_the_floor_and_the_cap(tmp_path):
    settings = _settings(tmp_path, plo_flop_deals=1_000_000_000, plo_flop_deals_per_cell=10.0,
                         plo_flop_min_deals=20_000_000)
    batch = PLO_FLOP_SAMPLED["batch"]
    # In proportion to the storage cells, in whole batches.
    assert settings.plo_flop_deals_for(27_345_120) == -(-273_451_200 // batch) * batch
    assert settings.plo_flop_deals_for(27_345_120) % batch == 0
    # A small tree gets the floor, a large one the cap.
    assert settings.plo_flop_deals_for(100_000) == -(-20_000_000 // batch) * batch
    assert settings.plo_flop_deals_for(500_000_000) == 1_000_000_000
    # A size that is not known, or the rule switched off: the cap, as before it.
    assert settings.plo_flop_deals_for(None) == 1_000_000_000
    off = _settings(tmp_path, plo_flop_deals=7_000_000, plo_flop_deals_per_cell=0.0)
    assert off.plo_flop_deals_for(100_000) == 7_000_000
    # The cap is a cap even under the floor.
    low = _settings(tmp_path, plo_flop_deals=5_000_000, plo_flop_deals_per_cell=10.0,
                    plo_flop_min_deals=20_000_000)
    assert low.plo_flop_deals_for(100_000) == 5_000_000


def test_the_dry_runs_size_sets_the_deals_the_solve_is_asked_for(tmp_path):
    engine = flop_engine()
    engine.dry_text = ("tree: 140498 nodes (52436 decision, 87420 terminal)\n"
                       "abstraction: 3423840 storage cells in 52436 groups over 52436 decision nodes "
                       "(1226 canonical boards, 0 symmetric images)\n")
    assert plo_spots.cells_in_dry_run(engine.dry_text) == 3_423_840
    assert plo_spots.cells_in_dry_run("tree: 15 nodes (6 decision, 9 terminal)\n") is None
    worker, _ = _solved(tmp_path, engine=engine, plo_flop_deals=1_000_000_000,
                        plo_flop_deals_per_cell=10.0, plo_flop_min_deals=1_000_000)
    assert [c["budget"]["iterations"] for c in engine.solve_configs] == [
        worker.settings.plo_flop_deals_for(3_423_840)]
    assert engine.solve_configs[0]["budget"]["iterations"] < 1_000_000_000

    # An engine that prints no cell count is solved to the cap, as before.
    plain = flop_engine()
    _solved(tmp_path / "plain", engine=plain, plo_flop_deals=123_000_000)
    assert [c["budget"]["iterations"] for c in plain.solve_configs] == [123_000_000]


def test_a_flop_that_stopped_short_of_its_deals_is_published(tmp_path):
    engine = flop_engine()
    engine.plo_metadata["iterations"] = 400_000
    engine.plo_metadata["solved"]["stopped_reason"] = "time_budget"
    worker, fs = _solved(tmp_path, engine=engine)
    assert fs.json(f"{_base()}/solve.json")["metadata"]["iterations"] == 400_000


def test_a_failed_artifact_upload_fails_the_job_and_lists_nothing(tmp_path):
    worker, fs = _worker(tmp_path)
    real = fs.get_file_client

    def flaky(path):
        client = real(path)
        if path == plo_spots.artifact_path(JOB_ID):
            def refuse(*_a, **_k):
                raise OSError("disk full")
            client.upload_data = refuse
        return client

    fs.get_file_client = flaky
    worker.process_job(_job(fs))
    assert worker.api.statuses()[-1] == "Failed"
    assert "artifact" in worker.api.reports[-1]["error"]
    assert f"{_base()}/solve.json" not in fs.files


# ------------------------------------------------------- a street on demand

def test_a_turn_is_published_when_its_card_is_asked_for(tmp_path):
    queue = FakeQueue([_message(flop_actions="X-X", turn_card="2h")])
    worker, fs = _solved(tmp_path, queue=queue)
    assert worker.drain_node_requests_once() is True
    assert len(queue.deleted) == 1

    start = Spot(flop="X-X", turn_card="2h")
    keys = [plo_spots.key_of(Spot(flop="X-X", turn_card="2h", turn=line)) for line in PLO_TURN_LINES]
    for key in keys:
        for name in DOCUMENTS:
            assert plo_spots.spot_path(JOB_ID, key, name) in fs.files, key
    marker = fs.json(plo_spots.block_path(JOB_ID, start))
    assert marker["decisions"] == keys
    # The marker goes up after every document of the street.
    assert fs.uploads[-1] == plo_spots.block_path(JOB_ID, start)
    # Asked with the flop line, the turn line and the board with its card.
    turn_asks = [a for a in worker.engine.spots if a.get("board")]
    assert {a["board"] for a in turn_asks} == {f"{PLO_FLOP_BOARD} 2h"}
    assert {a["flop"] for a in turn_asks} == {"X-X"}


def test_a_flop_and_each_street_dealt_get_their_whole_ranges(tmp_path):
    engine = flop_engine()
    engine.has_range = True
    queue = FakeQueue([_message(flop_actions="X-X", turn_card="2h")])
    worker, fs = _solved(tmp_path, engine=engine, queue=queue)
    flop_keys = [plo_spots.key_of(Spot(flop=line)) for line in PLO_FLOP_LINES]
    for key in flop_keys:
        assert plo_spots.spot_path(JOB_ID, key, plo_spots.RANGE_DOCUMENT) in fs.files, key
    assert fs.json(f"{_base()}/solve.json")["documents"]["ranges"] == [k or "_root" for k in flop_keys]

    assert worker.drain_node_requests_once() is True
    for line in PLO_TURN_LINES:
        key = plo_spots.key_of(Spot(flop="X-X", turn_card="2h", turn=line))
        assert plo_spots.spot_path(JOB_ID, key, plo_spots.RANGE_DOCUMENT) in fs.files, key
    # The marker still goes up last, after the ranges.
    assert fs.uploads[-1] == plo_spots.block_path(JOB_ID, Spot(flop="X-X", turn_card="2h"))


def test_a_flop_from_an_engine_before_the_range_response_has_none(tmp_path):
    worker, fs = _solved(tmp_path)
    assert not [p for p in fs.files if p.endswith("/range.json.gz")]
    assert "ranges" not in fs.json(f"{_base()}/solve.json")["documents"]


def test_a_river_is_published_after_its_turn_line_and_card(tmp_path):
    queue = FakeQueue([_message(flop_actions="R10-C", turn_card="2h", turn_actions="X-R10-C", river_card="9s")])
    worker, fs = _solved(tmp_path, queue=queue)
    worker.drain_node_requests_once()
    start = Spot(flop="R10-C", turn_card="2h", turn="X-R10-C", card="9s")
    keys = [plo_spots.key_of(Spot(flop="R10-C", turn_card="2h", turn="X-R10-C", card="9s", river=line))
            for line in PLO_LINES]
    assert fs.json(plo_spots.block_path(JOB_ID, start))["decisions"] == keys
    assert keys[0] == "_flop/R10-C/2h/_turn/X-R10-C/9s/_root"


def test_a_street_already_published_is_not_read_again(tmp_path):
    message = dict(flop_actions="X-X", turn_card="2h")
    queue = FakeQueue([_message(**message), _message(**message)])
    worker, fs = _solved(tmp_path, queue=queue)
    worker.drain_node_requests_once()
    asked = len(worker.engine.spots)
    worker.drain_node_requests_once()
    assert len(worker.engine.spots) == asked
    assert len(queue.deleted) == 2


def test_a_worker_without_the_artifact_fetches_the_one_beside_the_documents(tmp_path):
    _, fs = _solved(tmp_path / "solver")
    # Another worker (or this one after an eviction): same storage, no file.
    queue = FakeQueue([_message(flop_actions="X-X", turn_card="2h")])
    other, _ = _worker(tmp_path / "reader", fs=fs, queue=queue)
    assert other.registry.lookup("plo", JOB_ID, PLO_FLOP_BOARD.replace(" ", "")) is None
    other.drain_node_requests_once()
    held = other.registry.lookup("plo", JOB_ID, PLO_FLOP_BOARD.replace(" ", ""))
    assert held is not None and open(held, "rb").read() == b"HTA0" * 256
    assert "decisions" in fs.json(plo_spots.block_path(JOB_ID, Spot(flop="X-X", turn_card="2h")))
    # Fetched, not re-solved.
    assert "solve" not in other.engine.calls


def test_a_line_that_names_no_street_is_answered_with_the_reason(tmp_path):
    # The flop's check-bet is not a line that deals a card.
    queue = FakeQueue([_message(flop_actions="X-R10", turn_card="2h")])
    worker, fs = _solved(tmp_path, queue=queue)
    worker.drain_node_requests_once()
    marker = fs.json(plo_spots.block_path(JOB_ID, Spot(flop="X-R10", turn_card="2h")))
    assert "error" in marker and "decisions" not in marker
    assert len(queue.deleted) == 1  # answered, not retried


def test_a_card_on_the_board_is_answered_with_the_reason(tmp_path):
    queue = FakeQueue([_message(flop_actions="X-X", turn_card="Ah")])
    worker, fs = _solved(tmp_path, queue=queue)
    worker.drain_node_requests_once()
    assert "error" in fs.json(plo_spots.block_path(JOB_ID, Spot(flop="X-X", turn_card="Ah")))


def test_a_request_for_a_solve_that_is_not_a_published_flop_is_dropped(tmp_path):
    queue = FakeQueue([_message(flop_actions="X-X", turn_card="2h")])
    worker, fs = _worker(tmp_path, queue=queue)
    worker.drain_node_requests_once()
    assert len(queue.deleted) == 1
    assert not any(p.startswith("plosolutions/") for p in fs.files)


def test_a_storage_failure_leaves_the_message_to_redeliver(tmp_path):
    queue = FakeQueue([_message(flop_actions="X-X", turn_card="2h")])
    worker, fs = _solved(tmp_path, queue=queue)
    real = fs.get_file_client

    def flaky(path):
        client = real(path)
        if "/_flop/X-X/2h/" in path and not path.endswith("block.json"):
            def refuse(*_a, **_k):
                raise OSError("throttled")
            client.upload_data = refuse
        return client

    fs.get_file_client = flaky
    worker.drain_node_requests_once()
    assert queue.deleted == []
    assert plo_spots.block_path(JOB_ID, Spot(flop="X-X", turn_card="2h")) not in fs.files


@pytest.mark.parametrize("fields", [
    dict(flop_actions="", turn_card="2h"),
    dict(flop_actions="X-X", turn_card="2x"),
    dict(flop_actions="X--X", turn_card="2h"),
    dict(flop_actions="X-X", turn_card="2h", turn_actions="X-X"),
    dict(flop_actions="X-X", turn_card="2h", turn_actions="X-X", river_card="2h"),
    dict(flop_actions="-rf", turn_card="2h"),
])
def test_a_malformed_request_is_parked(tmp_path, fields):
    queue = FakeQueue([_message(**fields)])
    worker, _ = _worker(tmp_path, queue=queue)
    worker.poison = FakeQueue()
    worker.drain_node_requests_once()
    assert len(worker.poison.sent) == 1 and len(queue.deleted) == 1
    assert worker.engine.spots == []


def test_a_request_names_its_job_by_a_guid():
    good = json.dumps({"kind": "plo", "job_id": JOB_ID.upper(), "flop_actions": "X-X", "turn_card": "2h"})
    assert parse_plo_request(good) == {"job_id": JOB_ID, "start": Spot(flop="X-X", turn_card="2h")}
    bad = json.dumps({"kind": "plo", "job_id": "../x", "flop_actions": "X-X", "turn_card": "2h"})
    assert parse_plo_request(bad) is None


def test_a_holdem_river_request_still_takes_its_own_path(tmp_path):
    queue = FakeQueue([FakeMessage(json.dumps({"stacks": "s", "node_name": "n", "board": "b",
                                               "node_id": "r:0:c:c:2h"}))])
    worker, _ = _worker(tmp_path, queue=queue, engine=FakeEngine())
    worker.drain_node_requests_once()  # no manifest: dropped by the hold'em path
    assert len(queue.deleted) == 1


# ------------------------------------------------- the published contract

def _fixture():
    with open(FIXTURE, "r", encoding="utf-8") as f:
        return json.load(f)


@pytest.mark.skipif(not os.path.exists(FIXTURE), reason="no fixture yet")
def test_the_fixture_is_laid_out_as_this_module_lays_a_flop_out():
    fixture = _fixture()
    base = plo_spots.solve_base(fixture["job_id"])
    record = fixture["files"][f"{base}/solve.json"]
    assert record["street"] == "flop" and record["documents"]["on_demand"] is True
    for line in record["documents"]["lines"]:
        for name in DOCUMENTS:
            assert plo_spots.spot_path(fixture["job_id"], "" if line == "_root" else line, name) in fixture["files"]
    blocks = [p for p in fixture["files"] if p.endswith("/block.json")]
    # A turn and a river, each with its marker listing its documents' keys.
    assert len(blocks) == 2
    for block in blocks:
        for key in fixture["files"][block]["decisions"]:
            for name in DOCUMENTS:
                assert plo_spots.spot_path(fixture["job_id"], key, name) in fixture["files"], key


def _page_flop_tree():
    with open(PAGE_FLOP_UPLOAD, "r", encoding="utf-8") as f:
        return json.load(f)["engineTree"]


@pytest.mark.skipif(not os.path.exists(PAGE_FLOP_UPLOAD), reason="no page fixture yet")
def test_the_flop_the_page_sends_is_one_this_pipeline_carries(tmp_path):
    tree = _page_flop_tree()
    assert pipeline_refusal(tree) is None
    config = compose_solve_config(tree, artifact_path=str(tmp_path / "a.hta"), settings=_settings(tmp_path))
    assert config["algorithm"]["family"] == "sampled"


@pytest.mark.skipif(not (os.environ.get("HT_ENGINE_EXE") and os.path.exists(PAGE_FLOP_UPLOAD)),
                    reason="needs an engine build (HT_ENGINE_EXE) and the page's fixture")
def test_a_real_engine_accepts_the_flop_the_page_sends(tmp_path):
    tree = _page_flop_tree()
    config = compose_solve_config(tree, artifact_path=str(tmp_path / "a.hta"), settings=_settings(tmp_path),
                                  threads=2)
    path = tmp_path / "config.json"
    path.write_text(json.dumps(config), encoding="utf-8")
    ok, message, printed = EngineCli(os.environ["HT_ENGINE_EXE"]).dry_run_report(str(path))
    assert ok, message
    decisions = plo_spots.decisions_in_dry_run(printed)
    assert decisions is not None and decisions <= MAX_PLO_FLOP_DECISIONS, printed
    # ... and says how large the tree is, which is what its deals are set
    # from: the page's default flop is the tree the per-cell figure was taken
    # on, and gets about what it was measured at.
    cells = plo_spots.cells_in_dry_run(printed)
    assert cells == 27_345_120, printed
    settings = _settings(tmp_path)
    assert 0.95 * settings.plo_flop_deals <= settings.plo_flop_deals_for(cells) <= settings.plo_flop_deals


def _hand_flop_tree():
    with open(HAND_FLOP_UPLOAD, "r", encoding="utf-8") as f:
        return json.load(f)["engineTree"]


@pytest.mark.skipif(not os.path.exists(HAND_FLOP_UPLOAD), reason="no recorder fixture yet")
def test_the_flop_a_recorded_hand_sends_is_one_this_pipeline_carries(tmp_path):
    # A recorded hand's flop is a job like any other to the worker: nothing in
    # the tree says where it came from, and nothing here reads the job's kind.
    tree = _hand_flop_tree()
    assert pipeline_refusal(tree) is None
    config = compose_solve_config(tree, artifact_path=str(tmp_path / "a.hta"), settings=_settings(tmp_path))
    assert config["algorithm"]["family"] == "sampled"
    # In big blinds at 100 chips each, both seats on the shorter stack.
    assert tree["chip_scale"] == 100
    assert len({p["stack"] for p in tree["players"]}) == 1


@pytest.mark.skipif(not (os.environ.get("HT_ENGINE_EXE") and os.path.exists(HAND_FLOP_UPLOAD)),
                    reason="needs an engine build (HT_ENGINE_EXE) and the recorder's fixture")
def test_a_real_engine_accepts_the_flop_a_recorded_hand_sends(tmp_path):
    # The ranges are the recorder's stand-ins, typed by nobody: this is the
    # check that the engine parses them, and that a hand's tree - a pot of a
    # few big blinds with eighty behind - is one the worker will walk.
    tree = _hand_flop_tree()
    config = compose_solve_config(tree, artifact_path=str(tmp_path / "a.hta"), settings=_settings(tmp_path),
                                  threads=2)
    path = tmp_path / "config.json"
    path.write_text(json.dumps(config), encoding="utf-8")
    ok, message, printed = EngineCli(os.environ["HT_ENGINE_EXE"]).dry_run_report(str(path))
    assert ok, message
    decisions = plo_spots.decisions_in_dry_run(printed)
    assert decisions is not None and decisions <= MAX_PLO_FLOP_DECISIONS, printed
    cells = plo_spots.cells_in_dry_run(printed)
    assert cells is not None and cells > 0, printed
    settings = _settings(tmp_path)
    assert 20_000_000 <= settings.plo_flop_deals_for(cells) <= settings.plo_flop_deals


# A small real flop: narrow ranges and one size a street keep the tree, the
# solve and the documents small enough for a test.
REAL_TREE = {
    "schema": 1, "game": "plo", "board": "Kh 9h 4c", "pot": 750, "chip_scale": 100,
    "players": [{"seat": "BB", "stack": 2000, "range": "AA:xx,KK:xx,QQ:xx,JT9:xx"},
                {"seat": "BTN", "stack": 2000, "range": "AA:xx,KQJ:xx,T98:xx,99:xx"}],
    "bet_sizing": {street: {"oop": {"bets": [75], "raises": []}, "ip": {"bets": [75], "raises": []},
                            "allin_threshold": 0.6, "max_raises": 1}
                   for street in ("flop", "turn", "river")},
    "preflop_aggressor": "none",
}
REAL_TURN = Spot(flop="X-X", turn_card="2s")
REAL_RIVER = Spot(flop="X-X", turn_card="2s", turn="X-X", card="7d")


@pytest.mark.skipif(not os.environ.get("HT_ENGINE_EXE"), reason="needs an engine build (HT_ENGINE_EXE)")
def test_a_real_engine_publishes_a_flop_and_its_streets_as_the_fixture_holds_them(tmp_path):
    """The flop path with engine.exe behind it: a sampled solve, its flop
    published, then a turn and a river asked for off the queue. Writes the
    fixture under UPDATE_FIXTURES=1."""
    exe = os.environ["HT_ENGINE_EXE"]
    queue = FakeQueue([
        _message(flop_actions=REAL_TURN.flop, turn_card=REAL_TURN.turn_card),
        _message(flop_actions=REAL_RIVER.flop, turn_card=REAL_RIVER.turn_card,
                 turn_actions=REAL_RIVER.turn, river_card=REAL_RIVER.card),
    ])
    # No whole ranges in this fixture: a flop range is ten thousand hands a
    # decision, and megabytes of a file that pins the layout, not the numbers.
    # The river and turn fixtures hold real ones; the fakes above hold a
    # flop's to the same walk.
    worker, fs = _worker(tmp_path, engine=EngineCli(exe), queue=queue, threads=4,
                         plo_flop_deals=2_000_000, plo_flop_max_seconds=600, plo_range_decisions=0)
    worker.process_job(_job(fs, tree=REAL_TREE))
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"], worker.api.reports[-1]
    assert worker.drain_node_requests_once() and worker.drain_node_requests_once()
    for start in (REAL_TURN, REAL_RIVER):
        assert "decisions" in fs.json(plo_spots.block_path(JOB_ID, start)), start

    files = {path: fs.json(path) for path in sorted(fs.files)
             if path.startswith("plosolutions/") and not path.endswith(".hta")}
    record = files[f"{_base()}/solve.json"]
    _scrub(record)
    for key in ("solved_utc", "watcher_id", "engine_build"):
        record[key] = "fixture"
    record["metadata"]["engine_build"] = "fixture"
    for block in (p for p in files if p.endswith("/block.json")):
        files[block]["published_utc"] = "fixture"
        files[block]["engine_build"] = "fixture"
    if os.environ.get("UPDATE_FIXTURES"):
        with open(FIXTURE, "w", encoding="utf-8", newline="\n") as f:
            json.dump({"job_id": JOB_ID, "files": files}, f, indent=1, sort_keys=True)
            f.write("\n")
    fixture = _fixture()
    assert set(files) == set(fixture["files"])
    for path, doc in files.items():
        if path.endswith("/next-actions.json.gz") or path.endswith("/block.json"):
            assert doc == fixture["files"][path], path
