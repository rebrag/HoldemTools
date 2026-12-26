"""A Pot-Limit Omaha job: the same claim and stages as a hold'em one, and a
different publication - `engine spot`'s documents for every decision, under
the job's own prefix, with no bundle, manifest, index entry or kept artifact.

A tree that starts on the turn is published the same way, with its river
decisions read once for each of the 48 cards that can come.

The layout those documents are published in is a contract with the API
(backend/Services/PloSolveStore.cs), pinned by tests/fixtures/plo_published.json
(a river) and plo_turn_published.json (a turn, with the rivers of two cards):
real engine output through the real worker code, which the backend suite
serves from. Each is kept twice, a street a file and (under fixtures/layout1/)
a document a blob (tests/published.py). Regenerate all four with an engine
build:

    HT_ENGINE_EXE=<engine.exe> UPDATE_FIXTURES=1 python -m pytest tests/test_plo_job.py
"""

import gzip
import json
import os
import re

import pytest

import plo_spots
import published
from artifact_registry import ArtifactRegistry
from ht_fakes import (
    PLO_BLOB_PATH, PLO_BOARD_KEY, PLO_FLOP_TREE, PLO_LINES, PLO_TREE, PLO_TURN_BOARD, PLO_TURN_DEALS, PLO_TURN_LINES,
    PLO_TURN_NODES, PLO_TURN_TREE, FakeApi, FakeEngine, FakeFs, plo_gametree_blob, turn_engine,
)
from ht_solve_watcher import (
    PIPELINE_LIMITS, EngineCli, JobFailed, Settings, Worker, auto_plo_memory_limit_gb,
    capabilities_report, compose_solve_config, limits_for, pipeline_refusal,
)
from plo_spots import Spot

JOB_ID = "3f2c1d7e-8a4b-4c6d-9e0f-1a2b3c4d5e6f"
TURN_JOB_ID = "7a1e5c90-2b3d-4f6a-8c7e-9d0b1a2c3e4f"
_HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURE = "plo_published.json"
TURN_FIXTURE = "plo_turn_published.json"
# The river cards whose documents the turn fixture keeps: one that touches
# nobody's hand and one that takes a hand out of each range.
TURN_FIXTURE_CARDS = ("2h", "Ad")
DOCUMENTS = ("next-actions", "solutions-200", "solutions-1000", "players")
# The upload /solver emits for its default PLO river. A frontend spec holds it
# to the page's own builder and the backend suite posts it; here its tree is
# what this pipeline, and a real engine, are asked to carry.
PAGE_UPLOAD = os.path.join(_HERE, "..", "..", "frontend", "e2e", "fixtures", "solver-plo-upload.json")
# And the one it emits for its default PLO turn.
PAGE_TURN_UPLOAD = os.path.join(_HERE, "..", "..", "frontend", "e2e", "fixtures", "solver-plo-turn-upload.json")


def _settings(tmp_path, **kw):
    return Settings(engine_exe="engine.exe", artifact_dir=str(tmp_path / "artifacts"),
                    work_dir=str(tmp_path / "work"), watcher_id="m13001", claim_poll_secs=0.01, **kw)


def _worker(tmp_path, *, engine=None, fs=None, **kw):
    settings = _settings(tmp_path, **kw)
    fs = fs or FakeFs()
    worker = Worker(fs=fs, api=FakeApi(), engine=engine or FakeEngine(),
                    registry=ArtifactRegistry(settings.artifact_dir, max_gb=1, ext=".hta"),
                    settings=settings)
    return worker, fs


def _job(fs, blob=None, job_id=JOB_ID):
    fs.put_json(PLO_BLOB_PATH, blob if blob is not None else plo_gametree_blob())
    return {"id": job_id, "blobPath": PLO_BLOB_PATH, "attemptCount": 1}


def _turn_job(fs, tree=None):
    return _job(fs, plo_gametree_blob(EngineTree=tree or PLO_TURN_TREE), job_id=TURN_JOB_ID)


def _turn_keys():
    """Every decision of the toy turn tree, as the layout keys it."""
    cards = [c for c in plo_spots.DECK if c not in PLO_TURN_BOARD.split()]
    return [f"_turn/{line}" if line else "" for line in PLO_TURN_LINES] + [
        f"_turn/{deal}/{card}/{line or '_root'}"
        for deal in PLO_TURN_DEALS for card in cards for line in PLO_LINES]


def _published(fs):
    return sorted(p for p in fs.uploads if p.startswith("plosolutions/"))


# ------------------------------------------------------------------ the job

def test_a_plo_job_publishes_every_decisions_documents_under_its_own_id(tmp_path):
    worker, fs = _worker(tmp_path)
    api, engine = worker.api, worker.engine
    worker.process_job(_job(fs))

    assert api.statuses() == ["Solving", "Extracting", "Uploading", "Done"]
    assert engine.calls == ["dry_run", "solve", "metadata"]

    base = f"plosolutions/{JOB_ID}"
    expected = {f"{base}/solve.json"} | {
        f"{base}/spots/{line or '_root'}/{name}.json.gz"
        for line in PLO_LINES
        for name in ("next-actions", "solutions-200", "solutions-1000", "players")
    }
    assert set(_published(fs)) == expected
    # solve.json goes up last: it is what the API lists the solve from.
    assert [p for p in fs.uploads if p.startswith("plosolutions/")][-1] == f"{base}/solve.json"

    # Nothing of the hold'em publication: no bundle, no manifest, no index
    # entry on any report, and no artifact kept for a river request.
    assert not [p for p in fs.uploads if p.startswith("piosolutions/")]
    assert all(r["index_entry"] is None for r in api.reports)
    assert worker.registry.enforce_budget() == []
    assert not os.path.exists(os.path.join(worker.settings.work_dir, f"job-{JOB_ID}"))
    assert not os.listdir(worker.settings.artifact_dir) if os.path.isdir(worker.settings.artifact_dir) else True

    # The row's coordinates, restated; the API keeps the ones it set at insert.
    assert api.reports[-1]["result"] == {
        "stacks": "80BB_80BTN",
        "node_name": "101500_sa=0123456789abcdef_line=Root_pos=BTN_icm=0",
        "board": PLO_BOARD_KEY,
    }


