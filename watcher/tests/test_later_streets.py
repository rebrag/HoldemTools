"""A heads-up hold'em tree that starts on the turn or the river.

Such a solve is a Solution Library board like a flop's (the root `CLAUDE.md`,
"A hold'em turn or river"): the same manifest and street bundles, built by
the same builders, with the tree's own first street as the root `r.0`. What
the worker does differently is which streets it publishes when it is solved:
the root street and the street after it, which for a turn is every river and
for a river is nothing more.

The first half runs on the fakes (ht_fakes.py). The second half needs an
engine build and the page's own upload fixtures, and runs the default turn
and river through the worker's own code with an in-memory store:

    HT_ENGINE_EXE=<engine.exe> python -m pytest tests/test_later_streets.py
"""

import json
import os

import pytest

import plo_spots
from artifact_registry import ArtifactRegistry
from ht_fakes import (
    BLOB_PATH, ENGINE_TREE, METADATA, NODE_NAME, RIVER_ROOT_BOARD, STACKS, TURN_ROOT_BOARD,
    TURN_ROOT_RIVER_SEED, FakeApi, FakeEngine, FakeFs, gametree_blob, root_metadata,
)
from ht_solve_watcher import (
    DEAL_SEED_BATCH, NLHE_WHOLE_TREE_MAX_DECISIONS, EngineCli, Settings, Worker, board_card_count,
    capabilities_report, compose_solve_config, deals_in_seed, pipeline_refusal, street_of_seed,
)

_HERE = os.path.dirname(os.path.abspath(__file__))
_FIXTURES = os.path.join(_HERE, "..", "..", "frontend", "e2e", "fixtures")
PAGE_TURN_UPLOAD = os.path.join(_FIXTURES, "solver-nlhe-turn-upload.json")
PAGE_RIVER_UPLOAD = os.path.join(_FIXTURES, "solver-nlhe-river-upload.json")

TURN_KEY = "".join(TURN_ROOT_BOARD)
RIVER_KEY = "".join(RIVER_ROOT_BOARD)
TURN_BASE = f"piosolutions/{STACKS}/{NODE_NAME}/{TURN_KEY}"
RIVER_BASE = f"piosolutions/{STACKS}/{NODE_NAME}/{RIVER_KEY}"
TURN_TREE = {**ENGINE_TREE, "board": " ".join(TURN_ROOT_BOARD),
             "bet_sizing": {"turn": {"oop": {"bets": [50]}, "ip": {"bets": [50]}}, "river": {}}}
RIVER_TREE = {**ENGINE_TREE, "board": " ".join(RIVER_ROOT_BOARD),
              "bet_sizing": {"river": {"oop": {"bets": [50]}, "ip": {"bets": [50]}}}}
# The 48 cards a turn board leaves, in the engine's own order.
LEFT = [r + s for r in "23456789TJQKA" for s in "cdhs" if r + s not in TURN_ROOT_BOARD]
RIVER_SEEDS = [f"r:0:c:c:{card}" for card in LEFT]


def _settings(tmp_path, **kw):
    return Settings(engine_exe="engine.exe", artifact_dir=str(tmp_path / "artifacts"),
                    work_dir=str(tmp_path / "work"), watcher_id="m13001", claim_poll_secs=0.01, **kw)


def _worker(tmp_path, *, engine, **kw):
    settings = _settings(tmp_path, **kw)
    fs = FakeFs()
    worker = Worker(fs=fs, api=FakeApi(), engine=engine,
                    registry=ArtifactRegistry(settings.artifact_dir, max_gb=1, ext=".hta"),
                    settings=settings)
    return worker, fs


def _job(fs, tree):
    fs.put_json(BLOB_PATH, gametree_blob(EngineTree=tree, Text=f"#Board#{tree['board']}\n#Pot#100\n"))
    return {"id": "job-1", "blobPath": BLOB_PATH, "attemptCount": 1}


def _turn_engine(decisions=99):
    return FakeEngine(metadata=root_metadata(TURN_ROOT_BOARD, decisions), root_street="turn")


def _river_engine():
    return FakeEngine(metadata=root_metadata(RIVER_ROOT_BOARD, 2), root_street="river")


def _req(board, node_id):
    return {"stacks": STACKS, "node_name": NODE_NAME, "board": board, "node_id": node_id}


# ------------------------------------------------------------- a turn root

