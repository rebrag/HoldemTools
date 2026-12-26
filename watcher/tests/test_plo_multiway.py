"""A Pot-Limit Omaha flop of THREE OR MORE seats.

Every PLO solve is per-decision documents already, and a PLO flop is already
solved on the sampled core and published a street at a time
(test_plo_flop.py). What a third seat changes is small and is what this file
holds: the worker's own seat ceiling (HT_PLO_MAX_SEATS), that such a tree
starts on the flop and nowhere else, that `engine spot` has to read the seat
count, and that the solve runs to the multiway figures hold'em's does (deals a
cell, the cap, the time budget) on Pot-Limit Omaha's own buckets.

tests/fixtures/plo_mw_flop_published.json pins the published layout to real
engine output. Regenerate it with an engine build:

    HT_ENGINE_EXE=<engine.exe> UPDATE_FIXTURES=1 python -m pytest tests/test_plo_multiway.py
"""

import copy
import json
import os

import pytest

import plo_spots
import published
from artifact_registry import ArtifactRegistry
from ht_fakes import (
    PLO_FLOP_BOARD, PLO_FLOP_LINES, PLO_FLOP_METADATA, PLO_FLOP_TREE, PLO_TURN_LINES, FakeApi, FakeFs,
    FakeMessage, FakeQueue, flop_engine, plo_gametree_blob,
)
from ht_solve_watcher import (
    MAX_MULTIWAY_DECISIONS, MAX_PLO_FLOP_DECISIONS, PIPELINE_LIMITS, PLO_FLOP_SAMPLED,
    PLO_MULTIWAY_STREET_REASON, EngineCli, Settings, Worker, capabilities_report, compose_solve_config,
    is_multiway, is_multiway_plo, limits_for, pipeline_limits, pipeline_refusal, recorded_config,
)
from plo_spots import Spot
from test_plo_job import _scrub

JOB_ID = "c4d2a6f0-9b1e-4c37-8d5a-2e6f0a1b3c4d"
_HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURE = "plo_mw_flop_published.json"
# The upload the hand recorder emits for a Pot-Limit Omaha hand that was
# three-handed to the flop (frontend/e2e/hand-history-plo-multiway-solve.spec.ts
# plays the hand and writes it; the backend suite posts it).
HAND_UPLOAD = os.path.join(_HERE, "..", "..", "frontend", "e2e", "fixtures",
                           "handhistory-plo-multiway-upload.json")
DOCUMENTS = ("next-actions", "solutions-200", "solutions-1000", "players")
BLOB_PATH = ("gametrees/2026/12/10/uid1/folder=20BB_25CO_30BTN/"
             "001200_hh=fedcba9876543210_line=Root_pos=BTN_icm=0.json")

# Three seats in acting order with a stack each (past two seats the engine
# pays side pots, so the stacks need not be equal), on the fake engine's flop.
MW_TREE = {
    **copy.deepcopy(PLO_FLOP_TREE),
    "pot": 650,
    "players": [{"seat": "BB", "stack": 2000, "range": "AA:xx,KQJT"},
                {"seat": "CO", "stack": 2500, "range": "KK:xx,JT98"},
                {"seat": "BTN", "stack": 3000, "range": "AKQJ,9988"}],
}
MW_METADATA = {
    **copy.deepcopy(PLO_FLOP_METADATA), "pot": 650,
    "seats": ["BB", "CO", "BTN"], "stacks": [2000, 2500, 3000],
}


def _settings(tmp_path, **kw):
    return Settings(engine_exe="engine.exe", artifact_dir=str(tmp_path / "artifacts"),
                    work_dir=str(tmp_path / "work"), watcher_id="m13001", claim_poll_secs=0.01, **kw)


def mw_engine(**kw):
    """A fake engine whose artifact is a three-seat Pot-Limit Omaha flop."""
    engine = flop_engine(**kw)
    engine.plo_metadata = copy.deepcopy(MW_METADATA)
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