def test_the_documents_are_the_engines_bytes_asked_as_the_page_asks(tmp_path):
    worker, fs = _worker(tmp_path)
    worker.process_job(_job(fs))
    base = f"plosolutions/{JOB_ID}/spots"

    def stored(line, name):
        return gzip.decompress(fs.files[f"{base}/{line}/{name}.json.gz"])

    # Byte for byte what `engine spot` printed, trailing newline and all.
    assert stored("X-R10", "next-actions") == worker.engine.spot(
        _existing(tmp_path), "next-actions", river_actions="X-R10")
    assert json.loads(stored("_root", "solutions-200"))["asked"] == {
        "response": "plo", "line": "", "limit": 200, "weight_from": 0.01}
    assert json.loads(stored("R10-R40", "solutions-1000"))["asked"] == {
        "response": "plo", "line": "R10-R40", "limit": 1000, "weight_from": 0.01}
    # The range report is asked without a weight floor, as the page asks it.
    assert json.loads(stored("X", "players"))["asked"] == {
        "response": "players", "line": "X", "limit": None, "weight_from": None}
    # The same document is the same blob: no timestamp in the gzip header.
    first = fs.files[f"{base}/_root/players.json.gz"]
    assert first == plo_spots.pack(gzip.decompress(first))


def _existing(tmp_path):
    path = tmp_path / "some.hta"
    path.write_bytes(b"HTA0")
    return str(path)


def test_solve_json_lists_the_solve_and_what_its_documents_were_asked_with(tmp_path):
    worker, fs = _worker(tmp_path)
    worker.process_job(_job(fs))
    record = fs.json(f"plosolutions/{JOB_ID}/solve.json")

    assert record["layout"] == 1 and record["game"] == "plo"
    assert record["metadata"] == worker.engine.plo_metadata
    assert record["documents"] == {
        "hand_limits": [200, 1000], "weight_from": 0.01,
        "lines": ["_root", "X", "R10", "X-R10", "R10-R40", "X-R10-R40"],
    }
    assert record["engine_build"] == "build-1" and record["watcher_id"] == "m13001"
    # What decides the result, without what is this machine's.
    assert record["config"]["players"] == PLO_TREE["players"]
    assert "threads" not in record["config"] and "path" not in record["config"]["output"]


def test_the_solve_config_is_the_tree_with_this_workers_knobs_and_no_isomorphism(tmp_path):
    config = compose_solve_config(PLO_TREE, artifact_path="/a.hta", settings=_settings(tmp_path))
    for key, value in PLO_TREE.items():
        assert config[key] == value
    # The engine refuses the key set true for four-card hands.
    assert "isomorphism" not in config
    assert config["algorithm"] == {"update": "dcfr", "recalc": {"enabled": True}}
    # Its own target, ten times tighter than a hold'em flop's.
    assert config["budget"]["target_exploitable_pct"] == 0.02
    hold_em = compose_solve_config({**PLO_TREE, "game": "nlhe", "board": "Ah Kd 7c"},
                                   artifact_path="/a.hta", settings=_settings(tmp_path))
    assert hold_em["budget"]["target_exploitable_pct"] == 0.2
    own = _settings(tmp_path, accuracy_pot_pct=0.5, plo_accuracy_pot_pct=0.05,
                    plo_turn_accuracy_pot_pct=0.3)
    assert own.accuracy_for("plo") == 0.05 and own.accuracy_for("nlhe") == 0.5
    assert own.accuracy_for("plo", "river") == 0.05 and own.accuracy_for("plo", "turn") == 0.3
    # Hold'em's own later streets have targets of their own too
    # (tests/test_later_streets.py); its flop is the top-level figure.
    assert own.accuracy_for(None) == 0.5 and own.accuracy_for("nlhe", "flop") == 0.5

    worker, fs = _worker(tmp_path)
    worker.process_job(_job(fs))
    solved = worker.engine.solve_configs[0]
    assert solved["game"] == "plo" and "isomorphism" not in solved
    assert solved["output"]["path"].endswith(f"job-{JOB_ID}/solve.hta")


# ------------------------------------------------------------- the refusals

def _tree(**overrides):
    return {**PLO_TREE, **overrides}


def test_a_plo_river_a_turn_and_a_flop_are_inside_the_limits():
    assert pipeline_refusal(PLO_TREE) is None
    assert pipeline_refusal(PLO_TURN_TREE) is None
    assert pipeline_refusal(PLO_FLOP_TREE) is None
    assert limits_for("plo")["starting_streets"]["allowed"] == ["flop", "turn", "river"]


@pytest.mark.parametrize("tree, limit", [
    (_tree(board="Ah Kd"), "starting_streets"),
    (_tree(board="Ah Kd 7c 4s 2d 9h"), "starting_streets"),
    # A fourth seat is past this worker's ceiling (a third is a flop's:
    # tests/test_plo_multiway.py).
    (_tree(players=PLO_TREE["players"] + [{"seat": "SB", "stack": 8000, "range": "*"}] * 2), "players"),
])
def test_a_plo_tree_outside_its_own_limits_is_refused_with_plos_reason(tree, limit):
    refusal = pipeline_refusal(tree)
    assert refusal is not None
    assert PIPELINE_LIMITS["per_game"]["plo"][limit]["reason"] in refusal
    assert limits_for("plo")[limit] == PIPELINE_LIMITS["per_game"]["plo"][limit]


def test_a_game_without_its_own_entry_is_held_to_the_tables_top_level():
    assert limits_for("nlhe") == {"players": PIPELINE_LIMITS["per_game"]["nlhe"]["players"],
                                  "starting_streets": PIPELINE_LIMITS["starting_streets"]}


def test_a_tree_with_too_many_decisions_fails_before_it_is_solved(tmp_path):
    engine = FakeEngine()
    engine.dry_text = f"tree: 9001 nodes ({plo_spots.MAX_DECISIONS + 1} decision, 8000 terminal)\n"
    worker, fs = _worker(tmp_path, engine=engine)
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Failed"]
    assert "fewer bet sizes or raises" in worker.api.reports[-1]["error"]
    assert engine.calls == ["dry_run"]
    assert _published(fs) == []


def test_an_engine_refusal_is_the_jobs_error(tmp_path):
    engine = FakeEngine(dry_ok=False, dry_message="players[0].range: no hands")
    worker, fs = _worker(tmp_path, engine=engine)
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Failed"]
    assert "players[0].range: no hands" in worker.api.reports[-1]["error"]


def test_a_walk_that_misses_part_of_the_tree_publishes_nothing(tmp_path):
    engine = FakeEngine()
    engine.plo_metadata["decision_node_count"] = 7
    worker, fs = _worker(tmp_path, engine=engine)
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Solving", "Extracting", "Failed"]
    assert "reached 6 decisions and the artifact holds 7" in worker.api.reports[-1]["error"]
    assert _published(fs) == []


