"""The capabilities report: what the worker tells the API it can solve.

Three things are pinned here. The pipeline's limits are stated once and are
what a job is actually held to (a report that promised more than
`_solve_and_publish` accepts would put an option on /solver that fails every
time). They never claim more than the engine does. And a worker that is newer
than the API it talks to keeps solving: the report is advisory.
"""

import json
import os
import subprocess
import threading
import time

import pytest

import api_client
import ht_solve_watcher
from artifact_registry import ArtifactRegistry
from ht_fakes import (
    BLOB_PATH, ENGINE_TREE, FakeApi, FakeEngine, FakeFs, engine_capabilities_fixture, gametree_blob,
)
from ht_solve_watcher import (
    PIPELINE_LIMITS, EngineCli, Settings, Worker, capabilities_report, compose_solve_config,
    cores_for, limits_for, pipeline_refusal,
)
from test_api_client import Resp


def _settings(tmp_path, **kw):
    return Settings(engine_exe="engine.exe", artifact_dir=str(tmp_path / "artifacts"),
                    work_dir=str(tmp_path / "work"), watcher_id="m13001", claim_poll_secs=0.01, **kw)


def _worker(tmp_path, *, engine=None, api=None, **kw):
    settings = _settings(tmp_path, **kw)
    fs = FakeFs()
    worker = Worker(fs=fs, api=api or FakeApi(), engine=engine or FakeEngine(),
                    registry=ArtifactRegistry(settings.artifact_dir, max_gb=1, ext=".hta"),
                    settings=settings)
    return worker, fs


def _job(fs, blob):
    fs.put_json(BLOB_PATH, blob)
    return {"id": "job-1", "blobPath": BLOB_PATH, "attemptCount": 1}


def _tree(**overrides):
    return {**ENGINE_TREE, **overrides}


THREE_PLAYERS = ENGINE_TREE["players"] + [{"seat": "BB", "stack": 400, "range": "AA"}]
# One seat more than a worker takes until it has been measured with more
# (HT_NLHE_MAX_SEATS, three by default; tests/test_multiway.py).
FOUR_PLAYERS = THREE_PLAYERS + [{"seat": "CO", "stack": 400, "range": "KK"}]


# ------------------------------------------------------------- the limits

def test_the_tree_the_site_sends_is_inside_the_limits():
    assert pipeline_refusal(ENGINE_TREE) is None


@pytest.mark.parametrize("tree, limit", [
    (_tree(players=FOUR_PLAYERS), "players"),
    (_tree(players=ENGINE_TREE["players"][:1]), "players"),
    (_tree(board="8d 4c"), "starting_streets"),
    (_tree(board="8d 4c 2c Th 5s 9h"), "starting_streets"),
    (_tree(board=""), "starting_streets"),
    # Five-card Omaha: a game this pipeline does not carry. (Pot-Limit
    # Omaha itself is carried, with limits of its own: tests/test_plo_job.py.)
    (_tree(game="plo5"), "games"),
])
def test_a_tree_outside_a_limit_is_refused_with_that_limits_own_reason(tree, limit):
    refusal = pipeline_refusal(tree)
    assert refusal is not None
    # The reason a job is failed with is the reason the API was given: the
    # game's own where it has limits of its own, the table's otherwise.
    stated = PIPELINE_LIMITS[limit] if limit == "games" else limits_for(tree.get("game") or "nlhe")[limit]
    assert stated["reason"] in refusal


def test_a_heads_up_holdem_tree_starts_on_any_of_the_three_streets():
    """A turn (four cards) and a river (five) are carried since 2026-12-25:
    the board is published with that street as its root."""
    assert limits_for("nlhe")["starting_streets"]["allowed"] == ["flop", "turn", "river"]
    assert pipeline_refusal(_tree(board="8d 4c 2c Th")) is None
    assert pipeline_refusal(_tree(board="8d 4c 2c Th 5s")) is None


@pytest.mark.parametrize("board", ["8d 4c 2c Th", "8d 4c 2c Th 5s"])
def test_three_players_still_start_on_the_flop(board):
    """Three seats are the sampled core's flop, published a street at a
    time; the wider list above is heads-up's alone."""
    refusal = pipeline_refusal(_tree(players=THREE_PLAYERS, board=board))
    assert refusal is not None and ht_solve_watcher.NLHE_MULTIWAY_STREET_REASON in refusal
    assert pipeline_refusal(_tree(players=THREE_PLAYERS)) is None


def test_a_job_outside_the_limits_fails_before_the_engine_is_asked(tmp_path):
    worker, fs = _worker(tmp_path)
    worker.process_job(_job(fs, gametree_blob(EngineTree=_tree(players=FOUR_PLAYERS))))
    assert worker.api.statuses() == ["Failed"]
    assert limits_for("nlhe")["players"]["reason"] in worker.api.reports[-1]["error"]
    assert worker.engine.calls == []