def _message(**fields):
    return FakeMessage(json.dumps({"kind": "plo", "job_id": JOB_ID, **fields}))


def _base():
    return plo_spots.solve_base(JOB_ID)


# --------------------------------------------------------------- the limits

def test_three_seats_are_carried_and_a_fourth_waits_for_its_measurement():
    assert is_multiway_plo(MW_TREE) and not is_multiway_plo(PLO_FLOP_TREE)
    # `is_multiway` stays hold'em's own question: it picks the documents a
    # decision has, and a Pot-Limit Omaha tree keeps Pot-Limit Omaha's.
    assert not is_multiway(MW_TREE)
    assert pipeline_refusal(MW_TREE) is None
    four = {**MW_TREE, "players": MW_TREE["players"][:1] + [{"seat": "UTG", "stack": 2000, "range": "QQ:xx"}]
            + MW_TREE["players"][1:]}
    refusal = pipeline_refusal(four)
    assert refusal is not None and limits_for("plo")["players"]["reason"] in refusal
    # HT_PLO_MAX_SEATS is the whole of what widens it, up to what the engine deals.
    assert pipeline_refusal(four, pipeline_limits(3, 4)) is None
    assert pipeline_limits(3, 4)["per_game"]["plo"]["players"]["allowed"] == [2, 3, 4]
    assert pipeline_limits(3, 1)["per_game"]["plo"]["players"]["allowed"] == [2]
    assert pipeline_limits(3, 40)["per_game"]["plo"]["players"]["allowed"] == [2, 3, 4, 5, 6]
    # Each game's ceiling is its own.
    assert pipeline_limits(5, 2)["per_game"]["nlhe"]["players"]["allowed"] == [2, 3, 4, 5]
    assert pipeline_limits(5, 2)["per_game"]["plo"]["players"]["allowed"] == [2]
    assert PIPELINE_LIMITS["per_game"]["plo"]["players"]["allowed"] == [2, 3]


@pytest.mark.parametrize("board, street", [(PLO_FLOP_BOARD + " 2h", "turn"), (PLO_FLOP_BOARD + " 2h 3d", "river")])
def test_three_seats_start_on_the_flop_and_nowhere_else(board, street):
    sizing = {s: MW_TREE["bet_sizing"]["river"] for s in ("turn", "river")}
    refusal = pipeline_refusal({**MW_TREE, "board": board, "bet_sizing": sizing})
    assert refusal == f"3 players on the {street}: {PLO_MULTIWAY_STREET_REASON}"
    # Two seats start there as they always did.
    assert pipeline_refusal({**PLO_FLOP_TREE, "board": board, "bet_sizing": sizing}) is None


def test_the_report_says_what_the_worker_is_set_to(tmp_path):
    report = capabilities_report(
        _settings(tmp_path, plo_max_seats=4, multiway_deals=5, multiway_max_seconds=60), None)
    assert report["pipeline"]["per_game"]["plo"]["players"]["allowed"] == [2, 3, 4]
    assert report["pipeline"]["per_game"]["nlhe"]["players"]["allowed"] == [2, 3]
    # The top level is what an API from before the per-game entries reads.
    assert report["pipeline"]["players"]["allowed"] == [2]
    assert report["pipeline"]["solve"]["per_game"]["plo"]["multiway"] == {
        "min_seats": 3, "target_exploitable_pct": None, "deals": 5, "max_seconds": 60.0,
        "core": "sampled", "abstraction": "monker_plo"}
    # A heads-up flop's own figures are beside it, unchanged.
    flop = report["pipeline"]["solve"]["per_game"]["plo"]["per_street"]["flop"]
    assert flop["deals"] == Settings.plo_flop_deals and flop["core"] == "sampled"


# --------------------------------------------------------------- the config