def test_an_engine_without_spot_fails_the_job_with_what_to_do(tmp_path):
    engine = FakeEngine()
    engine.spot_error = JobFailed("this worker's engine build has no `spot` command, so it cannot "
                                  "publish a Pot-Limit Omaha solve; the engine needs updating")
    worker, fs = _worker(tmp_path, engine=engine)
    worker.process_job(_job(fs))
    assert worker.api.statuses()[-1] == "Failed"
    assert "engine needs updating" in worker.api.reports[-1]["error"]
    assert _published(fs) == []


def test_an_artifact_of_another_game_is_not_published_as_plo(tmp_path):
    engine = FakeEngine()
    engine.plo_metadata["game"] = "nlhe"
    worker, fs = _worker(tmp_path, engine=engine)
    worker.process_job(_job(fs))
    assert worker.api.statuses()[-1] == "Failed"
    assert _published(fs) == []


def test_a_failed_upload_fails_the_job_and_leaves_no_solve_json(tmp_path):
    class Flaky(FakeFs):
        def get_file_client(self, path):
            client = super().get_file_client(path)
            if path.endswith("/X/players.json.gz"):
                def boom(data, overwrite=True):
                    raise OSError("503 from storage")
                client.upload_data = boom
            return client

    worker, fs = _worker(tmp_path, fs=Flaky())
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Failed"]
    assert "could not upload 1 of 24 documents" in worker.api.reports[-1]["error"]
    assert f"plosolutions/{JOB_ID}/solve.json" not in fs.files


# ------------------------------------------------- the tree the page sends

def _page_tree(path=PAGE_UPLOAD):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)["engineTree"]


def test_the_tree_the_page_sends_is_one_this_pipeline_carries(tmp_path):
    tree = _page_tree()
    assert tree["game"] == "plo"
    assert pipeline_refusal(tree) is None
    config = compose_solve_config(tree, artifact_path="/a.hta", settings=_settings(tmp_path))
    # The tree block is copied verbatim; only the solver's knobs are added.
    for key, value in tree.items():
        assert config[key] == value
    assert "isomorphism" not in config


@pytest.mark.skipif(not os.environ.get("HT_ENGINE_EXE"), reason="needs an engine build (HT_ENGINE_EXE)")
def test_a_real_engine_accepts_the_tree_the_page_sends(tmp_path):
    """`engine dry-run` on the config this worker would write for the page's
    default PLO river: every hand for both seats, so it is also the largest
    range the form can ask for. It has to parse, fit the worker's memory
    limit and stay inside the decision cap. Ten decisions is a bet and ONE
    raise: the page counts raises and the engine counts the bet as well, and a
    tree of six here would mean the raise the form shows was never built."""
    config = compose_solve_config(_page_tree(), artifact_path=str(tmp_path / "solve.hta"),
                                  settings=_settings(tmp_path))
    path = tmp_path / "solve.json"
    path.write_text(json.dumps(config), encoding="utf-8")
    ok, message, text = EngineCli(os.environ["HT_ENGINE_EXE"]).dry_run_report(str(path))
    assert ok, message
    decisions = plo_spots.decisions_in_dry_run(text)
    assert decisions == 10, text
    assert decisions <= plo_spots.MAX_DECISIONS


def test_the_turn_the_page_sends_is_one_this_pipeline_carries(tmp_path):
    tree = _page_tree(PAGE_TURN_UPLOAD)
    assert tree["game"] == "plo" and len(tree["board"].split()) == 4
    assert pipeline_refusal(tree) is None
    settings = _settings(tmp_path, plo_memory_limit_gb=96.0)
    config = compose_solve_config(tree, artifact_path="/a.hta", settings=settings)
    for key, value in tree.items():
        assert config[key] == value
    # A turn's own target, and the memory a PLO tree is allowed rather than a
    # hold'em flop's.
    assert config["budget"]["target_exploitable_pct"] == settings.plo_turn_accuracy_pot_pct == 0.1
    assert config["memory_limit_gb"] == 96.0


@pytest.mark.skipif(not os.environ.get("HT_ENGINE_EXE"), reason="needs an engine build (HT_ENGINE_EXE)")
def test_a_real_engine_accepts_the_turn_the_page_sends(tmp_path):
    """`engine dry-run` on the page's default PLO turn: every hand for both
    seats, one bet size and one raise on the turn, two bet sizes and one raise
    on each of the 48 rivers. 1,590 decisions is that tree, and it has to stay
    inside the cap on what the worker will read back. It does not fit a
    hold'em flop's memory limit, which is why a PLO job has its own. The
    estimate grows with the thread count (49 GB at 8, 77 GB at 20, 123 GB at
    40), so the count is pinned here."""
    tree = _page_tree(PAGE_TURN_UPLOAD)

    def dry_run(**kw):
        config = compose_solve_config(tree, artifact_path=str(tmp_path / "solve.hta"),
                                      settings=_settings(tmp_path, **kw), threads=8)
        path = tmp_path / "solve.json"
        path.write_text(json.dumps(config), encoding="utf-8")
        return EngineCli(os.environ["HT_ENGINE_EXE"]).dry_run_report(str(path))

    ok, message, text = dry_run(plo_memory_limit_gb=64.0)
    assert ok, message
    decisions = plo_spots.decisions_in_dry_run(text)
    assert decisions == 1590, text
    assert plo_spots.MAX_DECISIONS < decisions <= plo_spots.MAX_TURN_DECISIONS

    ok, _, text = dry_run()
    assert not ok
    assert "exceeds memory_limit_gb (24 GB)" in text, text


# ----------------------------------------------------------------- the walk

def test_the_walk_follows_only_actions_that_stay_on_the_street():
    doc = {"next_actions": {"available_actions": [
        {"action": {"code": "X", "is_hand_end": False, "next_street": True}},
        {"action": {"code": "F", "is_hand_end": True, "next_street": False}},
        {"action": {"code": "R13.5", "is_hand_end": False, "next_street": False}},
    ]}}
    assert plo_spots.child_lines("X", doc) == ["X-R13.5"]
    assert plo_spots.child_lines("", doc) == ["R13.5"]


def test_an_action_code_that_is_not_a_path_segment_stops_the_walk():
    doc = {"next_actions": {"available_actions": [
        {"action": {"code": "../x", "is_hand_end": False, "next_street": False}}]}}
    with pytest.raises(plo_spots.SpotWalkError):
        plo_spots.child_lines("", doc)


def test_the_walk_stops_at_its_cap():
    engine = FakeEngine()

    def spot(response, where, limit, weight):
        assert where.turn == "" and where.card == ""
        return engine.spot(__file__, response, river_actions=where.river, limit=limit, weight_from=weight)

    with pytest.raises(plo_spots.SpotWalkError, match="more than 3 decisions"):
        plo_spots.walk(spot, max_decisions=3)
    assert list(plo_spots.walk(spot)) == PLO_LINES