def test_a_turn_publishes_its_turn_street_and_then_every_river(tmp_path):
    worker, fs = _worker(tmp_path, engine=_turn_engine())
    api, engine = worker.api, worker.engine
    worker.process_job(_job(fs, TURN_TREE))

    assert api.statuses() == ["Solving", "Extracting", "Uploading", "Done"]
    # The root street by its seed (`--through flop` is refused on a tree that
    # starts later), then the one line of the turn street that reaches a deal
    # with decisions behind it, times each card left. The all-in line's
    # runout has nothing to decide and is never asked for.
    assert engine.calls == ["dry_run", "solve", "dump:r:0", "dump:" + ",".join(RIVER_SEEDS)]
    assert len(RIVER_SEEDS) == 48 == DEAL_SEED_BATCH
    assert all(d["equity"] for d in engine.dumps)

    done = api.reports[-1]
    assert done["result"] == {"stacks": STACKS, "node_name": NODE_NAME, "board": TURN_KEY}
    assert done["index_entry"]["board"] == TURN_KEY and done["index_entry"]["solver"] == "htsolver"
    # The board lists as soon as its first street is up, before the rivers.
    early = [r for r in api.reports if r["heartbeat"] and r["index_entry"]]
    assert early and early[0]["index_entry"]["board"] == TURN_KEY

    manifest = fs.json(f"{TURN_BASE}/manifest.json")
    assert manifest["schema"] == 4 and manifest["board"] == TURN_KEY
    assert manifest["pot_chips"] == 100 and manifest["effective_stack_chips"] == 400
    streets = manifest["streets"]
    assert streets["r.0"]["street"] == "turn" and streets["r.0"]["extracted"] is True
    rivers = {k: v for k, v in streets.items() if k != "r.0"}
    assert set(rivers) == {s.replace(":", ".") for s in RIVER_SEEDS}
    assert all(e["street"] == "river" and e["extracted"] is True for e in rivers.values())
    # Each bundle says where it is: the root is the turn, a river has five cards.
    root = fs.json(f"{TURN_BASE}/streets/r.0.json.gz")
    assert root["street"] == "turn" and root["board"] == TURN_KEY
    river = fs.json(f"{TURN_BASE}/streets/{TURN_ROOT_RIVER_SEED.replace(':', '.')}.json.gz")
    assert river["street"] == "river" and river["board"] == TURN_KEY + "3d"
    assert fs.uploads.count(f"{TURN_BASE}/streets/r.0.json.gz") == 1

    # Solved to a turn's own target under its own iteration cap, and recorded
    # so: a pinned re-solve is judged against this target, not a flop's.
    budget = engine.solve_configs[0]["budget"]
    assert budget["target_exploitable_pct"] == 0.05 and budget["iterations"] == 6000
    assert fs.json(f"{TURN_BASE}/solve.json")["config"]["budget"]["target_exploitable_pct"] == 0.05
    # The running accuracy is printed against that target too.
    assert [r["progress"]["target_pct"] for r in api.reports if r["progress"]] == [0.05]

    # Every street is up, so nothing will ever ask for this artifact.
    assert worker.registry.lookup(STACKS, NODE_NAME, TURN_KEY) is None
    assert not os.listdir(worker.settings.artifact_dir) or not any(
        name.endswith(".hta") for name in os.listdir(worker.settings.artifact_dir))
    assert not os.path.exists(os.path.join(worker.settings.work_dir, "job-job-1"))


def test_a_complete_turn_is_asked_for_nothing(tmp_path):
    worker, fs = _worker(tmp_path, engine=_turn_engine())
    worker.process_job(_job(fs, TURN_TREE))
    calls = list(worker.engine.calls)
    # A river that is up is "already extracted"; a deal past the river names
    # no street at all, and neither costs a re-solve.
    worker.handle_node_request(_req(TURN_KEY, TURN_ROOT_RIVER_SEED))
    worker.handle_node_request(_req(TURN_KEY, TURN_ROOT_RIVER_SEED + ":c:c:9s"))
    assert worker.engine.calls == calls


def test_rivers_go_a_line_at_a_time(tmp_path):
    """Two lines reach the river with decisions behind them: two calls of 48
    seeds, never one of 96 (a command line has a length, and the streets of a
    call are held in memory until they are uploaded)."""
    from ht_fakes import turn_root_street

    class TwoLines(FakeEngine):
        def _later_root_docs(self, through, seeds):
            docs = super()._later_root_docs(through, seeds)
            for doc in docs:
                if doc["seed"] == "r:0":
                    next(n for n in doc["nodes"] if n["id"] == "r:0:b50:c")["has_decisions"] = True
            return docs

    engine = TwoLines(metadata=root_metadata(TURN_ROOT_BOARD, 99), root_street="turn")
    assert turn_root_street()["nodes"][-1]["id"] == "r:0:b50:c"
    worker, fs = _worker(tmp_path, engine=engine)
    worker.process_job(_job(fs, TURN_TREE))
    assert [len(d["seeds"]) for d in engine.dumps] == [1, 48, 48]
    assert engine.dumps[2]["seeds"][0] == "r:0:b50:c:2d"
    manifest = fs.json(f"{TURN_BASE}/manifest.json")
    assert len(manifest["streets"]) == 1 + 96
    assert worker.api.statuses()[-1] == "Done"