def test_three_seats_are_solved_to_the_multiway_figures_on_omahas_buckets(tmp_path):
    settings = _settings(tmp_path, multiway_deals=123_000_000, multiway_max_seconds=600,
                         plo_flop_deals=7, plo_flop_max_seconds=9)
    config = compose_solve_config(MW_TREE, artifact_path="C:\\a\\b.hta", settings=settings,
                                  threads=20, stop_file="C:\\w\\STOP")
    assert config["algorithm"] == {"family": "sampled", "sampled": PLO_FLOP_SAMPLED}
    assert config["algorithm"]["sampled"]["hero"] == "pinned"
    assert config["algorithm"]["sampled"]["abstraction"]["preset"] == "monker_plo"
    assert config["budget"]["iterations"] == 123_000_000 and config["budget"]["max_seconds"] == 600.0
    assert config["budget"]["best_response"] is False
    assert config["output"] == {"path": "C:/a/b.hta", "export": "bucketed"}
    assert "isomorphism" not in config and "qre" not in config
    # Every seat keeps its own stack: past two seats the engine pays side pots.
    assert [p["stack"] for p in config["players"]] == [2000, 2500, 3000]
    kept = recorded_config(config)
    assert "threads" not in kept and "path" not in kept["output"]


def test_two_seats_keep_the_flops_own_figures(tmp_path):
    settings = _settings(tmp_path, multiway_deals=123_000_000, multiway_max_seconds=600,
                         plo_flop_deals=7_000_000, plo_flop_max_seconds=90)
    config = compose_solve_config(PLO_FLOP_TREE, artifact_path="/a.hta", settings=settings)
    assert config["budget"]["iterations"] == 7_000_000 and config["budget"]["max_seconds"] == 90.0


# ------------------------------------------------------------------ the job

def test_a_three_seat_job_publishes_its_flop_its_artifact_and_then_solve_json(tmp_path):
    worker, fs = _solved(tmp_path)
    base = _base()
    flop_keys = [plo_spots.key_of(Spot(flop=line)) for line in PLO_FLOP_LINES]
    for key in flop_keys:
        for name in DOCUMENTS:
            assert plo_spots.spot_path(JOB_ID, key, name) in fs.files, (key, name)
    assert fs.files[plo_spots.artifact_path(JOB_ID)] == b"HTA0" * 256
    published = [p for p in fs.uploads if p.startswith(base)]
    assert published[-1] == f"{base}/solve.json"
    record = fs.json(f"{base}/solve.json")
    assert record["game"] == "plo" and record["street"] == "flop"
    assert record["metadata"]["seats"] == ["BB", "CO", "BTN"]
    # Pot-Limit Omaha's documents, whatever the seat count: the top hands of each action.
    assert record["documents"]["hand_limits"] == [200, 1000] and record["documents"]["on_demand"] is True
    assert record["config"]["algorithm"]["sampled"]["abstraction"]["preset"] == "monker_plo"
    assert worker.registry.lookup("plo", JOB_ID, PLO_FLOP_BOARD.replace(" ", "")) is not None
    assert not [p for p in fs.files if p.startswith("piosolutions/")]


def test_the_dry_runs_size_sets_the_deals_by_the_multiway_rule(tmp_path):
    engine = mw_engine()
    engine.dry_text = ("tree: 1606441 nodes (751280 decision, 852505 terminal)\n"
                       "streets: at most 12 flop, 12 turn, 12 river decisions between two deals\n"
                       "abstraction: 44961360 storage cells in 751280 groups over 751280 decision nodes "
                       "(1176 canonical boards, 0 symmetric images)\n")
    worker, _ = _solved(tmp_path, engine=engine, multiway_deals=1_000_000_000,
                        multiway_deals_per_cell=4.0, multiway_min_deals=1_000_000,
                        plo_flop_deals=5, plo_flop_min_deals=5)
    asked = [c["budget"]["iterations"] for c in engine.solve_configs]
    assert asked == [worker.settings.multiway_deals_for(44_961_360)]
    assert 4 * 44_961_360 <= asked[0] < 1_000_000_000