def _fake_spot(engine, artifact=__file__, board=PLO_TURN_BOARD):
    """`walk`'s two callables over one fake engine: one document a call, and
    a level's slice a call."""
    def request(response, where, limit, weight):
        return {"response": response, "turn_actions": where.turn,
                "board": " ".join(board.split() + [where.card]) if where.card else "",
                "river_actions": where.river, "limit": limit, "weight_from": weight}

    def one(response, where, limit, weight):
        return engine.spot(artifact, **request(response, where, limit, weight))

    def many(asks):
        return engine.spot_batch(artifact, [request(*ask) for ask in asks], work_dir="")

    return one, many


@pytest.mark.parametrize("make", [FakeEngine, turn_engine], ids=["river", "turn"])
@pytest.mark.parametrize("workers", [1, 3, 8])
def test_a_batched_walk_publishes_what_a_walk_a_document_at_a_time_does(make, workers):
    single, batched = make(), make()
    one, _ = _fake_spot(single)
    _, many = _fake_spot(batched)
    by_one = plo_spots.walk(one, workers=workers, packed=True)
    by_batch = plo_spots.walk(batch=many, workers=workers, packed=True)
    assert list(by_batch) == list(by_one)
    assert by_batch == by_one
    # The same documents were asked for, each once.
    key = lambda a: json.dumps(a, sort_keys=True)  # noqa: E731
    assert sorted(map(key, batched.spots)) == sorted(map(key, single.spots))
    # Each batch is whole decisions (four documents each), never more batches
    # than decisions, and with one reader a level is one batch.
    assert all(n % len(plo_spots.REQUESTS) == 0 for n in batched.batches)
    assert sum(batched.batches) == len(plo_spots.REQUESTS) * len(by_one)
    assert len(batched.batches) <= len(by_one)
    if workers == 1:
        assert len(batched.batches) < len(by_one)


def test_a_batched_walk_stops_at_its_cap_too():
    _, many = _fake_spot(FakeEngine())
    with pytest.raises(plo_spots.SpotWalkError, match="more than 3 decisions"):
        plo_spots.walk(batch=many, max_decisions=3)
    with pytest.raises(ValueError):
        plo_spots.walk()


def test_a_plo_job_reads_its_documents_a_level_at_a_time(tmp_path):
    worker, fs = _worker(tmp_path, spot_workers=1)
    worker.process_job(_job(fs))
    assert worker.api.statuses()[-1] == "Done"
    engine = worker.engine
    assert engine.batches and sum(engine.batches) == len(plo_spots.REQUESTS) * len(PLO_LINES)
    # One process a breadth-first level, not one a document.
    assert len(engine.batches) < len(PLO_LINES)


def test_an_engine_from_before_spot_batch_is_asked_a_document_at_a_time(tmp_path, monkeypatch):
    """`--batch` on an engine that does not know it is a usage error, exit 2:
    the worker then asks each document on its own, and keeps doing so."""
    import subprocess

    calls = []

    def run(argv, **kw):
        calls.append(list(argv))
        if "--batch" in argv:
            return subprocess.CompletedProcess(argv, 2, b"", b"unexpected argument '--batch'")
        return subprocess.CompletedProcess(argv, 0, b'{"one":1}\n', b"")

    monkeypatch.setattr(subprocess, "run", run)
    cli = EngineCli("engine.exe")
    asks = [{"response": "next-actions", "river_actions": ""},
            {"response": "plo", "river_actions": "X", "limit": 200, "weight_from": 0.01}]
    assert cli.spot_batch("a.hta", asks, work_dir=str(tmp_path)) == [b'{"one":1}\n'] * 2
    assert sum("--batch" in c for c in calls) == 1
    assert cli.spot_batch("a.hta", asks, work_dir=str(tmp_path)) == [b'{"one":1}\n'] * 2
    assert sum("--batch" in c for c in calls) == 1  # not asked again
    single = [c for c in calls if "--batch" not in c]
    assert single[1][single[1].index("--limit") + 1] == "200"
    assert single[1][single[1].index("--weight-from") + 1] == "0.01"
    assert os.listdir(tmp_path) == []  # the request file and its directory are gone


def test_a_batch_the_engine_refuses_fails_the_job_with_its_sentence(tmp_path, monkeypatch):
    import subprocess

    def run(argv, **kw):
        return subprocess.CompletedProcess(
            argv, 1, b"", b"error: spot batch request 3 (000003.json): --river-actions: no action 'R9'\n")

    monkeypatch.setattr(subprocess, "run", run)
    with pytest.raises(JobFailed, match="no action 'R9'"):
        EngineCli("engine.exe").spot_batch("a.hta", [{"response": "plo"}], work_dir=str(tmp_path))


@pytest.mark.skipif(not os.environ.get("HT_ENGINE_EXE"), reason="needs an engine build (HT_ENGINE_EXE)")
def test_a_real_engines_batch_publishes_the_bytes_one_process_a_document_does(tmp_path):
    """Every document of a real river solve, published through `spot --batch`
    and again one process a document: byte for byte the same. The engine is
    deterministic at a fixed iteration count, so the two solves are one."""
    exe = os.environ["HT_ENGINE_EXE"]
    published = []
    for batch in (True, False):
        settings = _settings(tmp_path / ("batch" if batch else "single"), threads=2, max_iterations=200)
        settings.engine_exe = exe
        engine = EngineCli(exe)
        engine._no_spot_batch = not batch
        fs = FakeFs()
        worker = Worker(fs=fs, api=FakeApi(), engine=engine,
                        registry=ArtifactRegistry(settings.artifact_dir, max_gb=1, ext=".hta"),
                        settings=settings)
        worker.process_job(_job(fs))
        assert worker.api.statuses()[-1] == "Done", worker.api.reports[-1]
        published.append({p: fs.files[p] for p in _published(fs) if "/spots/" in p})
    assert published[0] and published[0] == published[1]


def test_dry_run_states_the_decision_count():
    assert plo_spots.decisions_in_dry_run(
        "estimated peak memory: 205.8 MB\ntree: 27 nodes (10 decision, 17 terminal)\n") == 10
    assert plo_spots.decisions_in_dry_run("nothing about a tree") is None


# ------------------------------------------------------------------ the whole range

def _ranged(fs, job_id):
    return sorted(p for p in fs.uploads if p.endswith("/range.json.gz") and p.startswith(f"plosolutions/{job_id}/"))


