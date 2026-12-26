"""A No-Limit Hold'em flop of THREE OR MORE seats: solved on the sampled core
and published as per-decision documents, the way a Pot-Limit Omaha flop is.

Two seats are untouched by any of it (the exact core, schema-4 bundles); the
seat count alone picks the path. What differs from the PLO flop is the
documents a decision has - `next-actions`, `players` and the whole `range`,
which is what the page draws its 13x13 grid from - and the figures the solve
is run to. The layout is plo_spots.py's and the API reads it;
tests/fixtures/mw_flop_published.json pins the two to real engine output.
Regenerate it with an engine build:

    HT_ENGINE_EXE=<engine.exe> UPDATE_FIXTURES=1 python -m pytest tests/test_multiway.py
"""

import copy
import json
import os

import pytest

import plo_spots
import published
from artifact_registry import ArtifactRegistry
from ht_fakes import (
    ENGINE_TREE, PLO_FLOP_BOARD, PLO_FLOP_LINES, PLO_FLOP_METADATA, PLO_TURN_LINES, FakeApi, FakeFs,
    FakeMessage, FakeQueue, flop_engine, plo_gametree_blob,
)
from ht_solve_watcher import (
    MAX_MULTIWAY_DECISIONS, NLHE_MULTIWAY_SAMPLED, NLHE_MULTIWAY_STREET_REASON, PIPELINE_LIMITS, EngineCli,
    Settings, Worker,
    capabilities_report, compose_solve_config, is_multiway, limits_for, parse_plo_request,
    pipeline_limits, pipeline_refusal, recorded_config, spot_seats,
)
from plo_spots import Spot
from test_plo_job import _scrub

JOB_ID = "8a1f3c5e-2b4d-4f60-9a7c-1e3d5b7f9a2c"
_HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURE = "mw_flop_published.json"
# The upload the hand recorder emits for a hold'em hand that was three-handed
# to the flop (frontend/e2e/hand-history-multiway-solve.spec.ts plays the hand
# and writes it; the backend suite posts it).
HAND_UPLOAD = os.path.join(_HERE, "..", "..", "frontend", "e2e", "fixtures", "handhistory-multiway-upload.json")
# And the upload /solver emits for its default three-way flop
# (frontend/e2e/solver-multiway.spec.ts writes it; the backend suite posts it).
SOLVER_UPLOAD = os.path.join(_HERE, "..", "..", "frontend", "e2e", "fixtures", "solver-multiway-upload.json")
DOCUMENTS = ("next-actions", "players", "range")
BLOB_PATH = ("gametrees/2026/12/10/uid1/folder=20BB_25CO_30BTN/"
             "000650_hh=0123456789abcdef_line=Root_pos=BTN_icm=0.json")

# Three seats in acting order with a stack each, on the board the fake engine
# plays. Seat 0 reads `oop` sizing and every other seat `ip`.
MW_TREE = {
    "schema": 1, "game": "nlhe", "board": PLO_FLOP_BOARD, "pot": 650, "chip_scale": 100,
    "players": [{"seat": "BB", "stack": 2000, "range": "KQs,77,A7s"},
                {"seat": "CO", "stack": 2500, "range": "AA,KK,AKs"},
                {"seat": "BTN", "stack": 3000, "range": "AKs,JJ,76s"}],
    "bet_sizing": {street: {"oop": {"bets": [66], "raises": [100]}, "ip": {"bets": [66], "raises": [100]},
                            "allin_threshold": 0.67, "max_raises": 2}
                   for street in ("flop", "turn", "river")},
    "preflop_aggressor": "none",
}
MW_METADATA = {
    **copy.deepcopy(PLO_FLOP_METADATA), "game": "nlhe", "pot": 650,
    "seats": ["BB", "CO", "BTN"], "stacks": [2000, 2500, 3000],
    "abstraction": {"preset": "monker", "method": "moments"},
}


def _settings(tmp_path, **kw):
    return Settings(engine_exe="engine.exe", artifact_dir=str(tmp_path / "artifacts"),
                    work_dir=str(tmp_path / "work"), watcher_id="m13001", claim_poll_secs=0.01, **kw)