def test_an_engine_that_reads_back_two_seats_only_fails_the_job_before_it_is_solved(tmp_path):
    engine = mw_engine()
    del engine.capabilities_doc["spot"]
    worker, fs = _worker(tmp_path, engine=engine)
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Failed"]
    assert "two seats only" in worker.api.reports[-1]["error"]
    assert "solve" not in engine.calls and "dry_run" not in engine.calls


def test_the_ceiling_on_decisions_is_the_multiway_one(tmp_path):
    engine = mw_engine()
    assert MAX_MULTIWAY_DECISIONS < MAX_PLO_FLOP_DECISIONS
    engine.dry_text = f"tree: 90000000 nodes ({MAX_MULTIWAY_DECISIONS + 1} decision, 48498 terminal)\n"
    worker, fs = _worker(tmp_path, engine=engine)
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Failed"]
    assert "multiway Pot-Limit Omaha flop" in worker.api.reports[-1]["error"]
    assert "solve" not in engine.calls


def test_a_tree_past_the_workers_seat_ceiling_fails_before_anything_runs(tmp_path):
    worker, fs = _worker(tmp_path, plo_max_seats=2)
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Failed"]
    assert limits_for("plo")["players"]["reason"] in worker.api.reports[-1]["error"]
    assert "dry_run" not in worker.engine.calls


def test_a_turn_is_published_when_its_card_is_asked_for(tmp_path):
    queue = FakeQueue([_message(flop_actions="X-X", turn_card="2h")])
    worker, fs = _solved(tmp_path, queue=queue)
    assert worker.drain_node_requests_once() is True
    start = Spot(flop="X-X", turn_card="2h")
    keys = [plo_spots.key_of(Spot(flop="X-X", turn_card="2h", turn=line)) for line in PLO_TURN_LINES]
    for key in keys:
        for name in DOCUMENTS:
            assert plo_spots.spot_path(JOB_ID, key, name) in fs.files, (key, name)
    assert fs.json(plo_spots.block_path(JOB_ID, start))["decisions"] == keys


# ------------------------------------------------- the recorder's own upload

def _hand_tree():
    with open(HAND_UPLOAD, "r", encoding="utf-8") as f:
        return json.load(f)["engineTree"]


@pytest.mark.skipif(not os.path.exists(HAND_UPLOAD), reason="no recorder fixture yet")
def test_the_flop_a_three_handed_omaha_hand_sends_is_one_this_pipeline_carries(tmp_path):
    tree = _hand_tree()
    assert tree["game"] == "plo" and len(tree["players"]) == 3 and len(tree["board"].split()) == 3
    assert pipeline_refusal(tree) is None
    config = compose_solve_config(tree, artifact_path=str(tmp_path / "a.hta"), settings=_settings(tmp_path))
    assert config["algorithm"]["family"] == "sampled"
    assert config["budget"]["iterations"] == Settings.multiway_deals
    # In big blinds at 100 chips each, every seat with its own stack.
    assert tree["chip_scale"] == 100
    # No names and no hole cards: the seats are positions.
    assert all(set(p) <= {"seat", "stack", "range", "preset"} for p in tree["players"])


@pytest.mark.skipif(not (os.environ.get("HT_ENGINE_EXE") and os.path.exists(HAND_UPLOAD)),
                    reason="needs an engine build (HT_ENGINE_EXE) and the recorder's fixture")
def test_a_real_engine_accepts_the_flop_a_three_handed_omaha_hand_sends(tmp_path):
    tree = _hand_tree()
    if any("preset" in p for p in tree["players"]):
        pytest.skip("the recorder's fixture names range presets, which need storage to resolve")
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

# The upload /solver emits for its default three-way Omaha flop
# (frontend/e2e/solver-multiway.spec.ts writes it; the backend suite posts it).
SOLVER_UPLOAD = os.path.join(_HERE, "..", "..", "frontend", "e2e", "fixtures", "solver-plo-multiway-upload.json")