def test_an_engine_with_the_range_response_publishes_each_decisions_whole_range(tmp_path):
    engine = FakeEngine()
    engine.has_range = True
    worker, fs = _worker(tmp_path, engine=engine)
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"], worker.api.reports[-1]

    base = f"plosolutions/{JOB_ID}"
    assert _ranged(fs, JOB_ID) == sorted(f"{base}/spots/{line or '_root'}/range.json.gz" for line in PLO_LINES)
    # Asked with the line alone: the whole range has no limit and no floor.
    asked = json.loads(gzip.decompress(fs.files[f"{base}/spots/X/range.json.gz"]))["asked"]
    assert asked == {"response": "range", "line": "X", "limit": None, "weight_from": None}
    # The other four are what they were, and solve.json says which decisions have a range.
    assert len(_published(fs)) == 1 + 5 * len(PLO_LINES)
    record = fs.json(f"{base}/solve.json")
    assert record["documents"]["ranges"] == [line or "_root" for line in PLO_LINES]
    assert [p for p in fs.uploads if p.startswith("plosolutions/")][-1] == f"{base}/solve.json"


def test_an_engine_from_before_the_range_response_is_never_asked_for_one(tmp_path):
    worker, fs = _worker(tmp_path)  # the fake engine has no range response unless told
    worker.process_job(_job(fs))
    assert worker.api.statuses()[-1] == "Done"
    assert _ranged(fs, JOB_ID) == []
    assert all(a["response"] != "range" for a in worker.engine.spots)
    assert "ranges" not in fs.json(f"plosolutions/{JOB_ID}/solve.json")["documents"]


def test_the_range_budget_goes_to_the_decisions_nearest_the_root(tmp_path):
    engine = FakeEngine()
    engine.has_range = True
    worker, fs = _worker(tmp_path, engine=engine, plo_range_decisions=2)
    worker.process_job(_job(fs))
    base = f"plosolutions/{JOB_ID}"
    walked = fs.json(f"{base}/solve.json")["documents"]["lines"]  # breadth first
    assert fs.json(f"{base}/solve.json")["documents"]["ranges"] == walked[:2]
    assert _ranged(fs, JOB_ID) == sorted(f"{base}/spots/{key}/range.json.gz" for key in walked[:2])

    off, fs_off = _worker(tmp_path / "off", engine=engine, plo_range_decisions=0)
    off.process_job(_job(fs_off))
    assert _ranged(fs_off, JOB_ID) == []


def test_a_turn_tree_gets_the_whole_range_of_its_turn_decisions_and_of_no_river(tmp_path):
    engine = turn_engine()
    engine.has_range = True
    worker, fs = _worker(tmp_path, engine=engine)
    worker.process_job(_turn_job(fs))
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"], worker.api.reports[-1]
    base = f"plosolutions/{TURN_JOB_ID}"
    turn_keys = [f"_turn/{line}" if line else "_root" for line in PLO_TURN_LINES]
    assert _ranged(fs, TURN_JOB_ID) == sorted(f"{base}/spots/{key}/range.json.gz" for key in turn_keys)
    assert sorted(fs.json(f"{base}/solve.json")["documents"]["ranges"]) == sorted(turn_keys)
    # 870 decisions, and a river's range was never asked for.
    assert not [a for a in engine.spots if a["response"] == "range" and a.get("board")]


@pytest.mark.parametrize("code, has", [(1, True), (2, False), (3, False)])
def test_the_engine_is_asked_once_whether_it_has_the_range_response(monkeypatch, code, has):
    """`spot --response range` on a file that is not there: an engine with the
    response goes on to fail on the file (exit 1), one from before it refuses
    the value as a usage error (exit 2)."""
    import subprocess

    calls = []

    def run(argv, **kw):
        calls.append(argv)
        return subprocess.CompletedProcess(argv, code, b"", b"")

    monkeypatch.setattr(subprocess, "run", run)
    cli = EngineCli("engine.exe")
    assert cli.spot_has_range() is has
    assert cli.spot_has_range() is has
    assert len(calls) == 1
    assert calls[0][:2] == ["engine.exe", "spot"] and calls[0][-2:] == ["--response", "range"]


def test_an_engine_that_cannot_be_run_has_no_range_response(monkeypatch):
    import subprocess

    def run(argv, **kw):
        raise OSError("no such file")

    monkeypatch.setattr(subprocess, "run", run)
    assert EngineCli("engine.exe").spot_has_range() is False


# ------------------------------------------------------------------ a turn

def test_a_turn_job_publishes_its_turn_and_a_river_for_every_card(tmp_path):
    worker, fs = _worker(tmp_path, engine=turn_engine())
    worker.process_job(_turn_job(fs))
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"], worker.api.reports[-1]

    base = f"plosolutions/{TURN_JOB_ID}"
    keys = _turn_keys()
    assert len(keys) == len(PLO_TURN_LINES) + len(PLO_TURN_DEALS) * 48 * len(PLO_LINES) == 870
    expected = {f"{base}/solve.json"} | {
        f"{base}/spots/{key or '_root'}/{name}.json.gz" for key in keys for name in DOCUMENTS}
    assert set(_published(fs)) == expected
    assert [p for p in fs.uploads if p.startswith("plosolutions/")][-1] == f"{base}/solve.json"

    record = fs.json(f"{base}/solve.json")
    assert sorted(record["documents"]["lines"]) == sorted(key or "_root" for key in keys)
    assert record["metadata"]["decision_node_count"] == PLO_TURN_NODES == 870
    # The turn's own target, not the river's.
    assert worker.engine.solve_configs[0]["budget"]["target_exploitable_pct"] == 0.1
    assert worker.engine.solve_configs[0]["board"] == PLO_TURN_BOARD


def test_a_turn_trees_documents_are_asked_with_the_line_and_the_card(tmp_path):
    worker, fs = _worker(tmp_path, engine=turn_engine())
    worker.process_job(_turn_job(fs))
    base = f"plosolutions/{TURN_JOB_ID}/spots"

    def asked(key, name):
        return json.loads(gzip.decompress(fs.files[f"{base}/{key}/{name}.json.gz"]))["asked"]

    # The root and a turn line: no board, since no card has been dealt.
    assert asked("_root", "solutions-200") == {
        "response": "plo", "line": "", "limit": 200, "weight_from": 0.01}
    assert asked("_turn/X-R10", "players") == {
        "response": "players", "line": "", "limit": None, "weight_from": None, "turn": "X-R10"}
    # A river: the turn line that reached it, and the whole board with its card.
    assert asked("_turn/X-X/2h/_root", "solutions-1000") == {
        "response": "plo", "line": "", "limit": 1000, "weight_from": 0.01,
        "turn": "X-X", "board": "Ah Kd 7c 4s 2h"}
    assert asked("_turn/R10-C/Qs/X-R10", "players") == {
        "response": "players", "line": "X-R10", "limit": None, "weight_from": None,
        "turn": "R10-C", "board": "Ah Kd 7c 4s Qs"}
    # No river is published for a card already on the board, or after a line
    # that ended the hand on the turn (the all-in call).
    assert not [p for p in fs.files if "/_turn/X-X/Ah/" in p or "/_turn/R10-R40-C/" in p]