def test_a_turn_too_big_to_publish_whole_keeps_its_rivers_on_demand(tmp_path):
    over = NLHE_WHOLE_TREE_MAX_DECISIONS + 1
    worker, fs = _worker(tmp_path, engine=_turn_engine(decisions=over))
    worker.process_job(_job(fs, TURN_TREE))

    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"]
    assert worker.engine.calls == ["dry_run", "solve", "dump:r:0"]
    manifest = fs.json(f"{TURN_BASE}/manifest.json")
    assert set(manifest["streets"]) == {"r.0"}
    # The artifact is kept, as a flop's is, and a river is served from it.
    assert worker.registry.lookup(STACKS, NODE_NAME, TURN_KEY)
    worker.handle_node_request(_req(TURN_KEY, TURN_ROOT_RIVER_SEED))
    assert worker.engine.calls[-1] == f"dump:{TURN_ROOT_RIVER_SEED}"
    entry = fs.json(f"{TURN_BASE}/manifest.json")["streets"][TURN_ROOT_RIVER_SEED.replace(":", ".")]
    assert entry["extracted"] is True and entry["street"] == "river"


def test_the_line_is_a_setting(tmp_path):
    worker, fs = _worker(tmp_path, engine=_turn_engine(decisions=99), nlhe_whole_tree_max_decisions=98)
    worker.process_job(_job(fs, TURN_TREE))
    assert worker.engine.calls == ["dry_run", "solve", "dump:r:0"]
    assert Settings.from_env({"HT_ENGINE_EXE": "e", "HT_NLHE_WHOLE_TREE_MAX_DECISIONS": "7"}
                             ).nlhe_whole_tree_max_decisions == 7


def test_an_evicted_turn_says_river_while_it_resolves_and_republishes_its_one_street(tmp_path):
    over = NLHE_WHOLE_TREE_MAX_DECISIONS + 1
    worker, fs = _worker(tmp_path, engine=_turn_engine(decisions=over))
    worker.process_job(_job(fs, TURN_TREE))
    os.remove(worker.registry.lookup(STACKS, NODE_NAME, TURN_KEY))
    worker.engine.metadata = {**root_metadata(TURN_ROOT_BOARD, over), "engine_build": "build-2"}
    root_uploads = fs.uploads.count(f"{TURN_BASE}/streets/r.0.json.gz")
    worker.handle_node_request(_req(TURN_KEY, TURN_ROOT_RIVER_SEED))

    # One dealt card below a turn root is the river: the placeholder the
    # viewer reads while the board re-solves has to say so.
    suffix = TURN_ROOT_RIVER_SEED.replace(":", ".")
    states = [m["streets"].get(suffix, {}) for m in fs.versions(f"{TURN_BASE}/manifest.json")]
    resolving = [s for s in states if s.get("status") == "resolving"]
    assert resolving and all(s["street"] == "river" for s in resolving)
    assert states[-1]["extracted"] is True and states[-1]["street"] == "river"
    # The build moved, so the root street is published again from the new
    # artifact: `--through turn` is the whole of a turn root's own street.
    assert worker.engine.calls[-3:] == ["solve", f"dump:{TURN_ROOT_RIVER_SEED}", "dump:turn"]
    assert fs.uploads.count(f"{TURN_BASE}/streets/r.0.json.gz") == root_uploads + 1
    assert fs.json(f"{TURN_BASE}/manifest.json")["engine"]["build"] == "build-2"
    # ... pinned to what the first solve ran, against the first solve's target.
    pinned = worker.engine.solve_configs[-1]["budget"]
    assert pinned["iterations"] == 640 and pinned["target_exploitable_pct"] == 0


# ------------------------------------------------------------ a river root

def test_a_river_is_one_street_and_nothing_more(tmp_path):
    worker, fs = _worker(tmp_path, engine=_river_engine())
    api, engine = worker.api, worker.engine
    worker.process_job(_job(fs, RIVER_TREE))

    assert api.statuses() == ["Solving", "Extracting", "Done"]
    assert engine.calls == ["dry_run", "solve", "dump:r:0"]
    manifest = fs.json(f"{RIVER_BASE}/manifest.json")
    assert manifest["board"] == RIVER_KEY
    assert set(manifest["streets"]) == {"r.0"}
    entry = manifest["streets"]["r.0"]
    assert (entry["street"], entry["file"], entry["extracted"], entry["node_count"]) == (
        "river", "streets/r.0.json.gz", True, 1)
    bundle = fs.json(f"{RIVER_BASE}/streets/r.0.json.gz")
    assert bundle["street"] == "river" and bundle["board"] == RIVER_KEY
    assert api.reports[-1]["result"]["board"] == RIVER_KEY
    assert api.reports[-1]["index_entry"]["board"] == RIVER_KEY

    budget = engine.solve_configs[0]["budget"]
    assert budget["target_exploitable_pct"] == 0.02 and budget["iterations"] == 6000
    assert fs.json(f"{RIVER_BASE}/solve.json")["iterations_run"] == 640
    assert worker.registry.lookup(STACKS, NODE_NAME, RIVER_KEY) is None

    # Nothing can be dealt below a river: such a request is dropped unsolved.
    calls = list(engine.calls)
    worker.handle_node_request(_req(RIVER_KEY, "r:0:c:c:9s"))
    assert engine.calls == calls