def _solver_tree():
    with open(SOLVER_UPLOAD, "r", encoding="utf-8") as f:
        return json.load(f)["engineTree"]


@pytest.mark.skipif(not os.path.exists(SOLVER_UPLOAD), reason="no /solver fixture yet")
def test_the_three_way_omaha_flop_the_solver_page_sends_is_one_this_pipeline_carries(tmp_path):
    tree = _solver_tree()
    assert tree["game"] == "plo" and len(tree["players"]) == 3 and len(tree["board"].split()) == 3
    assert pipeline_refusal(tree) is None
    config = compose_solve_config(tree, artifact_path=str(tmp_path / "a.hta"), settings=_settings(tmp_path))
    assert config["algorithm"]["family"] == "sampled"
    assert config["budget"]["iterations"] == Settings.multiway_deals
    assert tree["chip_scale"] == 100
    # The page's default ranges are typed stand-ins, so nothing needs storage.
    assert all(set(p) == {"seat", "stack", "range"} for p in tree["players"])


@pytest.mark.skipif(not (os.environ.get("HT_ENGINE_EXE") and os.path.exists(SOLVER_UPLOAD)),
                    reason="needs an engine build (HT_ENGINE_EXE) and the /solver fixture")
def test_a_real_engine_accepts_the_three_way_omaha_flop_the_solver_page_sends(tmp_path):
    tree = _solver_tree()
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


# ------------------------------------------------- four players

# The upload /solver emits for its default FOUR-way Omaha flop: the tree the
# four-way solve was measured on (2026-12-25; root CLAUDE.md, "Four players").
# The flop and the turn are bet, nobody raises and the river is checked down.
SOLVER_UPLOAD_4 = os.path.join(_HERE, "..", "..", "frontend", "e2e", "fixtures",
                               "solver-plo-multiway4-upload.json")


def _solver_tree_4():
    with open(SOLVER_UPLOAD_4, "r", encoding="utf-8") as f:
        return json.load(f)["engineTree"]


@pytest.mark.skipif(not os.path.exists(SOLVER_UPLOAD_4), reason="no four-way /solver fixture yet")
def test_the_four_way_omaha_flop_the_solver_page_sends_waits_on_the_seat_ceiling_alone(tmp_path):
    tree = _solver_tree_4()
    assert tree["game"] == "plo" and [p["seat"] for p in tree["players"]] == ["SB", "BB", "CO", "BTN"]
    assert len(tree["board"].split()) == 3
    # The ceiling is still three seats by default, so today the tree is refused...
    assert Settings.plo_max_seats == 3
    assert pipeline_refusal(tree) is not None
    # ... and a worker told it carries four takes it as it takes three.
    settings = _settings(tmp_path, plo_max_seats=4)
    assert pipeline_refusal(tree, settings.limits()) is None
    config = compose_solve_config(tree, artifact_path=str(tmp_path / "a.hta"), settings=settings)
    assert config["algorithm"]["family"] == "sampled"
    assert config["budget"]["iterations"] == Settings.multiway_deals
    # The shape that was measured: nobody bets the river, and nobody raises.
    sizing = tree["bet_sizing"]
    assert sizing["river"]["oop"]["bets"] == [] and sizing["river"]["ip"]["bets"] == []
    assert sizing["flop"]["ip"]["bets"] and sizing["turn"]["ip"]["bets"]
    assert [sizing[street]["max_raises"] for street in ("flop", "turn", "river")] == [1, 1, 1]


@pytest.mark.skipif(not (os.environ.get("HT_ENGINE_EXE") and os.path.exists(SOLVER_UPLOAD_4)),
                    reason="needs an engine build (HT_ENGINE_EXE) and the four-way /solver fixture")