def test_a_turn_tree_is_held_to_its_own_decision_cap_before_it_is_solved(tmp_path):
    engine = turn_engine()
    engine.dry_text = f"tree: 9001 nodes ({plo_spots.MAX_TURN_DECISIONS + 1} decision, 8000 terminal)\n"
    worker, fs = _worker(tmp_path, engine=engine)
    worker.process_job(_turn_job(fs))
    assert worker.api.statuses() == ["Failed"]
    error = worker.api.reports[-1]["error"]
    assert f"at most {plo_spots.MAX_TURN_DECISIONS}" in error and "each of the 48 cards" in error
    assert engine.calls == ["dry_run"]
    # A turn's count holds 48 rivers a line, so its cap is the larger one.
    assert plo_spots.max_decisions_for("turn") == plo_spots.MAX_TURN_DECISIONS > plo_spots.MAX_DECISIONS
    assert plo_spots.max_decisions_for("river") == plo_spots.max_decisions_for(None) == plo_spots.MAX_DECISIONS


def test_a_turn_walk_that_misses_part_of_the_tree_publishes_nothing(tmp_path):
    engine = turn_engine()
    engine.plo_metadata["decision_node_count"] = PLO_TURN_NODES + 1
    worker, fs = _worker(tmp_path, engine=engine)
    worker.process_job(_turn_job(fs))
    assert worker.api.statuses() == ["Solving", "Extracting", "Failed"]
    assert "reached 870 decisions and the artifact holds 871" in worker.api.reports[-1]["error"]
    assert _published(fs) == []


def test_the_walk_deals_every_card_after_an_action_that_ends_the_turn():
    doc = {"next_actions": {"available_actions": [
        {"action": {"code": "X", "is_hand_end": False, "next_street": True}},
        {"action": {"code": "F", "is_hand_end": True, "next_street": False}},
        {"action": {"code": "C", "is_hand_end": True, "next_street": True}},
        {"action": {"code": "R13.5", "is_hand_end": False, "next_street": False}},
    ]}}
    after = plo_spots.children(Spot(turn="X"), doc, ["2h", "3h"])
    assert after == [Spot(turn="X-X", card="2h"), Spot(turn="X-X", card="3h"), Spot(turn="X-R13.5")]
    # On the river of a turn tree, and in a river tree, an action stays on
    # its street or it is not a decision.
    assert plo_spots.children(Spot(turn="X-X", card="2h", river="X"), doc, ["2h", "3h"]) == [
        Spot(turn="X-X", card="2h", river="X-R13.5")]
    assert plo_spots.children(Spot(river="X"), doc, None) == [Spot(river="X-R13.5")]


def test_a_key_names_one_decision_and_no_two_trees_share_one():
    assert plo_spots.key_of(Spot()) == ""
    assert plo_spots.key_of(Spot(river="X-R10")) == "X-R10"
    assert plo_spots.key_of(Spot(turn="X-R10")) == "_turn/X-R10"
    assert plo_spots.key_of(Spot(turn="X-X", card="2h")) == "_turn/X-X/2h/_root"
    assert plo_spots.key_of(Spot(turn="X-X", card="2h", river="R10")) == "_turn/X-X/2h/R10"
    assert plo_spots.spot_path("j", plo_spots.key_of(Spot(turn="X-X", card="2h")), "players") == \
        "plosolutions/j/spots/_turn/X-X/2h/_root/players.json.gz"
    for where in (Spot(), Spot(river="X-R10"), Spot(turn="X-R10"), Spot(turn="X-X", card="2h"),
                  Spot(turn="X-X", card="2h", river="R10")):
        assert plo_spots.spot_of(plo_spots.key_of(where)) == where


def test_a_tree_that_starts_on_another_street_is_not_walked():
    def spot(response, where, limit, weight):
        return json.dumps({"next_actions": {"available_actions": [], "game": {
            "board": "AhKd7c", "current_street": {"type": "FLOP"}}}}).encode("utf-8")

    with pytest.raises(plo_spots.SpotWalkError, match="starts on a street"):
        plo_spots.walk(spot)


def test_a_plo_solve_gets_the_memory_limit_sized_for_it(tmp_path):
    # Three quarters of the machine between the slots, never under the plain limit.
    assert auto_plo_memory_limit_gb(24.0, 2, 256.0) == 96
    assert auto_plo_memory_limit_gb(24.0, 1, 16.0) == 24.0
    assert auto_plo_memory_limit_gb(24.0, 2, None) == 24.0
    sized = _settings(tmp_path, plo_memory_limit_gb=96.0)
    assert compose_solve_config(PLO_TURN_TREE, artifact_path="/a.hta",
                                settings=sized)["memory_limit_gb"] == 96.0
    assert compose_solve_config({**PLO_TREE, "game": "nlhe"}, artifact_path="/a.hta",
                                settings=sized)["memory_limit_gb"] == 24.0
    # Unset, a PLO solve is held to the plain limit.
    assert compose_solve_config(PLO_TREE, artifact_path="/a.hta",
                                settings=_settings(tmp_path))["memory_limit_gb"] == 24.0
    named = Settings.from_env({"HT_PLO_MEMORY_LIMIT_GB": "40", "HT_PLO_TURN_ACCURACY_POT_PCT": "0.25",
                               "HT_SPOT_WORKERS": "3"})
    assert named.memory_limit_for("plo") == 40.0 and named.memory_limit_for("nlhe") == 24.0
    assert named.accuracy_for("plo", "turn") == 0.25 and named.spot_workers == 3
    assert Settings.from_env({}).memory_limit_for("plo") >= 24.0


def test_the_report_says_what_a_turn_is_solved_to(tmp_path):
    solve = capabilities_report(_settings(tmp_path), None)["pipeline"]["solve"]
    assert solve["per_game"]["plo"] == {
        "target_exploitable_pct": 0.02,
        "multiway": {"min_seats": 3, "target_exploitable_pct": None, "deals": 1_500_000_000,
                     "max_seconds": 2700.0, "core": "sampled", "abstraction": "monker_plo"},
        "per_street": {"turn": {"target_exploitable_pct": 0.1},
                       "flop": {"target_exploitable_pct": None, "deals": 1_000_000_000,
                                "max_seconds": 2700.0, "core": "sampled", "abstraction": "monker_plo"}},
    }