def test_a_river_whose_street_has_to_be_built_again_is_asked_for_by_its_seed(tmp_path):
    """The one way a river board is ever read again: its only street is not
    up (an upload that failed). A newer engine build then republishes it, and
    must ask by seed, since `--through turn` is refused on a river root."""
    worker, fs = _worker(tmp_path, engine=_river_engine())
    worker.process_job(_job(fs, RIVER_TREE))
    manifest = fs.json(f"{RIVER_BASE}/manifest.json")
    manifest["streets"]["r.0"]["extracted"] = False
    fs.put_json(f"{RIVER_BASE}/manifest.json", manifest)
    worker.engine.metadata = {**root_metadata(RIVER_ROOT_BOARD, 2), "engine_build": "build-2"}

    worker.handle_node_request(_req(RIVER_KEY, "r:0"))
    assert worker.engine.calls[-3:] == ["solve", "dump:r:0", "dump:r:0"]
    after = fs.json(f"{RIVER_BASE}/manifest.json")
    assert after["streets"]["r.0"]["extracted"] is True and after["engine"]["build"] == "build-2"


# -------------------------------------------------- a flop is what it was

def test_a_flop_still_publishes_a_flop_with_its_turns_and_keeps_its_artifact(tmp_path):
    worker, fs = _worker(tmp_path, engine=FakeEngine())
    worker.process_job(_job(fs, dict(ENGINE_TREE)))
    assert worker.engine.calls == ["dry_run", "solve", "dump:flop", "dump:turn"]
    budget = worker.engine.solve_configs[0]["budget"]
    assert budget["target_exploitable_pct"] == 0.2 and budget["iterations"] == 2000
    assert worker.registry.lookup(STACKS, NODE_NAME, "8d4c2c")


# ------------------------------------------------- targets, limits, seeds

def test_each_street_has_its_own_target_and_a_later_street_its_own_iteration_cap(tmp_path):
    s = _settings(tmp_path)
    assert (s.accuracy_for("nlhe"), s.accuracy_for("nlhe", "flop")) == (0.2, 0.2)
    assert (s.accuracy_for("nlhe", "turn"), s.accuracy_for("nlhe", "river")) == (0.05, 0.02)
    assert (s.iterations_for("nlhe", "flop"), s.iterations_for("nlhe", "turn"),
            s.iterations_for("nlhe", "river")) == (2000, 6000, 6000)
    # Omaha's are its own, and its exact streets keep the flop's cap.
    assert s.accuracy_for("plo", "turn") == 0.1 and s.iterations_for("plo", "turn") == 2000

    env = Settings.from_env({"HT_ENGINE_EXE": "e", "HT_NLHE_TURN_ACCURACY_POT_PCT": "0.1",
                             "HT_NLHE_RIVER_ACCURACY_POT_PCT": "0.03",
                             "HT_NLHE_STREET_MAX_ITERATIONS": "900"})
    assert (env.accuracy_for("nlhe", "turn"), env.accuracy_for("nlhe", "river")) == (0.1, 0.03)
    assert env.iterations_for("nlhe", "river") == 900 and env.iterations_for("nlhe", "flop") == 2000

    for tree, target in ((TURN_TREE, 0.05), (RIVER_TREE, 0.02), (ENGINE_TREE, 0.2)):
        config = compose_solve_config(tree, artifact_path="/a.hta", settings=s)
        assert config["budget"]["target_exploitable_pct"] == target
        # The exact core with suit isomorphism, as a flop: nothing else moves.
        assert config["isomorphism"] is True and "family" not in config["algorithm"]
        assert config["budget"]["max_seconds"] == s.engine_max_seconds()


def test_the_report_names_the_later_streets_targets(tmp_path):
    report = capabilities_report(_settings(tmp_path, nlhe_turn_accuracy_pot_pct=0.07), None)
    solve = report["pipeline"]["solve"]
    assert solve["target_exploitable_pct"] == 0.2
    assert solve["per_game"]["nlhe"]["per_street"] == {
        "turn": {"target_exploitable_pct": 0.07}, "river": {"target_exploitable_pct": 0.02}}
    assert report["pipeline"]["starting_streets"]["allowed"] == ["flop", "turn", "river"]


def test_a_seeds_street_counts_from_the_boards_root():
    assert deals_in_seed("r:0") == 0 and deals_in_seed("r:0:c:c:Th") == 1
    assert deals_in_seed("r:0:c:c:Th:c:b50:c:3d") == 2
    # On a flop board, as it always was.
    assert street_of_seed("r:0:c:c:Th") == "turn" and street_of_seed("r:0:c:c:Th:c:c:3d") == "river"
    # One card below a turn root is already the river.
    assert street_of_seed("r:0:c:c:3d", 4) == "river"
    assert board_card_count("Ks7d2c") == 3 and board_card_count("Ks 7d 2c 5h") == 4
    assert board_card_count("") == 0