def mw_engine(**kw):
    """A fake engine whose artifact is a three-seat hold'em flop."""
    engine = flop_engine(**kw)
    engine.plo_metadata = copy.deepcopy(MW_METADATA)
    engine.has_range = True
    return engine


def _worker(tmp_path, *, engine=None, fs=None, queue=None, **kw):
    settings = _settings(tmp_path, **kw)
    worker = Worker(fs=fs or FakeFs(), api=FakeApi(), engine=engine or mw_engine(),
                    registry=ArtifactRegistry(settings.artifact_dir, max_gb=1, ext=".hta"),
                    settings=settings, queue=queue)
    return worker, worker.fs


def _job(fs, tree=None):
    tree = tree or MW_TREE
    fs.put_json(BLOB_PATH, plo_gametree_blob(
        EngineTree=tree, AlivePositions=[p["seat"] for p in tree["players"]], ActingPos="BTN",
        Seats=[{"Pos": p["seat"], "Name": p["seat"], "StackChips": p["stack"]} for p in tree["players"]]))
    return {"id": JOB_ID, "blobPath": BLOB_PATH, "attemptCount": 1}


def _solved(tmp_path, **kw):
    worker, fs = _worker(tmp_path, **kw)
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"], worker.api.reports[-1]
    return worker, fs


def _message(kind="spots", **fields):
    return FakeMessage(json.dumps({"kind": kind, "job_id": JOB_ID, **fields}))


def _base():
    return plo_spots.solve_base(JOB_ID)


# --------------------------------------------------------------- the limits

def test_three_seats_are_carried_and_a_fourth_waits_for_its_measurement():
    assert is_multiway(MW_TREE) and not is_multiway(ENGINE_TREE)
    assert pipeline_refusal(MW_TREE) is None
    four = {**MW_TREE, "players": MW_TREE["players"] + [{"seat": "SB", "stack": 2000, "range": "QQ"}]}
    refusal = pipeline_refusal(four)
    assert refusal is not None and limits_for("nlhe")["players"]["reason"] in refusal
    # HT_NLHE_MAX_SEATS is the whole of what widens it.
    assert pipeline_refusal(four, pipeline_limits(4)) is None
    assert pipeline_limits(4)["per_game"]["nlhe"]["players"]["allowed"] == [2, 3, 4]
    assert pipeline_limits(1)["per_game"]["nlhe"]["players"]["allowed"] == [2]
    assert pipeline_limits(40)["per_game"]["nlhe"]["players"]["allowed"] == list(range(2, 10))
    # The worker's own table is never edited through a reading of it.
    assert PIPELINE_LIMITS["per_game"]["nlhe"]["players"]["allowed"] == [2, 3]


def test_a_multiway_tree_still_starts_on_the_flop():
    # A heads-up hold'em tree may start on the turn or the river; three seats
    # may not, and are told so in their own words.
    for board in (PLO_FLOP_BOARD + " 2h", PLO_FLOP_BOARD + " 2h 3d"):
        refusal = pipeline_refusal({**MW_TREE, "board": board})
        assert refusal is not None and NLHE_MULTIWAY_STREET_REASON in refusal


def test_the_report_says_what_the_worker_is_set_to(tmp_path):
    report = capabilities_report(
        _settings(tmp_path, nlhe_max_seats=4, multiway_deals=5, multiway_max_seconds=60), None)
    assert report["pipeline"]["per_game"]["nlhe"]["players"]["allowed"] == [2, 3, 4]
    assert report["pipeline"]["per_game"]["nlhe"]["cores"] == ["vectorized", "sampled"]
    # The top level is what an API from before hold'em's own entry reads.
    assert report["pipeline"]["players"]["allowed"] == [2]
    assert report["pipeline"]["solve"]["per_game"]["nlhe"]["multiway"] == {
        "min_seats": 3, "target_exploitable_pct": None, "deals": 5, "max_seconds": 60.0,
        "core": "sampled", "abstraction": "monker"}


def test_what_engine_spot_reads_comes_from_the_engines_document():
    assert spot_seats({"spot": {"seats": [2, 3, 4]}}) == [2, 3, 4]
    # A build from before the key reads two seats, and so does no document.
    assert spot_seats({"schema": 1}) == [2] and spot_seats(None) == [2]
    assert spot_seats({"spot": {"seats": "all"}}) == [2]