# ------------------------------------------------- the published contract

def _fixture(layout):
    return published.load(FIXTURE, layout)


@pytest.mark.parametrize("layout", published.LAYOUTS)
def test_the_fixture_is_laid_out_as_this_module_lays_a_solve_out(layout):
    """Runs everywhere, engine or not: the committed real output sits where
    this module puts it, one of each document for every line its own
    solve.json lists, so a change to the layout has to regenerate the fixture
    - and with it the file the backend serves from in its tests. In layout 1
    that is a blob a document; in layout 2 a river, which is one street, is
    one file with a member a document."""
    fixture = _fixture(layout)
    job_id = fixture["job_id"]
    files = fixture["files"]
    base = plo_spots.solve_base(job_id)
    record = files[f"{base}/solve.json"]
    assert record["layout"] == layout and record["game"] == "plo"
    assert record["documents"]["hand_limits"] == list(plo_spots.HAND_LIMITS)
    assert record["documents"]["weight_from"] == plo_spots.WEIGHT_FROM
    lines = ["" if line == plo_spots.ROOT_LINE else line for line in record["documents"]["lines"]]
    assert len(lines) == record["metadata"]["decision_node_count"]
    if layout == plo_spots.LAYOUT:
        expected = {plo_spots.spot_path(job_id, line, name) for line in lines for name, *_ in plo_spots.REQUESTS}
    else:
        expected = {f"{base}/streets/_root.zip"}
        assert set(files[f"{base}/streets/_root.zip"]) == {
            f"{line or '_root'}/{name}.json.gz" for line in lines for name, *_ in plo_spots.REQUESTS}
    # Every decision of a river also has its whole range (the tree is small),
    # which is a blob of its own in either layout.
    assert record["documents"]["ranges"] == record["documents"]["lines"]
    expected |= {plo_spots.spot_path(job_id, line, plo_spots.RANGE_DOCUMENT) for line in lines}
    assert set(files) == expected | {f"{base}/solve.json"}
    for line in lines:
        whole = files[plo_spots.spot_path(job_id, line, plo_spots.RANGE_DOCUMENT)]["range"]
        assert whole["num_hands"] == len(whole["weight"]) == len(whole["classes"]["values"])
        assert len(whole["hands"]) == whole["num_hands"] * whole["hand_chars"]
    # The tree document of every line names the lines after it.
    for line in lines:
        doc = published.document(files, job_id, line, "next-actions", layout=layout, game="plo")
        assert set(plo_spots.child_lines(line, doc)) <= set(lines)


def test_the_fixture_holds_its_street_file_as_the_worker_uploaded_it():
    """The river fixture keeps its one street file twice: parsed, a member a
    document, and as the bytes that went up (`archives`). The bytes are what
    the backend's reader is held to. Each member is a gzipped document, and
    it is STORED: its bytes are in the file as they are, which is what lets
    the API hand a member on as it hands a blob on."""
    import base64
    fixture = _fixture(plo_spots.LAYOUT_STREETS)
    path = f"{plo_spots.solve_base(fixture['job_id'])}/streets/_root.zip"
    assert set(fixture["archives"]) == {path}
    data = base64.b64decode(fixture["archives"][path])
    members = plo_spots.unpack_street(data)
    assert list(members)[:2] == ["_root/next-actions.json.gz", "_root/solutions-200.json.gz"]
    assert {name: json.loads(gzip.decompress(member)) for name, member in members.items()} == fixture["files"][path]
    for name, member in members.items():
        assert member[:2] == b"\x1f\x8b" and member in data, name
    # Packing the members again gives the same members back, in the same
    # order, and the same file each time: there is nothing in it but them.
    lines = {}
    for name, member in members.items():
        line, _, document = name.partition("/")
        lines.setdefault(line, {})[document[:-len(".json.gz")]] = member
    again = plo_spots.pack_street(("" if line == "_root" else line, docs) for line, docs in lines.items())
    assert list(plo_spots.unpack_street(again).items()) == list(members.items())
    assert len(again) == len(data)
    assert again == plo_spots.pack_street(("" if line == "_root" else line, docs) for line, docs in lines.items())


def _scrub(record):
    """Take out of a solve.json what is this machine's and different every run."""
    record["solved_utc"] = "2026-12-04T00:00:00+00:00"
    for key in ("wall_time_s", "setup_time_s", "export_time_s", "peak_rss_bytes", "peak_commit_bytes",
                "solve_peak_rss_bytes", "convergence"):
        record["metadata"].pop(key, None)
    (record["metadata"].get("solved") or {}).pop("measured_at_solve_s", None)
    (record["metadata"].get("config") or {}).get("output", {}).pop("path", None)
    (record["metadata"].get("config") or {}).get("budget", {}).pop("stop_file", None)


def _turn_fixture(layout):
    return published.load(TURN_FIXTURE, layout)


# A river of a turn tree, by its card: a blob under the river's keys, or the
# river's own street file.
_RIVER_OF_A_TURN = re.compile(r"/(?:spots/_turn/[^/]+/([2-9TJQKA][shdc])/|streets/_turn/[^/]+/([2-9TJQKA][shdc])\.zip$)")


def _in_turn_fixture(path):
    """The turn fixture keeps the solve record, every turn decision and the
    rivers of TURN_FIXTURE_CARDS: all 48 would be megabytes of the same shapes."""
    m = _RIVER_OF_A_TURN.search(path)
    return m is None or (m.group(1) or m.group(2)) in TURN_FIXTURE_CARDS