# --------------------------------------------------- with the real engine

def _page_tree(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)["engineTree"]


def _page_blob(path):
    """The gametree blob the API writes for a standalone upload: the seats
    are the tree's own two positions, with no names and no cards."""
    with open(path, "r", encoding="utf-8") as f:
        upload = json.load(f)
    tree = upload["engineTree"]
    seats = [p["seat"] for p in tree["players"]]
    return {
        "Folder": "97BB_97BTN", "Line": ["Root"], "ActingPos": seats[-1], "IsICM": False,
        "Text": upload.get("text") or "", "AlivePositions": seats,
        "Seats": [{"Pos": p["seat"], "Name": p["seat"], "StackChips": p["stack"], "Folded": False,
                   "Hero": False, "Cards": None} for p in tree["players"]],
        "BigBlind": None, "ChipScale": None, "Solver": "htsolver", "EngineTree": tree,
    }


PAGE_BLOB_PATH = ("gametrees/2026/12/25/uid1/folder=97BB_97BTN/"
                  "120000_sa=0123456789abcdef_line=Root_pos=BTN_icm=0.json")
PAGE_STACKS = "97BB_97BTN"
PAGE_NODE = "120000_sa=0123456789abcdef_line=Root_pos=BTN_icm=0"

needs_fixtures = pytest.mark.skipif(
    not (os.path.exists(PAGE_TURN_UPLOAD) and os.path.exists(PAGE_RIVER_UPLOAD)),
    reason="no /solver fixtures yet")
needs_engine = pytest.mark.skipif(
    not (os.environ.get("HT_ENGINE_EXE") and os.path.exists(PAGE_TURN_UPLOAD)
         and os.path.exists(PAGE_RIVER_UPLOAD)),
    reason="needs an engine build (HT_ENGINE_EXE) and the /solver fixtures")


@needs_fixtures
def test_the_turn_and_the_river_the_page_sends_are_inside_the_limits():
    turn, river = _page_tree(PAGE_TURN_UPLOAD), _page_tree(PAGE_RIVER_UPLOAD)
    assert len(turn["board"].split()) == 4 and len(river["board"].split()) == 5
    assert turn["game"] == river["game"] == "nlhe"
    # A sizing block for exactly the streets the tree bets on.
    assert set(turn["bet_sizing"]) == {"turn", "river"} and set(river["bet_sizing"]) == {"river"}
    assert pipeline_refusal(turn) is None and pipeline_refusal(river) is None


@needs_engine
@pytest.mark.parametrize("path, decisions", [(PAGE_TURN_UPLOAD, 1350), (PAGE_RIVER_UPLOAD, 10)])
def test_a_real_engine_accepts_the_later_street_trees_the_page_sends(tmp_path, path, decisions):
    """`engine dry-run` on the page's default hold'em tree with a fourth and a
    fifth board card: the tree PioViewer's settings build (the all-in and
    merge options), 1,350 decisions for the turn and 10 for the river. Both
    are far inside the line under which a turn publishes all its rivers."""
    config = compose_solve_config(_page_tree(path), artifact_path=str(tmp_path / "solve.hta"),
                                  settings=_settings(tmp_path), threads=4)
    cfg_path = tmp_path / "solve.json"
    cfg_path.write_text(json.dumps(config), encoding="utf-8")
    ok, message, text = EngineCli(os.environ["HT_ENGINE_EXE"]).dry_run_report(str(cfg_path))
    assert ok, message
    assert plo_spots.decisions_in_dry_run(text) == decisions, text
    assert decisions <= NLHE_WHOLE_TREE_MAX_DECISIONS


def _real_worker(tmp_path, **kw):
    settings = Settings(engine_exe=os.environ["HT_ENGINE_EXE"], artifact_dir=str(tmp_path / "artifacts"),
                        work_dir=str(tmp_path / "work"), watcher_id="m13001", claim_poll_secs=0.01,
                        threads=4, **kw)
    fs = FakeFs()
    worker = Worker(fs=fs, api=FakeApi(), engine=EngineCli(settings.engine_exe),
                    registry=ArtifactRegistry(settings.artifact_dir, max_gb=1, ext=".hta"),
                    settings=settings)
    return worker, fs


def _bundle_checks(bundle, street, cards):
    """A street bundle says which street it is and what is on the board."""
    assert bundle["schema"] == 4 and bundle["street"] == street
    assert len(bundle["board"]) == 2 * cards and len(bundle["hand_order"]) == 1326
    first = bundle["nodes"][bundle["seed_suffix"]]
    assert first["street"] == street and first["node_id"] == bundle["seed"]
    return first