def test_a_real_engine_sizes_the_four_way_omaha_flop_the_solver_page_sends_under_every_ceiling(tmp_path):
    tree = _solver_tree_4()
    settings = _settings(tmp_path, plo_max_seats=4)
    config = compose_solve_config(tree, artifact_path=str(tmp_path / "a.hta"), settings=settings, threads=2)
    path = tmp_path / "config.json"
    path.write_text(json.dumps(config), encoding="utf-8")
    ok, message, printed = EngineCli(os.environ["HT_ENGINE_EXE"]).dry_run_report(str(path))
    assert ok, message
    decisions = plo_spots.decisions_in_dry_run(printed)
    assert decisions is not None and decisions <= MAX_MULTIWAY_DECISIONS, printed
    streets = plo_spots.streets_in_dry_run(printed)
    assert streets is not None and max(streets.values()) <= plo_spots.MAX_STREET_DECISIONS, printed
    # Its deals follow its size rather than stopping at the cap (ten a cell).
    cells = plo_spots.cells_in_dry_run(printed)
    assert cells is not None and cells > 0, printed
    assert settings.multiway_deals_for(cells) < settings.multiway_deals, printed
    assert settings.multiway_deals_for(cells) >= cells * settings.multiway_deals_per_cell, printed


# ------------------------------------------------- the published contract

def _fixture(layout):
    return published.load(FIXTURE, layout)


@pytest.mark.parametrize("layout", published.LAYOUTS)
def test_the_fixture_is_laid_out_as_this_module_lays_a_three_seat_flop_out(layout):
    fixture = _fixture(layout)
    job_id, files = fixture["job_id"], fixture["files"]
    base = plo_spots.solve_base(job_id)
    record = files[f"{base}/solve.json"]
    assert record["layout"] == layout
    assert record["game"] == "plo" and record["street"] == "flop"
    assert len(record["metadata"]["seats"]) == 3
    for line in record["documents"]["lines"]:
        for name in DOCUMENTS:
            assert published.has_document(files, job_id, "" if line == "_root" else line, name,
                                          layout=layout, game="plo"), (line, name)
    blocks = [p for p in files if p.endswith("/block.json")]
    if layout == plo_spots.LAYOUT:
        assert len(blocks) == 2
        for block in blocks:
            for key in files[block]["decisions"]:
                for name in DOCUMENTS:
                    assert plo_spots.spot_path(job_id, key, name) in files, key
    else:
        # The flop, a turn and a river, a file each, and no marker.
        assert blocks == []
        streets = ("_root", plo_spots.street_key(REAL_TURN), plo_spots.street_key(REAL_RIVER))
        assert set(files) == {f"{base}/solve.json"} | {f"{base}/streets/{s}.zip" for s in streets}
        for street in streets:
            members = files[f"{base}/streets/{street}.zip"]
            lines = {member.split("/")[0] for member in members}
            assert "_root" in lines
            assert set(members) == {f"{line}/{name}.json.gz" for line in lines for name in DOCUMENTS}
    # Every decision's tree document names three players, in acting order.
    root = published.document(files, job_id, "", "next-actions", layout=layout, game="plo")
    players = root["next_actions"]["game"]["players"]
    assert [p["relative_postflop_position"] for p in players] == ["OOP", "MP", "IP"]
    assert [p["position"] for p in players] == record["metadata"]["seats"]
    # The seat to act has an EV and the others none: a row EV exists where the
    # row's own seat decides, so nothing here sums to the pot.
    report = published.document(files, job_id, "", "players", layout=layout, game="plo")["players_report"]
    assert len(report) == 3


def _hands(ranks, suits):
    """A range of explicit hands: each four ranks in each suit pattern,
    less the hands the flop takes a card of. A few dozen hands a seat keep
    the fixture's hand lists short; a pattern like `AA:xx` is thousands."""
    flop = {"Kh", "9h", "4c"}
    hands = []
    for four in ranks:
        for pattern in suits:
            cards = [r + s for r, s in zip(four, pattern)]
            if len(set(cards)) == 4 and not flop & set(cards):
                hands.append("".join(cards))
    return ",".join(hands)