# --------------------------------------------------------------- the config

def test_a_multiway_flop_is_solved_on_the_sampled_core_to_a_number_of_deals(tmp_path):
    settings = _settings(tmp_path, multiway_deals=123_000_000, multiway_max_seconds=600)
    config = compose_solve_config(MW_TREE, artifact_path="C:\\a\\b.hta", settings=settings,
                                  threads=20, stop_file="C:\\w\\STOP")
    assert config["algorithm"] == {"family": "sampled", "sampled": NLHE_MULTIWAY_SAMPLED}
    assert config["algorithm"]["sampled"]["hero"] == "pinned"
    assert config["algorithm"]["sampled"]["row_ev"] is True
    assert config["budget"] == {"iterations": 123_000_000, "checkpoint_every": 25_000_000,
                                "best_response": False, "max_seconds": 600.0, "stop_file": "C:/w/STOP"}
    assert config["output"] == {"path": "C:/a/b.hta", "export": "bucketed"}
    assert config["isomorphism"] is False and "qre" not in config
    for key in ("board", "pot", "players", "bet_sizing"):
        assert config[key] == MW_TREE[key]
    kept = recorded_config(config)
    assert "threads" not in kept and "path" not in kept["output"]


def test_two_seats_are_solved_as_they_always_were(tmp_path):
    config = compose_solve_config(ENGINE_TREE, artifact_path="/a.hta", settings=_settings(tmp_path))
    assert "family" not in config["algorithm"] and config["algorithm"]["update"] == "dcfr"


