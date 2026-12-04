"""A Pot-Limit Omaha job: the same claim and stages as a hold'em one, and a
different publication - `engine spot`'s documents for every decision, under
the job's own prefix, with no bundle, manifest, index entry or kept artifact.

The layout those documents are published in is a contract with the API
(backend/Services/PloSolveStore.cs), pinned by tests/fixtures/plo_published.json:
real engine output through the real worker code, which the backend suite
serves from. Regenerate it with an engine build:

    HT_ENGINE_EXE=<engine.exe> UPDATE_FIXTURES=1 python -m pytest tests/test_plo_job.py
"""

import gzip
import json
import os

import pytest

import plo_spots
from artifact_registry import ArtifactRegistry
from ht_fakes import (
    PLO_BLOB_PATH, PLO_BOARD_KEY, PLO_LINES, PLO_TREE, FakeApi, FakeEngine, FakeFs, plo_gametree_blob,
)
from ht_solve_watcher import (
    PIPELINE_LIMITS, EngineCli, JobFailed, Settings, Worker, compose_solve_config, limits_for,
    pipeline_refusal,
)

JOB_ID = "3f2c1d7e-8a4b-4c6d-9e0f-1a2b3c4d5e6f"
_HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURE = os.path.join(_HERE, "fixtures", "plo_published.json")
# The upload /solver emits for its default PLO river. A frontend spec holds it
# to the page's own builder and the backend suite posts it; here its tree is
# what this pipeline, and a real engine, are asked to carry.
PAGE_UPLOAD = os.path.join(_HERE, "..", "..", "frontend", "e2e", "fixtures", "solver-plo-upload.json")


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


def _job(fs, blob=None):
    fs.put_json(PLO_BLOB_PATH, blob if blob is not None else plo_gametree_blob())
    return {"id": JOB_ID, "blobPath": PLO_BLOB_PATH, "attemptCount": 1}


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
    hold_em = compose_solve_config({**PLO_TREE, "game": "nlhe"}, artifact_path="/a.hta",
                                   settings=_settings(tmp_path))
    assert hold_em["budget"]["target_exploitable_pct"] == 0.2
    own = _settings(tmp_path, accuracy_pot_pct=0.5, plo_accuracy_pot_pct=0.05)
    assert own.accuracy_for("plo") == 0.05 and own.accuracy_for("nlhe") == 0.5
    assert own.accuracy_for(None) == 0.5

    worker, fs = _worker(tmp_path)
    worker.process_job(_job(fs))
    solved = worker.engine.solve_configs[0]
    assert solved["game"] == "plo" and "isomorphism" not in solved
    assert solved["output"]["path"].endswith(f"job-{JOB_ID}/solve.hta")


# ------------------------------------------------------------- the refusals

def _tree(**overrides):
    return {**PLO_TREE, **overrides}


def test_a_plo_river_is_inside_the_limits():
    assert pipeline_refusal(PLO_TREE) is None


@pytest.mark.parametrize("tree, limit", [
    (_tree(board="Ah Kd 7c"), "starting_streets"),
    (_tree(board="Ah Kd 7c 4s"), "starting_streets"),
    (_tree(players=PLO_TREE["players"] + [{"seat": "SB", "stack": 8000, "range": "*"}]), "players"),
])
def test_a_plo_tree_outside_its_own_limits_is_refused_with_plos_reason(tree, limit):
    refusal = pipeline_refusal(tree)
    assert refusal is not None
    assert PIPELINE_LIMITS["per_game"]["plo"][limit]["reason"] in refusal
    assert limits_for("plo")[limit] == PIPELINE_LIMITS["per_game"]["plo"][limit]