@needs_engine
def test_a_real_turn_goes_through_the_worker_with_all_its_rivers(tmp_path):
    """The page's default turn, solved by the real engine and published by the
    worker's own code into an in-memory store. A looser target than the
    worker's own keeps this to seconds; what is held here is the path, and
    the solve's numbers are in the root `CLAUDE.md`."""
    worker, fs = _real_worker(tmp_path, nlhe_turn_accuracy_pot_pct=0.5)
    fs.put_json(PAGE_BLOB_PATH, _page_blob(PAGE_TURN_UPLOAD))
    worker.process_job({"id": "job-1", "blobPath": PAGE_BLOB_PATH, "attemptCount": 1})

    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"], worker.api.reports[-1]
    board = "".join(_page_tree(PAGE_TURN_UPLOAD)["board"].split())
    base = f"piosolutions/{PAGE_STACKS}/{PAGE_NODE}/{board}"
    manifest = fs.json(f"{base}/manifest.json")
    assert manifest["board"] == board and len(board) == 8
    assert manifest["engine"]["converged"] is True
    assert manifest["engine"]["target_exploitable_pct"] == 0.5
    assert manifest["engine"]["exploitable_pct_pot"] <= 0.5
    # The pot and the stacks are the tree's own, at its root.
    tree = _page_tree(PAGE_TURN_UPLOAD)
    assert manifest["pot_chips"] == tree["pot"]
    assert manifest["effective_stack_chips"] == tree["players"][0]["stack"]

    streets = manifest["streets"]
    assert streets["r.0"]["street"] == "turn"
    rivers = {k: v for k, v in streets.items() if k != "r.0"}
    # Three lines reach the river with decisions behind them (check-check,
    # bet-call, check-bet-call), each with the 48 cards the board leaves.
    assert len(rivers) == 3 * 48
    assert all(e["street"] == "river" and e["extracted"] for e in rivers.values())
    assert all(f"{base}/{e['file']}" in fs.files for e in streets.values())
    _bundle_checks(fs.json(f"{base}/streets/r.0.json.gz"), "turn", 4)
    some_river = sorted(rivers)[0]
    river = fs.json(f"{base}/streets/{some_river}.json.gz")
    _bundle_checks(river, "river", 5)
    # A river's root sits below the turn's check or call: its pot is at least
    # the tree's, and both seats still hold hands there.
    seats = river["nodes"][river["seed_suffix"]]["seat_stats"]
    assert seats["oop"]["equity"] is not None and seats["ip"]["equity"] is not None
    # Complete: nothing is kept for requests that cannot come.
    assert worker.registry.lookup(PAGE_STACKS, PAGE_NODE, board) is None
    assert worker.api.reports[-1]["index_entry"]["board"] == board


@needs_engine
def test_a_real_river_goes_through_the_worker_as_one_street(tmp_path):
    worker, fs = _real_worker(tmp_path)
    fs.put_json(PAGE_BLOB_PATH, _page_blob(PAGE_RIVER_UPLOAD))
    worker.process_job({"id": "job-1", "blobPath": PAGE_BLOB_PATH, "attemptCount": 1})

    assert worker.api.statuses() == ["Solving", "Extracting", "Done"], worker.api.reports[-1]
    board = "".join(_page_tree(PAGE_RIVER_UPLOAD)["board"].split())
    base = f"piosolutions/{PAGE_STACKS}/{PAGE_NODE}/{board}"
    manifest = fs.json(f"{base}/manifest.json")
    assert manifest["board"] == board and len(board) == 10
    assert set(manifest["streets"]) == {"r.0"} and manifest["streets"]["r.0"]["street"] == "river"
    # Solved to the river's own target, ten times a flop's.
    assert manifest["engine"]["target_exploitable_pct"] == 0.02
    assert manifest["engine"]["converged"] is True and manifest["engine"]["exploitable_pct_pot"] <= 0.02
    bundle = fs.json(f"{base}/streets/r.0.json.gz")
    _bundle_checks(bundle, "river", 5)
    # Every line of a river ends the hand: no node of it waits for a card.
    assert all(meta.get("type") != "SPLIT_NODE" for meta in bundle["meta"].values())
    assert worker.registry.lookup(PAGE_STACKS, PAGE_NODE, board) is None


# ------------------------------------- the boards the viewer is tested on

# A small real turn and a small real river, through this worker's own code:
# what /solutions/nlh reads is exactly what is published here (the API passes
# a manifest and a street bundle on untouched), so these two files are the
# viewer's fixtures (frontend/e2e/later-street-boards.spec.ts). Regenerate with
#
#     HT_ENGINE_EXE=<engine.exe> UPDATE_FIXTURES=1 python -m pytest tests/test_later_streets.py
#
# Narrow ranges and one bet size a street keep them small; the page's own
# default tree is the two tests above.
VIEWER_TURN_FIXTURE = os.path.join(_FIXTURES, "postflop-turn-root.json")
VIEWER_RIVER_FIXTURE = os.path.join(_FIXTURES, "postflop-river-root.json")
# The rivers kept in the turn fixture: one line that checks through and one
# that bets and is called, a card each.
VIEWER_TURN_RIVERS = ["r.0.c.c.9s", "r.0.b363.c.Ah"]
_SMALL_SIZING = {"oop": {"bets": [66]}, "ip": {"bets": [66]}, "max_raises": 1}