def test_the_limits_never_claim_more_than_the_engine_does():
    """The worker's table is a restriction of the engine's document. If it
    named a game, a seat count or a street this engine build does not solve,
    the page would be told the pipeline allows what nothing can run."""
    doc = engine_capabilities_fixture()
    for game in PIPELINE_LIMITS["games"]["allowed"]:
        assert game in doc["games"]
        engine_game = doc["games"][game]
        seats, streets = set(), set()
        for core in cores_for(game):
            own = engine_game["cores"][core]
            seats |= set(own["seats"])
            # A core with streets of its own (PLO's sampled one: the flop)
            # starts a tree there; the others on the game's streets.
            streets |= set(own.get("starting_streets") or engine_game["starting_streets"])
        limits = limits_for(game)
        assert set(limits["players"]["allowed"]) <= seats
        assert set(limits["starting_streets"]["allowed"]) <= streets
    # A game with limits of its own is a game the pipeline carries.
    assert set(PIPELINE_LIMITS["per_game"]) <= set(PIPELINE_LIMITS["games"]["allowed"])


def test_the_core_the_limits_name_is_the_core_a_job_is_solved_on(tmp_path):
    config = compose_solve_config(ENGINE_TREE, artifact_path="/a.hta", settings=_settings(tmp_path))
    # No algorithm.family is the engine's vectorized core.
    assert [config["algorithm"].get("family", "vectorized")] == PIPELINE_LIMITS["cores"]


# -------------------------------------------------------------- the report

def test_the_report_carries_the_engine_document_verbatim_beside_the_limits(tmp_path):
    doc = engine_capabilities_fixture()
    settings = _settings(tmp_path, accuracy_pot_pct=0.3, solve_timeout_secs=900.0, solve_slots=1)
    report = capabilities_report(settings, doc)

    assert report["watcherId"] == "m13001"
    assert report["solver"] == "htsolver"
    assert report["engine"] == doc
    for key, value in PIPELINE_LIMITS.items():
        assert report["pipeline"][key] == value
    assert report["pipeline"]["solve"] == {
        "target_exploitable_pct": 0.3, "timeout_secs": 900.0, "slots": 1,
        # What of a flop published as documents is up when it is solved,
        # beyond the flop (tests/test_turn_prepublish.py).
        "turns_at_solve": {"max_streets": settings.turn_prepublish_streets,
                           "max_seconds": settings.turn_prepublish_seconds, "whole_ranges": True},
        "per_game": {"nlhe": {"per_street": {"turn": {"target_exploitable_pct": 0.05},
                                             "river": {"target_exploitable_pct": 0.02}},
                              "multiway": {"min_seats": 3, "target_exploitable_pct": None,
                                           "deals": settings.multiway_deals,
                                           "max_seconds": settings.multiway_max_seconds,
                                           "core": "sampled", "abstraction": "monker"}},
                     "plo": {"target_exploitable_pct": 0.02,
                             "multiway": {"min_seats": 3, "target_exploitable_pct": None,
                                          "deals": settings.multiway_deals,
                                          "max_seconds": settings.multiway_max_seconds,
                                          "core": "sampled", "abstraction": "monker_plo"},
                             "per_street": {"turn": {"target_exploitable_pct": 0.1},
                                            "flop": {"target_exploitable_pct": None, "deals": 1_000_000_000,
                                                      "max_seconds": 2700.0, "core": "sampled",
                                                      "abstraction": "monker_plo"}}}}}
    # A copy, so a caller cannot edit the worker's own table through it.
    report["pipeline"]["players"]["allowed"].append(9)
    assert PIPELINE_LIMITS["players"]["allowed"] == [2]


def test_the_report_is_the_one_the_api_is_tested_against():
    """tests/fixtures/capabilities_report.json is also the backend suite's
    input (backend/Tests/SolverCapabilitiesTests.cs links this very file), so
    a change to what the worker sends has to be made there too. Regenerate it
    by dumping this call with indent=1."""
    settings = Settings(engine_exe="engine.exe", artifact_dir="a", work_dir="w",
                        watcher_id="fixture-worker")
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures",
                        "capabilities_report.json")
    with open(path, "r", encoding="utf-8") as f:
        assert capabilities_report(settings, engine_capabilities_fixture()) == json.load(f)


def test_an_engine_without_the_command_is_reported_as_no_document(tmp_path):
    report = capabilities_report(_settings(tmp_path), None)
    assert report["engine"] is None
    assert report["pipeline"]["players"] == PIPELINE_LIMITS["players"]


def test_the_worker_asks_its_engine_once_and_reports_what_it_said(tmp_path):
    worker, _ = _worker(tmp_path)
    assert worker.report_capabilities_once() is True
    assert worker.report_capabilities_once() is True
    assert worker.engine.capability_calls == 1
    sent = worker.api.capability_reports
    assert len(sent) == 2 and sent[0] == sent[1]
    assert sent[0]["engine"]["schema"] == 1 and "nlhe" in sent[0]["engine"]["games"]


def test_a_worker_newer_than_its_api_keeps_solving(tmp_path):
    api = FakeApi()
    api.capabilities_route = False           # the API answers 404 on the report
    worker, fs = _worker(tmp_path, api=api)
    assert worker.report_capabilities_once() is False
    worker.process_job(_job(fs, gametree_blob()))
    assert worker.api.statuses()[-1] == "Done"