def test_a_game_without_its_own_entry_is_held_to_the_tables_top_level():
    assert limits_for("nlhe") == {"players": PIPELINE_LIMITS["players"],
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

def _page_tree():
    with open(PAGE_UPLOAD, "r", encoding="utf-8") as f:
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

    def spot(response, line, limit, weight):
        return engine.spot(__file__, response, river_actions=line, limit=limit, weight_from=weight)

    with pytest.raises(plo_spots.SpotWalkError, match="more than 3 decisions"):
        plo_spots.walk(spot, max_decisions=3)
    assert list(plo_spots.walk(spot)) == PLO_LINES


def test_dry_run_states_the_decision_count():
    assert plo_spots.decisions_in_dry_run(
        "estimated peak memory: 205.8 MB\ntree: 27 nodes (10 decision, 17 terminal)\n") == 10
    assert plo_spots.decisions_in_dry_run("nothing about a tree") is None


# ------------------------------------------------- the published contract

def _fixture():
    with open(FIXTURE, "r", encoding="utf-8") as f:
        return json.load(f)


def test_the_fixture_is_laid_out_as_this_module_lays_a_solve_out():
    """Runs everywhere, engine or not: the committed real output sits at the
    paths `spot_path` builds, one of each document for every line its own
    solve.json lists, so a change to the layout has to regenerate the fixture
    - and with it the file the backend serves from in its tests."""
    fixture = _fixture()
    job_id = fixture["job_id"]
    record = fixture["files"][f"{plo_spots.solve_base(job_id)}/solve.json"]
    assert record["layout"] == plo_spots.LAYOUT and record["game"] == "plo"
    assert record["documents"]["hand_limits"] == list(plo_spots.HAND_LIMITS)
    assert record["documents"]["weight_from"] == plo_spots.WEIGHT_FROM
    lines = ["" if line == plo_spots.ROOT_LINE else line for line in record["documents"]["lines"]]
    assert len(lines) == record["metadata"]["decision_node_count"]
    expected = {f"{plo_spots.solve_base(job_id)}/solve.json"} | {
        plo_spots.spot_path(job_id, line, name) for line in lines for name, *_ in plo_spots.REQUESTS}
    assert set(fixture["files"]) == expected
    # The tree document of every line names the lines after it.
    for line in lines:
        doc = fixture["files"][plo_spots.spot_path(job_id, line, "next-actions")]
        assert set(plo_spots.child_lines(line, doc)) <= set(lines)


@pytest.mark.skipif(not os.environ.get("HT_ENGINE_EXE"), reason="needs an engine build (HT_ENGINE_EXE)")
def test_a_real_engine_publishes_what_the_fixture_holds(tmp_path):
    """The whole PLO path with engine.exe behind it: dry-run, solve, the
    artifact's metadata and `engine spot` for every decision. Writes the
    fixture under UPDATE_FIXTURES=1; otherwise holds a fresh solve to its
    layout and its tree (the strategies themselves are the engine's to pin)."""
    exe = os.environ["HT_ENGINE_EXE"]
    settings = _settings(tmp_path, threads=2, max_iterations=400)
    settings.engine_exe = exe
    fs = FakeFs()
    worker = Worker(fs=fs, api=FakeApi(), engine=EngineCli(exe),
                    registry=ArtifactRegistry(settings.artifact_dir, max_gb=1, ext=".hta"),
                    settings=settings)
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"], worker.api.reports[-1]

    files = {path: fs.json(path) for path in _published(fs)}
    record = files[f"plosolutions/{JOB_ID}/solve.json"]
    # This machine's, and different every run.
    record["solved_utc"] = "2026-12-04T00:00:00+00:00"
    for key in ("wall_time_s", "setup_time_s", "export_time_s", "peak_rss_bytes", "peak_commit_bytes",
                "solve_peak_rss_bytes", "convergence"):
        record["metadata"].pop(key, None)
    (record["metadata"].get("solved") or {}).pop("measured_at_solve_s", None)
    (record["metadata"].get("config") or {}).get("output", {}).pop("path", None)
    (record["metadata"].get("config") or {}).get("budget", {}).pop("stop_file", None)

    if os.environ.get("UPDATE_FIXTURES"):
        with open(FIXTURE, "w", encoding="utf-8", newline="\n") as f:
            json.dump({"job_id": JOB_ID, "files": files}, f, indent=1, sort_keys=True)
            f.write("\n")
    fixture = _fixture()
    assert fixture["job_id"] == JOB_ID
    assert set(files) == set(fixture["files"])
    for path, doc in files.items():
        if path.endswith("/next-actions.json.gz"):
            assert doc == fixture["files"][path], path