_SUITS = ("shsh", "dcdc", "sdsd", "hchc", "sshh", "ddcc")
# A small real flop: three narrow ranges with a stack each, one size and no
# raise keep the tree, the solve and the documents small enough for a test.
REAL_TREE = {
    "schema": 1, "game": "plo", "board": "Kh 9h 4c", "pot": 650, "chip_scale": 100,
    "players": [{"seat": "BB", "stack": 2000,
                 "range": _hands(("AAQQ", "AAJT", "QQJJ", "JT98", "8765", "9966", "AQ44"), _SUITS)},
                {"seat": "CO", "stack": 2500,
                 "range": _hands(("KKQQ", "AKQJ", "T987", "7766", "KKT9", "AAT9", "QJT8"), _SUITS)},
                {"seat": "BTN", "stack": 3000,
                 "range": _hands(("AKQT", "JJTT", "9988", "6543", "AK99", "QJ98", "AA76"), _SUITS)}],
    "bet_sizing": {street: {"oop": {"bets": [75], "raises": []}, "ip": {"bets": [75], "raises": []},
                            "allin_threshold": 0.6, "max_raises": 1}
                   for street in ("flop", "turn", "river")},
    "preflop_aggressor": "none",
}
REAL_TURN = Spot(flop="X-X-X", turn_card="2s")
REAL_RIVER = Spot(flop="X-X-X", turn_card="2s", turn="X-X-X", card="7d")


@pytest.mark.skipif(not os.environ.get("HT_ENGINE_EXE"), reason="needs an engine build (HT_ENGINE_EXE)")
@pytest.mark.parametrize("layout", published.LAYOUTS)
def test_a_real_engine_publishes_a_three_way_omaha_flop_and_its_streets_as_the_fixture_holds_them(tmp_path, layout):
    """The three-seat path with engine.exe behind it: a sampled solve, its
    flop published, then a turn and a river below it, in each layout. Writes
    the fixtures under UPDATE_FIXTURES=1. In the street-file layout the turn
    is put up by the worker itself, as a flop's turns are once it is solved
    (published.publish_ahead), and only the river is asked for off the
    queue; in the older layout both are asked for."""
    exe = os.environ["HT_ENGINE_EXE"]
    ahead = layout == plo_spots.LAYOUT_STREETS
    queue = FakeQueue(([] if ahead else [_message(flop_actions=REAL_TURN.flop, turn_card=REAL_TURN.turn_card)]) + [
        _message(flop_actions=REAL_RIVER.flop, turn_card=REAL_RIVER.turn_card,
                 turn_actions=REAL_RIVER.turn, river_card=REAL_RIVER.card),
    ])
    # No whole ranges in this fixture, as in the heads-up flop's: it pins the
    # layout, not megabytes of numbers.
    worker, fs = _worker(tmp_path, engine=EngineCli(exe), queue=queue, threads=4,
                         multiway_deals=3_000_000, multiway_min_deals=3_000_000, multiway_max_seconds=600,
                         plo_range_decisions=0, turn_prepublish_streets=0)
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

    def doc(key, name):
        return published.document(files, JOB_ID, key, name, layout=layout, game="plo")

    # Three seats all the way down, with four cards each.
    river_root = doc(plo_spots.key_of(REAL_RIVER), "next-actions")
    game = river_root["next_actions"]["game"]
    assert game["current_street"]["type"] == "RIVER" and len(game["players"]) == 3
    assert record["metadata"]["stacks"] == [2000, 2500, 3000]
    # The seat to act has an EV (or none yet, on a thin solve); nobody else does.
    report = doc("", "players")["players_report"]
    actor = doc("", "next-actions")["next_actions"]["game"]["active_position"]
    for seat in report:
        if seat["player"]["position"] != actor:
            assert seat.get("ev") is None, seat["player"]["position"]