def _small_tree(board):
    cards = len(board.split())
    sizing = {"turn": _SMALL_SIZING, "river": _SMALL_SIZING} if cards == 4 else {"river": _SMALL_SIZING}
    return {
        "schema": 1, "game": "nlhe", "board": board, "pot": 550, "chip_scale": 100,
        "players": [
            {"seat": "BB", "stack": 9750,
             "range": "AA,KK,QQ,JJ,TT,99,AKs,AQs,AJs,KQs,KJs,QJs,JTs,T9s,98s,87s,76s,AKo,AQo,KQo,K7s,A5s"},
            {"seat": "BTN", "stack": 9750,
             "range": "AA,KK,QQ,JJ,TT,99,88,77,AKs,AQs,AJs,ATs,KQs,KJs,KTs,QJs,JTs,T9s,65s,54s,AKo,AQo,AJo,KQo"},
        ],
        "bet_sizing": sizing, "preflop_aggressor": "none",
    }


def _small_blob(board):
    tree = _small_tree(board)
    seats = [p["seat"] for p in tree["players"]]
    return {
        "Folder": "97BB_97BTN", "Line": ["Root"], "ActingPos": "BTN", "IsICM": False, "Text": "",
        "AlivePositions": seats,
        "Seats": [{"Pos": s, "Name": s, "StackChips": 9750, "Folded": False, "Hero": False, "Cards": None}
                  for s in seats],
        "BigBlind": None, "ChipScale": None, "Solver": "htsolver", "EngineTree": tree,
    }


def _walk(bundle):
    """What a street bundle lets the viewer do: each node's type and actions."""
    return {suffix: (meta.get("type"), meta.get("actions")) for suffix, meta in bundle["meta"].items()}


def _viewer_fixture(tmp_path, board, keep):
    worker, fs = _real_worker(tmp_path)
    fs.put_json(PAGE_BLOB_PATH, _small_blob(board))
    worker.process_job({"id": "job-1", "blobPath": PAGE_BLOB_PATH, "attemptCount": 1})
    assert worker.api.statuses()[-1] == "Done", worker.api.reports[-1]
    key = "".join(board.split())
    base = f"piosolutions/{PAGE_STACKS}/{PAGE_NODE}/{key}"
    manifest = fs.json(f"{base}/manifest.json")
    assert set(keep) <= set(manifest["streets"]), sorted(manifest["streets"])[:8]
    return {
        "stacks": PAGE_STACKS, "node_name": PAGE_NODE, "board": key,
        # The entry the worker sends with its Done report, which the API
        # upserts into the library index.
        "index_entry": worker.api.reports[-1]["index_entry"],
        "manifest": manifest,
        "streets": {suffix: fs.json(f"{base}/streets/{suffix}.json.gz") for suffix in keep},
    }


def _hold_to_fixture(fresh, path):
    if os.environ.get("UPDATE_FIXTURES"):
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            json.dump(fresh, f, separators=(",", ":"), sort_keys=True)
            f.write("\n")
    with open(path, "r", encoding="utf-8") as f:
        fixture = json.load(f)
    # The layout and the tree are held; the strategies are the engine's to pin.
    assert {k: fixture[k] for k in ("stacks", "node_name", "board")} == {
        k: fresh[k] for k in ("stacks", "node_name", "board")}
    assert set(fixture["manifest"]["streets"]) == set(fresh["manifest"]["streets"])
    for key in ("schema", "board", "pot_chips", "effective_stack_chips", "seat_meta"):
        assert fixture["manifest"].get(key) == fresh["manifest"].get(key), key
    assert {s: e["street"] for s, e in fixture["manifest"]["streets"].items()} == {
        s: e["street"] for s, e in fresh["manifest"]["streets"].items()}
    assert set(fixture["streets"]) == set(fresh["streets"])
    for suffix, bundle in fresh["streets"].items():
        held = fixture["streets"][suffix]
        assert (held["street"], held["board"]) == (bundle["street"], bundle["board"]), suffix
        assert _walk(held) == _walk(bundle), suffix
    return fixture


needs_engine_only = pytest.mark.skipif(
    not os.environ.get("HT_ENGINE_EXE"), reason="needs an engine build (HT_ENGINE_EXE)")