def test_a_report_that_raises_is_swallowed(tmp_path):
    class Exploding(FakeApi):
        def report_capabilities(self, report):
            raise RuntimeError("socket closed")

    worker, _ = _worker(tmp_path, api=Exploding())
    assert worker.report_capabilities_once() is False


def test_run_reports_at_startup_and_a_drain_does_not_wait_on_the_report_timer(tmp_path):
    worker, _ = _worker(tmp_path, capabilities_report_secs=3600.0)
    result = {}
    runner = threading.Thread(target=lambda: result.setdefault("rc", worker.run()))
    runner.start()
    deadline = time.time() + 5
    while not worker.api.capability_reports and time.time() < deadline:
        time.sleep(0.01)
    assert len(worker.api.capability_reports) == 1

    # The next report is an hour away; a drain must not sit that out.
    open(worker.settings.drain_file, "w").close()
    runner.join(timeout=10)
    assert not runner.is_alive()
    assert result["rc"] == 0
    assert len(worker.api.capability_reports) == 1


# ------------------------------------------------------------- the engine

class _Proc:
    def __init__(self, returncode, stdout="", stderr=""):
        self.returncode, self.stdout, self.stderr = returncode, stdout, stderr


def _engine_printing(monkeypatch, proc):
    calls = []

    def fake_run(argv, **kw):
        calls.append(argv)
        if isinstance(proc, Exception):
            raise proc
        return proc

    monkeypatch.setattr(subprocess, "run", fake_run)
    return calls


def test_engine_cli_reads_the_document(monkeypatch):
    calls = _engine_printing(monkeypatch, _Proc(0, '{"schema": 1, "games": {}}'))
    assert EngineCli("engine.exe").capabilities() == {"schema": 1, "games": {}}
    assert calls == [["engine.exe", "capabilities"]]


@pytest.mark.parametrize("proc", [
    _Proc(2, stderr="unknown subcommand 'capabilities'\nusage:\n"),   # an older build
    _Proc(0, "not json"),
    _Proc(0, "[1, 2]"),
    OSError("no such file"),
    subprocess.TimeoutExpired("engine.exe", 60),
])
def test_engine_cli_says_none_when_the_engine_cannot_say(monkeypatch, proc):
    _engine_printing(monkeypatch, proc)
    assert EngineCli("engine.exe").capabilities() is None


# ----------------------------------------------------------- the API client

class _Http:
    def __init__(self, response):
        self.response = response
        self.calls = []

    def post(self, url, **kw):
        self.calls.append((url, kw.get("json"), kw.get("headers")))
        if isinstance(self.response, Exception):
            raise self.response
        return self.response


@pytest.fixture
def http(monkeypatch):
    monkeypatch.setattr(api_client, "_last_missing_route_log", {})

    def install(response):
        fake = _Http(response)
        monkeypatch.setattr(api_client, "_http", fake)
        return fake

    return install


def test_the_client_posts_the_report_to_the_watcher_route(http):
    fake = http(Resp(200, {"ok": True}))
    assert api_client.report_capabilities({"watcherId": "w", "engine": None}) == {"ok": True}
    url, body, headers = fake.calls[0]
    assert url == "http://127.0.0.1:9/api/solver/capabilities"
    assert body == {"watcherId": "w", "engine": None}
    assert headers == {"X-Watcher-Key": "test-key"}


def test_a_404_is_logged_once_and_is_not_an_error(http, capsys):
    http(Resp(404))
    assert api_client.report_capabilities({}) is None
    assert api_client.report_capabilities({}) is None
    out = capsys.readouterr().out
    assert out.count("no capabilities route yet") == 1
    assert "Solving is unaffected" in out


@pytest.mark.parametrize("response", [Resp(401, text="nope"), Resp(500, text="boom"),
                                      ConnectionError("down")])
def test_any_other_failure_is_swallowed_too(http, response):
    http(response)
    assert api_client.report_capabilities({}) is None


def test_module_states_its_limits_in_one_table():
    # The names the API reads; renaming one is a contract change.
    assert set(PIPELINE_LIMITS) == {"schema", "cores", "games", "players", "starting_streets", "per_game",
                                    "range_presets"}
    # The top level is No-Limit Hold'em's, which is what an API from before
    # `per_game` reads for every game it lets through. Its streets are all
    # three since a heads-up tree may start on any of them; an API from
    # before that still refuses a turn and a river itself.
    assert PIPELINE_LIMITS["starting_streets"]["allowed"] == ["flop", "turn", "river"]
    # ... and stays heads-up on the exact core: hold'em's own entry is where
    # its third seat and its second core are, so that API still reads two.
    assert PIPELINE_LIMITS["players"]["allowed"] == [2] and PIPELINE_LIMITS["cores"] == ["vectorized"]
    assert set(PIPELINE_LIMITS["per_game"]["nlhe"]) == {"players", "cores"}
    assert ht_solve_watcher.PIPELINE_LIMITS["schema"] == 1