@pytest.mark.parametrize("layout", published.LAYOUTS)
def test_the_turn_fixture_is_laid_out_as_this_module_lays_a_solve_out(layout):
    """As the river fixture's test above, for a tree that starts on the turn:
    solve.json lists every decision, the keys it lists cover the artifact's
    node count with all 48 cards behind each river node, and each kept tree
    document leads only to decisions the record lists. In layout 2 the turn
    is one file and each river after a line and a card another."""
    fixture = _turn_fixture(layout)
    job_id = fixture["job_id"]
    files = fixture["files"]
    base = plo_spots.solve_base(job_id)
    record = files[f"{base}/solve.json"]
    assert record["layout"] == layout and record["game"] == "plo"
    board = plo_spots.board_cards(record["metadata"]["board"])
    assert len(board) == 4
    rivers = [card for card in plo_spots.DECK if card not in board]
    keys = ["" if key == plo_spots.ROOT_LINE else key for key in record["documents"]["lines"]]
    assert len(keys) == record["metadata"]["decision_node_count"]
    # Where each document of each decision is: a blob, or a member of a file.
    places = {plo_spots.locate(job_id, key, name, layout=layout, game="plo"): key
              for key in keys for name, *_ in plo_spots.REQUESTS}
    # The turn's own decisions have their whole range; no river does. A
    # whole range is a blob of its own in either layout.
    ranged = ["" if key == plo_spots.ROOT_LINE else key for key in record["documents"]["ranges"]]
    assert ranged == [key for key in keys if not plo_spots.spot_of(key).card]
    places.update({(plo_spots.spot_path(job_id, key, plo_spots.RANGE_DOCUMENT), None): key for key in ranged})
    kept = {place for place in places if _in_turn_fixture(place[0])}
    assert set(files) == {path for path, _ in kept} | {f"{base}/solve.json"}
    held = {(path, member) for path, content in files.items() if path.endswith(".zip") for member in content}
    assert held == {place for place in kept if place[1] is not None}
    if layout == plo_spots.LAYOUT_STREETS:
        # One file for the turn, and one for the river after each line that
        # deals a card and each card the fixture keeps.
        streets = sorted(path[len(base) + 1:] for path in published.street_files(files))
        assert streets[0] == "streets/_root.zip"
        assert len(streets) == 1 + len({plo_spots.spot_of(key).turn for key in keys
                                        if plo_spots.spot_of(key).card}) * len(TURN_FIXTURE_CARDS)
        assert all(path.startswith("streets/_turn/") and path[-6:-4] in TURN_FIXTURE_CARDS for path in streets[1:])
        assert f"{base}/streets/_turn/X-X/2h.zip" in files
        assert "_root/players.json.gz" in files[f"{base}/streets/_turn/X-X/2h.zip"]
        assert "X-X/next-actions.json.gz" not in files[f"{base}/streets/_root.zip"]
    seen_cards = set()
    for (path, member) in kept:
        if not (member or path).endswith("/next-actions.json.gz"):
            continue
        where = plo_spots.spot_of(places[(path, member)])
        seen_cards.add(where.card)
        doc = files[path] if member is None else files[path][member]
        after = plo_spots.children(where, doc, rivers)
        assert {plo_spots.key_of(child) for child in after} <= set(keys), path
        street = doc["next_actions"]["game"]["current_street"]["type"]
        assert street == ("RIVER" if where.card else "TURN"), path
    assert seen_cards == {""} | set(TURN_FIXTURE_CARDS)


@pytest.mark.skipif(not os.environ.get("HT_ENGINE_EXE"), reason="needs an engine build (HT_ENGINE_EXE)")
@pytest.mark.parametrize("layout", published.LAYOUTS)
def test_a_real_engine_publishes_a_turn_as_the_fixture_holds_it(tmp_path, layout):
    """The turn path with engine.exe behind it: a tree that starts on a
    four-card board, solved, and `engine spot` asked for every turn decision
    and for every river decision after each of the 48 cards. Published in
    each layout, as the API it reports to reads. Writes the fixtures (the
    rivers of two cards) under UPDATE_FIXTURES=1."""
    exe = os.environ["HT_ENGINE_EXE"]
    settings = _settings(tmp_path, threads=2, max_iterations=400)
    settings.engine_exe = exe
    fs = FakeFs()
    worker = Worker(fs=fs, api=FakeApi(), engine=EngineCli(exe),
                    registry=ArtifactRegistry(settings.artifact_dir, max_gb=1, ext=".hta"),
                    settings=settings)
    published.api_reads(worker, layout)
    worker.process_job(_turn_job(fs))
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"], worker.api.reports[-1]

    uploaded = _published(fs)
    record = fs.json(f"plosolutions/{TURN_JOB_ID}/solve.json")
    keys = ["" if key == "_root" else key for key in record["documents"]["lines"]]
    assert len(keys) == record["metadata"]["decision_node_count"]
    if layout == plo_spots.LAYOUT:
        # Every decision went up: four documents for each key the record
        # lists, and the whole range of each turn decision.
        assert len(uploaded) == 1 + 4 * len(keys) + len(record["documents"]["ranges"])
    else:
        # ... as a file for the turn and one for each river, the ranges apart.
        streets = {plo_spots.street_key(plo_spots.street_start(plo_spots.spot_of(key))) for key in keys}
        assert len(uploaded) == 1 + len(streets) + len(record["documents"]["ranges"])
        assert sum(len(fs.json(path)) for path in uploaded if path.endswith(".zip")) == 4 * len(keys)
    files = published.snapshot(fs, _in_turn_fixture)
    _scrub(files[f"plosolutions/{TURN_JOB_ID}/solve.json"])

    if os.environ.get("UPDATE_FIXTURES"):
        published.write(TURN_FIXTURE, layout, TURN_JOB_ID, files)
    fixture = _turn_fixture(layout)
    assert fixture["job_id"] == TURN_JOB_ID
    assert set(files) == set(fixture["files"])
    assert published.trees(files) == published.trees(fixture["files"])


@pytest.mark.skipif(not os.environ.get("HT_ENGINE_EXE"), reason="needs an engine build (HT_ENGINE_EXE)")
@pytest.mark.parametrize("layout", published.LAYOUTS)
def test_a_real_engine_publishes_what_the_fixture_holds(tmp_path, layout):
    """The whole PLO path with engine.exe behind it: dry-run, solve, the
    artifact's metadata and `engine spot` for every decision, published in
    each layout. Writes the fixtures under UPDATE_FIXTURES=1; otherwise
    holds a fresh solve to its layout and its tree (the strategies
    themselves are the engine's to pin)."""
    exe = os.environ["HT_ENGINE_EXE"]
    settings = _settings(tmp_path, threads=2, max_iterations=400)
    settings.engine_exe = exe
    fs = FakeFs()
    worker = Worker(fs=fs, api=FakeApi(), engine=EngineCli(exe),
                    registry=ArtifactRegistry(settings.artifact_dir, max_gb=1, ext=".hta"),
                    settings=settings)
    published.api_reads(worker, layout)
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"], worker.api.reports[-1]

    files = published.snapshot(fs)
    _scrub(files[f"plosolutions/{JOB_ID}/solve.json"])

    if os.environ.get("UPDATE_FIXTURES"):
        # The street file as it went up, too: what the API's reader is held to.
        published.write(FIXTURE, layout, JOB_ID, files,
                        archives={path: fs.files[path] for path in published.street_files(files)})
    fixture = _fixture(layout)
    assert fixture["job_id"] == JOB_ID
    assert set(files) == set(fixture["files"])
    assert published.trees(files) == published.trees(fixture["files"])