@needs_engine_only
def test_a_real_turn_board_is_what_the_viewers_fixture_holds(tmp_path):
    fresh = _viewer_fixture(tmp_path, "Ks 7d 2c 5h", ["r.0", *VIEWER_TURN_RIVERS])
    fixture = _hold_to_fixture(fresh, VIEWER_TURN_FIXTURE)

    manifest = fixture["manifest"]
    assert manifest["board"] == "Ks7d2c5h" and fixture["index_entry"]["board"] == "Ks7d2c5h"
    assert manifest["streets"]["r.0"]["street"] == "turn"
    # Three lines reach a river with decisions behind them; every one is up.
    rivers = [e for s, e in manifest["streets"].items() if s != "r.0"]
    assert len(rivers) == 3 * 48 and all(e["street"] == "river" and e["extracted"] for e in rivers)
    # The viewer is driven by the manifest alone: the two seats, and the
    # table they sit at (which is also what starts its line at the board).
    assert manifest["preflop"]["alive_positions"] == ["BB", "BTN"]
    assert [s["pos"] for s in manifest["seat_meta"]] == ["BB", "BTN"]
    root = fixture["streets"]["r.0"]
    assert root["street"] == "turn" and root["board"] == "Ks7d2c5h"
    # The turn's own walk: check or bet, and the deals that end it.
    assert root["meta"]["r.0"]["type"] == "OOP_DEC"
    splits = sorted(s for s, m in root["meta"].items() if m["type"] == "SPLIT_NODE")
    assert splits == ["r.0.b363.c", "r.0.c.b363.c", "r.0.c.c"]
    for suffix in VIEWER_TURN_RIVERS:
        river = fixture["streets"][suffix]
        assert river["street"] == "river" and len(river["board"]) == 10
        assert not any(m["type"] == "SPLIT_NODE" for m in river["meta"].values())


@needs_engine_only
def test_a_real_river_board_is_what_the_viewers_fixture_holds(tmp_path):
    fresh = _viewer_fixture(tmp_path, "Ks 7d 2c 5h 9s", ["r.0"])
    fixture = _hold_to_fixture(fresh, VIEWER_RIVER_FIXTURE)

    manifest = fixture["manifest"]
    assert manifest["board"] == "Ks7d2c5h9s" and set(manifest["streets"]) == {"r.0"}
    assert manifest["streets"]["r.0"]["street"] == "river"
    assert manifest["engine"]["converged"] is True and manifest["engine"]["target_exploitable_pct"] == 0.02
    bundle = fixture["streets"]["r.0"]
    assert bundle["street"] == "river" and bundle["board"] == "Ks7d2c5h9s"
    # Check or bet, call or fold: every line ends the hand.
    types = {m["type"] for m in bundle["meta"].values()}
    assert types == {"OOP_DEC", "IP_DEC", "terminal"}


@needs_engine_only
def test_a_real_turn_kept_on_demand_serves_the_rivers_a_whole_one_publishes(tmp_path):
    """The path a turn over the line takes, with engine.exe behind it: the
    turn street alone at Done, a river read from the kept artifact when it is
    asked for, and - with the artifact gone - the board solved again from
    solve.json, pinned to the iterations the first solve ran. Either way the
    river is the one a board published whole holds, number for number: every
    strategy, EV and equity. (`global_freq` alone is absent from a street
    served by itself, as it is on a flop board's on-demand river: the root's
    reach is not in that dump, and the viewer does not read the field.)"""
    board, key = "Ks 7d 2c 5h", "Ks7d2c5h"
    base = f"piosolutions/{PAGE_STACKS}/{PAGE_NODE}/{key}"
    job = {"id": "job-1", "blobPath": PAGE_BLOB_PATH, "attemptCount": 1}

    whole, whole_fs = _real_worker(tmp_path / "whole")
    whole_fs.put_json(PAGE_BLOB_PATH, _small_blob(board))
    whole.process_job(job)
    assert len(whole_fs.json(f"{base}/manifest.json")["streets"]) == 1 + 3 * 48

    worker, fs = _real_worker(tmp_path / "kept", nlhe_whole_tree_max_decisions=1)
    fs.put_json(PAGE_BLOB_PATH, _small_blob(board))
    worker.process_job(job)
    assert worker.api.statuses()[-1] == "Done", worker.api.reports[-1]
    assert set(fs.json(f"{base}/manifest.json")["streets"]) == {"r.0"}
    artifact = worker.registry.lookup(PAGE_STACKS, PAGE_NODE, key)
    assert artifact and os.path.exists(artifact)

    def ask(node_id):
        worker.handle_node_request(
            {"stacks": PAGE_STACKS, "node_name": PAGE_NODE, "board": key, "node_id": node_id})
        suffix = node_id.replace(":", ".")
        entry = fs.json(f"{base}/manifest.json")["streets"][suffix]
        assert entry["extracted"] is True and entry["street"] == "river", entry
        served = fs.json(f"{base}/streets/{suffix}.json.gz")
        published = whole_fs.json(f"{base}/streets/{suffix}.json.gz")
        assert served["street"] == "river" and served["board"] == published["board"]
        assert served["meta"] == published["meta"]
        assert set(served["nodes"]) == set(published["nodes"])
        for node, doc in served["nodes"].items():
            assert doc["global_freq"] is None, node
            assert {**published["nodes"][node], "global_freq": None} == doc, node

    # From the artifact the solve left.
    ask("r:0:c:c:9s")
    # And with it evicted: solved again, to the same bits.
    os.remove(artifact)
    ask("r:0:b363:c:Ah")
    assert os.path.exists(worker.registry.lookup(PAGE_STACKS, PAGE_NODE, key))