def test_the_deals_follow_the_trees_cells(tmp_path):
    settings = _settings(tmp_path, multiway_deals=1_000_000_000, multiway_deals_per_cell=10.0,
                         multiway_min_deals=20_000_000)
    batch = NLHE_MULTIWAY_SAMPLED["batch"]
    assert settings.multiway_deals_for(45_000_000) == -(-450_000_000 // batch) * batch
    assert settings.multiway_deals_for(100_000) == -(-20_000_000 // batch) * batch
    assert settings.multiway_deals_for(700_000_000) == 1_000_000_000
    assert settings.multiway_deals_for(None) == 1_000_000_000


# ------------------------------------------------------------------ the job

def test_a_multiway_job_publishes_its_flop_its_artifact_and_then_solve_json(tmp_path):
    worker, fs = _solved(tmp_path)
    base = _base()
    flop_keys = [plo_spots.key_of(Spot(flop=line)) for line in PLO_FLOP_LINES]
    for key in flop_keys:
        for name in DOCUMENTS:
            assert plo_spots.spot_path(JOB_ID, key, name) in fs.files, (key, name)
    # A hold'em decision has no top-hands documents: its range is the whole of it.
    assert not [p for p in fs.files if "/solutions-" in p]
    assert not any(p.endswith("/block.json") for p in fs.files)
    assert fs.files[plo_spots.artifact_path(JOB_ID)] == b"HTA0" * 256
    published = [p for p in fs.uploads if p.startswith(base)]
    assert published[-1] == f"{base}/solve.json"
    record = fs.json(f"{base}/solve.json")
    assert record["game"] == "nlhe" and record["street"] == "flop"
    assert record["metadata"]["seats"] == ["BB", "CO", "BTN"]
    assert record["documents"] == {"hand_limits": [], "lines": [k or "_root" for k in flop_keys],
                                   "on_demand": True, "ranges": [k or "_root" for k in flop_keys]}
    assert record["config"]["algorithm"]["family"] == "sampled"
    # Kept for the streets to come, under the game's name and the job's id.
    assert worker.registry.lookup("nlhe", JOB_ID, PLO_FLOP_BOARD.replace(" ", "")) is not None
    # No street bundle, no manifest, no library index entry.
    assert not [p for p in fs.files if p.startswith("piosolutions/")]
    assert all(r.get("index_entry") is None for r in worker.api.reports)


def test_every_decision_is_asked_for_its_three_documents_and_nothing_else(tmp_path):
    worker, _ = _solved(tmp_path)
    asked = {(a["response"], a.get("flop", "")) for a in worker.engine.spots}
    assert asked == {(response, line) for response in ("next-actions", "players", "range")
                     for line in PLO_FLOP_LINES}
    assert all(a["limit"] is None and a["weight_from"] is None for a in worker.engine.spots)


def test_an_engine_that_reads_back_two_seats_only_fails_the_job_before_it_is_solved(tmp_path):
    engine = mw_engine()
    del engine.capabilities_doc["spot"]
    worker, fs = _worker(tmp_path, engine=engine)
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Failed"]
    assert "two seats only" in worker.api.reports[-1]["error"]
    assert "solve" not in engine.calls and "dry_run" not in engine.calls


def test_a_tree_with_a_street_too_long_to_publish_is_refused_before_it_is_solved(tmp_path):
    engine = mw_engine()
    engine.dry_text = ("tree: 90000 nodes (41502 decision, 48498 terminal)\n"
                       "streets: at most 63 flop, 412 turn, 63 river decisions between two deals\n")
    worker, fs = _worker(tmp_path, engine=engine)
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Failed"]
    assert "the turn has up to 412 decisions" in worker.api.reports[-1]["error"]
    assert "solve" not in engine.calls


def test_a_tree_past_the_decision_ceiling_is_refused_before_it_is_solved(tmp_path):
    engine = mw_engine()
    engine.dry_text = f"tree: 90000000 nodes ({MAX_MULTIWAY_DECISIONS + 1} decision, 48498 terminal)\n"
    worker, fs = _worker(tmp_path, engine=engine)
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Failed"]
    assert "multiway hold'em flop" in worker.api.reports[-1]["error"]
    assert "solve" not in engine.calls


def test_the_dry_runs_size_sets_the_deals_the_solve_is_asked_for(tmp_path):
    engine = mw_engine()
    engine.dry_text = ("tree: 1606441 nodes (751280 decision, 852505 terminal)\n"
                       "streets: at most 12 flop, 12 turn, 12 river decisions between two deals\n"
                       "abstraction: 44961360 storage cells in 751280 groups over 751280 decision nodes "
                       "(1226 canonical boards, 0 symmetric images)\n")
    assert plo_spots.streets_in_dry_run(engine.dry_text) == {"flop": 12, "turn": 12, "river": 12}
    assert plo_spots.streets_in_dry_run("tree: 15 nodes (6 decision, 9 terminal)\n") is None
    worker, _ = _solved(tmp_path, engine=engine, multiway_deals=1_000_000_000,
                        multiway_deals_per_cell=4.0, multiway_min_deals=1_000_000)
    assert [c["budget"]["iterations"] for c in engine.solve_configs] == [
        worker.settings.multiway_deals_for(44_961_360)]
    assert engine.solve_configs[0]["budget"]["iterations"] < 1_000_000_000


def test_a_pot_limit_omaha_flop_is_published_as_it_was(tmp_path):
    # The same code with the other game: top-hands documents, no range from
    # an engine without the response, the artifact under the game's name.
    worker, fs = _worker(tmp_path, engine=flop_engine())
    from ht_fakes import PLO_FLOP_BLOB_PATH, PLO_FLOP_TREE
    fs.put_json(PLO_FLOP_BLOB_PATH, plo_gametree_blob(EngineTree=PLO_FLOP_TREE))
    worker.process_job({"id": JOB_ID, "blobPath": PLO_FLOP_BLOB_PATH, "attemptCount": 1})
    assert worker.api.statuses()[-1] == "Done", worker.api.reports[-1]
    record = fs.json(f"{_base()}/solve.json")
    assert record["game"] == "plo"
    assert record["documents"]["hand_limits"] == [200, 1000] and record["documents"]["weight_from"] == 0.01
    assert plo_spots.spot_path(JOB_ID, "", "solutions-200") in fs.files
    assert worker.registry.lookup("plo", JOB_ID, PLO_FLOP_BOARD.replace(" ", "")) is not None


# ------------------------------------------------------- a street on demand

@pytest.mark.parametrize("kind", ["spots", "plo"])
def test_a_turn_is_published_when_its_card_is_asked_for(tmp_path, kind):
    # "spots" is what the API sends for a hold'em solve; "plo" is read alike,
    # since what the solve is comes from its own solve.json.
    queue = FakeQueue([_message(kind, flop_actions="X-X", turn_card="2h")])
    worker, fs = _solved(tmp_path, queue=queue)
    assert worker.drain_node_requests_once() is True
    assert len(queue.deleted) == 1
    start = Spot(flop="X-X", turn_card="2h")
    keys = [plo_spots.key_of(Spot(flop="X-X", turn_card="2h", turn=line)) for line in PLO_TURN_LINES]
    for key in keys:
        for name in DOCUMENTS:
            assert plo_spots.spot_path(JOB_ID, key, name) in fs.files, (key, name)
    assert not [p for p in fs.files if "/solutions-" in p]
    assert fs.json(plo_spots.block_path(JOB_ID, start))["decisions"] == keys
    assert fs.uploads[-1] == plo_spots.block_path(JOB_ID, start)


def test_a_worker_without_the_artifact_fetches_the_one_beside_the_documents(tmp_path):
    _, fs = _solved(tmp_path / "solver")
    queue = FakeQueue([_message(flop_actions="X-X", turn_card="2h")])
    other, _ = _worker(tmp_path / "reader", fs=fs, queue=queue)
    other.drain_node_requests_once()
    held = other.registry.lookup("nlhe", JOB_ID, PLO_FLOP_BOARD.replace(" ", ""))
    assert held is not None and "solve" not in other.engine.calls
    assert "decisions" in fs.json(plo_spots.block_path(JOB_ID, Spot(flop="X-X", turn_card="2h")))


def test_a_message_of_another_kind_is_not_a_street_request():
    body = {"job_id": JOB_ID, "flop_actions": "X-X", "turn_card": "2h"}
    assert parse_plo_request(json.dumps({"kind": "spots", **body})) == {
        "job_id": JOB_ID, "start": Spot(flop="X-X", turn_card="2h")}
    assert parse_plo_request(json.dumps({"kind": "bundles", **body})) is None


# ------------------------------------------------- the recorder's own upload

def _hand_tree():
    with open(HAND_UPLOAD, "r", encoding="utf-8") as f:
        return json.load(f)["engineTree"]


@pytest.mark.skipif(not os.path.exists(HAND_UPLOAD), reason="no recorder fixture yet")
def test_the_flop_a_three_handed_hand_sends_is_one_this_pipeline_carries(tmp_path):
    tree = _hand_tree()
    assert tree["game"] == "nlhe" and len(tree["players"]) == 3
    assert pipeline_refusal(tree) is None
    config = compose_solve_config(tree, artifact_path=str(tmp_path / "a.hta"), settings=_settings(tmp_path))
    assert config["algorithm"]["family"] == "sampled"
    # In big blinds at 100 chips each, every seat with its own stack.
    assert tree["chip_scale"] == 100
    # No names and no hole cards: the seats are positions.
    assert all(set(p) == {"seat", "stack", "range"} for p in tree["players"])


@pytest.mark.skipif(not (os.environ.get("HT_ENGINE_EXE") and os.path.exists(HAND_UPLOAD)),
                    reason="needs an engine build (HT_ENGINE_EXE) and the recorder's fixture")
def test_a_real_engine_accepts_the_flop_a_three_handed_hand_sends(tmp_path):
    tree = _hand_tree()
    config = compose_solve_config(tree, artifact_path=str(tmp_path / "a.hta"), settings=_settings(tmp_path),
                                  threads=2)
    path = tmp_path / "config.json"
    path.write_text(json.dumps(config), encoding="utf-8")
    ok, message, printed = EngineCli(os.environ["HT_ENGINE_EXE"]).dry_run_report(str(path))
    assert ok, message
    decisions = plo_spots.decisions_in_dry_run(printed)
    assert decisions is not None and decisions <= MAX_MULTIWAY_DECISIONS, printed
    streets = plo_spots.streets_in_dry_run(printed)
    assert streets is not None and max(streets.values()) <= plo_spots.MAX_STREET_DECISIONS, printed
    cells = plo_spots.cells_in_dry_run(printed)
    assert cells is not None and cells > 0, printed


# ------------------------------------------------- /solver's own upload

def _solver_tree():
    with open(SOLVER_UPLOAD, "r", encoding="utf-8") as f:
        return json.load(f)["engineTree"]


@pytest.mark.skipif(not os.path.exists(SOLVER_UPLOAD), reason="no /solver fixture yet")
def test_the_three_way_flop_the_solver_page_sends_is_one_this_pipeline_carries(tmp_path):
    # Nothing here knows where a tree was built: the page's tree is carried
    # exactly as a recorded hand's is.
    tree = _solver_tree()
    assert tree["game"] == "nlhe" and len(tree["players"]) == 3
    assert pipeline_refusal(tree) is None
    config = compose_solve_config(tree, artifact_path=str(tmp_path / "a.hta"), settings=_settings(tmp_path))
    assert config["algorithm"]["family"] == "sampled"
    assert tree["chip_scale"] == 100
    assert all(set(p) == {"seat", "stack", "range"} for p in tree["players"])


@pytest.mark.skipif(not (os.environ.get("HT_ENGINE_EXE") and os.path.exists(SOLVER_UPLOAD)),
                    reason="needs an engine build (HT_ENGINE_EXE) and the /solver fixture")
def test_a_real_engine_accepts_the_three_way_flop_the_solver_page_sends(tmp_path):
    tree = _solver_tree()
    config = compose_solve_config(tree, artifact_path=str(tmp_path / "a.hta"), settings=_settings(tmp_path),
                                  threads=2)
    path = tmp_path / "config.json"
    path.write_text(json.dumps(config), encoding="utf-8")
    ok, message, printed = EngineCli(os.environ["HT_ENGINE_EXE"]).dry_run_report(str(path))
    assert ok, message
    # The page's default tree has to be one the worker will take: under its
    # ceiling of decisions, with no street too long to read at once.
    decisions = plo_spots.decisions_in_dry_run(printed)
    assert decisions is not None and decisions <= MAX_MULTIWAY_DECISIONS, printed
    streets = plo_spots.streets_in_dry_run(printed)
    assert streets is not None and max(streets.values()) <= plo_spots.MAX_STREET_DECISIONS, printed
    cells = plo_spots.cells_in_dry_run(printed)
    assert cells is not None and cells > 0, printed


# ------------------------------------------------- four players

# The upload /solver emits for its default FOUR-way flop: the tree the
# four-way solve was measured on (2026-12-25; root CLAUDE.md, "Four players").
# A flop and a turn are bet, nobody raises and the river is checked down.
SOLVER_UPLOAD_4 = os.path.join(_HERE, "..", "..", "frontend", "e2e", "fixtures", "solver-multiway4-upload.json")


def _solver_tree_4():
    with open(SOLVER_UPLOAD_4, "r", encoding="utf-8") as f:
        return json.load(f)["engineTree"]


@pytest.mark.skipif(not os.path.exists(SOLVER_UPLOAD_4), reason="no four-way /solver fixture yet")
def test_the_four_way_flop_the_solver_page_sends_waits_on_the_seat_ceiling_alone(tmp_path):
    tree = _solver_tree_4()
    assert tree["game"] == "nlhe" and [p["seat"] for p in tree["players"]] == ["SB", "BB", "CO", "BTN"]
    # The ceiling is still three seats by default, so today the tree is refused...
    assert Settings.nlhe_max_seats == 3
    assert pipeline_refusal(tree) is not None
    # ... and a worker told it carries four takes it as it takes three.
    settings = _settings(tmp_path, nlhe_max_seats=4)
    assert pipeline_refusal(tree, settings.limits()) is None
    config = compose_solve_config(tree, artifact_path=str(tmp_path / "a.hta"), settings=settings)
    assert config["algorithm"]["family"] == "sampled"
    assert config["algorithm"]["sampled"]["abstraction"] == NLHE_MULTIWAY_SAMPLED["abstraction"]
    # The shape that was measured: nobody bets the river, and nobody raises.
    sizing = tree["bet_sizing"]
    assert sizing["river"]["oop"]["bets"] == [] and sizing["river"]["ip"]["bets"] == []
    assert sizing["flop"]["ip"]["bets"] and sizing["turn"]["ip"]["bets"]
    assert all(sizing[street]["max_raises"] == 1 for street in ("flop", "turn", "river"))


@pytest.mark.skipif(not (os.environ.get("HT_ENGINE_EXE") and os.path.exists(SOLVER_UPLOAD_4)),
                    reason="needs an engine build (HT_ENGINE_EXE) and the four-way /solver fixture")
def test_a_real_engine_sizes_the_four_way_flop_the_solver_page_sends_under_every_ceiling(tmp_path):
    tree = _solver_tree_4()
    settings = _settings(tmp_path, nlhe_max_seats=4)
    config = compose_solve_config(tree, artifact_path=str(tmp_path / "a.hta"), settings=settings, threads=2)
    path = tmp_path / "config.json"
    path.write_text(json.dumps(config), encoding="utf-8")
    ok, message, printed = EngineCli(os.environ["HT_ENGINE_EXE"]).dry_run_report(str(path))
    assert ok, message
    decisions = plo_spots.decisions_in_dry_run(printed)
    assert decisions is not None and decisions <= MAX_MULTIWAY_DECISIONS, printed
    streets = plo_spots.streets_in_dry_run(printed)
    assert streets is not None and max(streets.values()) <= plo_spots.MAX_STREET_DECISIONS, printed
    # Its deals follow its size rather than stopping at the cap: ten a cell is
    # what the time budget was measured to run on this tree, and a default
    # that asked for the cap would be one the budget cuts short.
    cells = plo_spots.cells_in_dry_run(printed)
    assert cells is not None and cells > 0, printed
    assert settings.multiway_deals_for(cells) < settings.multiway_deals, printed
    assert settings.multiway_deals_for(cells) >= cells * settings.multiway_deals_per_cell, printed


# ------------------------------------------------- the published contract

def _fixture(layout):
    return published.load(FIXTURE, layout)


@pytest.mark.parametrize("layout", published.LAYOUTS)
def test_the_fixture_is_laid_out_as_this_module_lays_a_multiway_flop_out(layout):
    fixture = _fixture(layout)
    job_id, files = fixture["job_id"], fixture["files"]
    base = plo_spots.solve_base(job_id)
    record = files[f"{base}/solve.json"]
    assert record["layout"] == layout
    assert record["game"] == "nlhe" and record["street"] == "flop"
    assert len(record["metadata"]["seats"]) == 3
    for line in record["documents"]["lines"]:
        for name in DOCUMENTS:
            assert published.has_document(files, job_id, "" if line == "_root" else line, name,
                                          layout=layout, game="nlhe"), (line, name)
    blocks = [p for p in files if p.endswith("/block.json")]
    if layout == plo_spots.LAYOUT:
        assert len(blocks) == 2
        for block in blocks:
            for key in files[block]["decisions"]:
                for name in DOCUMENTS:
                    assert plo_spots.spot_path(job_id, key, name) in files, key
    else:
        # The flop, a turn and a river, a file each. A hold'em range is the
        # strategy document, so it is in the file with the other two: nothing
        # of this solve is a blob of its own but solve.json.
        assert blocks == []
        streets = ("_root", plo_spots.street_key(REAL_TURN), plo_spots.street_key(REAL_RIVER))
        assert streets[1:] == ("_flop/X-X-X/5h", "_flop/X-X-X/5h/_turn/X-X-X/9d")
        assert set(files) == {f"{base}/solve.json"} | {f"{base}/streets/{s}.zip" for s in streets}
        for street in streets:
            members = files[f"{base}/streets/{street}.zip"]
            lines = {member.split("/")[0] for member in members}
            assert "_root" in lines
            assert set(members) == {f"{line}/{name}.json.gz" for line in lines for name in DOCUMENTS}
    # Every decision's tree document names three players, in acting order.
    root = published.document(files, job_id, "", "next-actions", layout=layout, game="nlhe")
    players = root["next_actions"]["game"]["players"]
    assert [p["relative_postflop_position"] for p in players] == ["OOP", "MP", "IP"]
    assert [p["position"] for p in players] == record["metadata"]["seats"]


# A small real flop: three narrow ranges, a stack each, one size and no raise
# keep the tree, the solve and the documents small enough for a test.
REAL_TREE = {
    "schema": 1, "game": "nlhe", "board": "Ks 7d 2c", "pot": 650, "chip_scale": 100,
    "players": [{"seat": "BB", "stack": 2000, "range": "KQs,KJs,77,22,A7s,98s,QJs"},
                {"seat": "CO", "stack": 2500, "range": "AA,KK,QQ,AKs,AKo,JTs"},
                {"seat": "BTN", "stack": 3000, "range": "AKs,KQs,JJ,TT,76s,A2s"}],
    "bet_sizing": {street: {"oop": {"bets": [66], "raises": []}, "ip": {"bets": [66], "raises": []},
                            "allin_threshold": 0.67, "max_raises": 1}
                   for street in ("flop", "turn", "river")},
    "preflop_aggressor": "none",
}
REAL_TURN = Spot(flop="X-X-X", turn_card="5h")
REAL_RIVER = Spot(flop="X-X-X", turn_card="5h", turn="X-X-X", card="9d")


@pytest.mark.skipif(not os.environ.get("HT_ENGINE_EXE"), reason="needs an engine build (HT_ENGINE_EXE)")
@pytest.mark.parametrize("layout", published.LAYOUTS)
def test_a_real_engine_publishes_a_three_way_flop_and_its_streets_as_the_fixture_holds_them(tmp_path, layout):
    """The multiway path with engine.exe behind it: a sampled three-seat
    solve, its flop published, then a turn and a river below it, in each
    layout. Writes the fixtures under UPDATE_FIXTURES=1. In the street-file
    layout the turn is put up by the worker itself, as a flop's turns are
    once it is solved (published.publish_ahead), and only the river is asked
    for off the queue; in the older layout both are asked for."""
    exe = os.environ["HT_ENGINE_EXE"]
    ahead = layout == plo_spots.LAYOUT_STREETS
    queue = FakeQueue(([] if ahead else [_message(flop_actions=REAL_TURN.flop, turn_card=REAL_TURN.turn_card)]) + [
        _message(flop_actions=REAL_RIVER.flop, turn_card=REAL_RIVER.turn_card,
                 turn_actions=REAL_RIVER.turn, river_card=REAL_RIVER.card),
    ])
    worker, fs = _worker(tmp_path, engine=EngineCli(exe), queue=queue, threads=4,
                         multiway_deals=3_000_000, multiway_min_deals=3_000_000, multiway_max_seconds=600,
                         turn_prepublish_streets=0)
    published.api_reads(worker, layout)
    worker.process_job(_job(fs, tree=REAL_TREE))
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"], worker.api.reports[-1]
    if ahead:
        published.publish_ahead(worker, JOB_ID, REAL_TREE, REAL_TURN)
    while worker.drain_node_requests_once():
        pass
    assert len(queue.deleted) == (1 if ahead else 2)
    for start in (REAL_TURN, REAL_RIVER):
        if layout == plo_spots.LAYOUT:
            assert "decisions" in fs.json(plo_spots.block_path(JOB_ID, start)), fs.json(plo_spots.block_path(JOB_ID, start))
        else:
            assert plo_spots.is_street_file(fs.files[plo_spots.street_path(JOB_ID, start)]), start
            assert plo_spots.block_path(JOB_ID, start) not in fs.files, start

    files = published.snapshot(fs)
    record = files[f"{_base()}/solve.json"]
    _scrub(record)
    for key in ("solved_utc", "watcher_id", "engine_build"):
        record[key] = "fixture"
    record["metadata"]["engine_build"] = "fixture"
    blocks = [p for p in files if p.endswith("/block.json")]
    for block in blocks:
        files[block]["published_utc"] = "fixture"
        files[block]["engine_build"] = "fixture"
    if os.environ.get("UPDATE_FIXTURES"):
        published.write(FIXTURE, layout, JOB_ID, files)
    fixture = _fixture(layout)
    assert set(files) == set(fixture["files"])
    assert published.trees(files) == published.trees(fixture["files"])
    for block in blocks:
        assert files[block] == fixture["files"][block], block
    # Three seats all the way down: the river's first decision is OOP's, and
    # every range is the acting seat's own hold'em hands.
    river_root = published.document(files, JOB_ID, plo_spots.key_of(REAL_RIVER), "next-actions",
                                    layout=layout, game="nlhe")
    game = river_root["next_actions"]["game"]
    assert game["current_street"]["type"] == "RIVER" and len(game["players"]) == 3
    whole = published.document(files, JOB_ID, "", "range", layout=layout, game="nlhe")
    assert whole["range"]["hand_chars"] == 4
