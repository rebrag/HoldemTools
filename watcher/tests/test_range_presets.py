"""A job whose seat names a range preset (range_presets.py): the range is
fetched by its hash, checked, written beside the job's config and handed to
the engine as a file.

The job this runs is not written here. It is tests/fixtures/plo_preset_job.json:
the gametree blob the API stored for the page's default river with a preset
chosen for each seat, and the two range blobs it stored for those presets
(backend/Tests/PloPresetSolveTests.cs writes it; regenerate with
UPDATE_FIXTURES=1 dotnet test). So what this worker resolves is what that API
queues, and a change on either side breaks a test on that side.
"""

import gzip
import hashlib
import json
import os
import re

import pytest

import range_presets
from artifact_registry import ArtifactRegistry
from ht_fakes import PLO_TREE, FakeApi, FakeEngine, FakeFs, gametree_blob
from ht_solve_watcher import PIPELINE_LIMITS, EngineCli, Settings, Worker, pipeline_refusal
from range_presets import PresetError

_HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURE = os.path.join(_HERE, "fixtures", "plo_preset_job.json")
JOB_ID = "5d0c9b1a-6e2f-4a3b-8c7d-0e1f2a3b4c5d"
BLOB_PATH = ("gametrees/2026/12/09/uid1/folder=80BB_80BTN/"
             "101500_sa=fedcba9876543210_line=Root_pos=BTN_icm=0.json")
# Two whole MonkerSolver ranges the site already ships, about a megabyte each.
OPEN_CSV = os.path.join(_HERE, "..", "..", "frontend", "src", "data", "ploOpenRangeCSV.txt")
CALL_CSV = os.path.join(_HERE, "..", "..", "frontend", "src", "data", "ploCallRangeCSV.txt")


def _fixture():
    with open(FIXTURE, "r", encoding="utf-8") as f:
        return json.load(f)


def _sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _store(fs, text, sha=None):
    """Put a range in storage the way the API does, and say what names it."""
    sha = sha or _sha(text)
    fs.files[range_presets.blob_path("plo", sha)] = gzip.compress(text.encode("utf-8"))
    return sha


def _settings(tmp_path, **kw):
    return Settings(engine_exe="engine.exe", artifact_dir=str(tmp_path / "artifacts"),
                    work_dir=str(tmp_path / "work"), watcher_id="m13001", claim_poll_secs=0.01, **kw)


def _worker(tmp_path, *, engine=None, **kw):
    settings = _settings(tmp_path, **kw)
    fs = FakeFs()
    worker = Worker(fs=fs, api=FakeApi(), engine=engine or FakeEngine(),
                    registry=ArtifactRegistry(settings.artifact_dir, max_gb=1, ext=".hta"),
                    settings=settings)
    return worker, fs


def _queued(fs, fixture=None):
    """The fixture's job, as it sits in storage when the worker claims it."""
    fixture = fixture or _fixture()
    fs.put_json(BLOB_PATH, fixture["blob"])
    for path, text in fixture["ranges"].items():
        fs.files[path] = gzip.compress(text.encode("utf-8"))
    return {"id": JOB_ID, "blobPath": BLOB_PATH, "attemptCount": 1}


def _tree(sha, **preset):
    tree = json.loads(json.dumps(PLO_TREE))
    del tree["players"][1]["range"]
    tree["players"][1]["preset"] = {"id": "preset00000002", "sha256": sha, "name": "Raise 23%", **preset}
    return tree


# --------------------------------------------------------------- the fixture

def test_the_fixture_is_a_job_the_api_queued_with_a_hash_for_each_seat():
    fixture = _fixture()
    players = fixture["blob"]["EngineTree"]["players"]
    assert [p["seat"] for p in players] == ["BB", "BTN"]
    for player in players:
        assert "range" not in player
        sha = player["preset"]["sha256"]
        # The blob is named by the hash of the very text it holds.
        assert _sha(fixture["ranges"][range_presets.blob_path("plo", sha)]) == sha
        assert player["preset"]["id"] and player["preset"]["name"]


# ----------------------------------------------------------------- resolving

def test_a_preset_becomes_a_range_file_beside_the_config(tmp_path):
    fs = FakeFs()
    text = "AsAh3s2s,AsAdKsKh,QsQdJsJd:0.75"
    sha = _store(fs, text)
    tree = _tree(sha)
    run_dir = str(tmp_path / "job")

    resolved, used = range_presets.resolve(tree, fs=fs, run_dir=run_dir, cache_dir=str(tmp_path / "cache"))

    assert resolved["players"][1] == {"seat": "BTN", "stack": 8000, "range": f"@file:ranges/{sha}.txt"}
    # The typed seat is untouched, and so is the tree that was passed in.
    assert resolved["players"][0] == PLO_TREE["players"][0]
    assert "preset" in tree["players"][1] and "range" not in tree["players"][1]
    assert used == [{"seat": "BTN", "id": "preset00000002", "sha256": sha, "name": "Raise 23%"}]
    with open(os.path.join(run_dir, "ranges", f"{sha}.txt"), "r", encoding="utf-8", newline="") as f:
        assert f.read() == text


def test_a_tree_with_no_preset_is_left_alone(tmp_path):
    resolved, used = range_presets.resolve(PLO_TREE, fs=FakeFs(), run_dir=str(tmp_path))
    assert resolved is PLO_TREE and used == []
    assert not os.path.exists(tmp_path / "ranges")
    assert not range_presets.names_preset(PLO_TREE)
    assert not range_presets.names_preset({})


def test_a_range_is_fetched_once_and_then_read_from_this_machine(tmp_path):
    fs = FakeFs()
    text = "AsAdKsKh,QsQdJsJd:0.5"
    sha = _store(fs, text)
    cache = str(tmp_path / "cache")

    assert range_presets.fetch(fs, "plo", sha, cache) == text
    # Storage can go away: the copy here is checked against the hash and used.
    fs.files.clear()
    assert range_presets.fetch(fs, "plo", sha, cache) == text

    # A copy that no longer matches is not trusted. It is fetched again and
    # written over, and with nothing to fetch the job fails.
    with open(os.path.join(cache, f"{sha}.txt"), "w", encoding="utf-8") as f:
        f.write("AsAdKsKh")
    with pytest.raises(PresetError, match="could not fetch"):
        range_presets.fetch(fs, "plo", sha, cache)
    _store(fs, text)
    assert range_presets.fetch(fs, "plo", sha, cache) == text
    fs.files.clear()
    assert range_presets.fetch(fs, "plo", sha, cache) == text


@pytest.mark.parametrize("stored, sha, said", [
    # The blob does not hold what its name says.
    (gzip.compress(b"AsAdKsKh"), _sha("QsQdJsJd"), "does not match its own hash"),
    (b"AsAdKsKh", _sha("AsAdKsKh"), "not a gzip file"),
    # Right hash, but not a list of hands: nothing this site stored.
    (gzip.compress(b"@file:../../secrets"), _sha("@file:../../secrets"), "not a list of hands"),
    (None, _sha("AsAdKsKh"), "could not fetch"),
    (None, "../index", "not a SHA-256"),
    (None, "", "not a SHA-256"),
])
def test_a_range_that_is_not_what_its_hash_says_is_never_used(tmp_path, stored, sha, said):
    fs = FakeFs()
    if stored is not None:
        fs.files[range_presets.blob_path("plo", sha)] = stored
    with pytest.raises(PresetError, match=said):
        range_presets.resolve(_tree(sha), fs=fs, run_dir=str(tmp_path / "job"), cache_dir=str(tmp_path / "cache"))
    assert not os.path.exists(tmp_path / "cache" / f"{sha}.txt")


def test_a_preset_the_api_did_not_resolve_is_refused(tmp_path):
    fs = FakeFs()
    sha = _store(fs, "AsAdKsKh")
    # A bare id is what the page sends; the API turns it into a hash.
    bare = _tree(sha)
    bare["players"][1]["preset"] = "preset00000002"
    with pytest.raises(PresetError, match="did not resolve"):
        range_presets.resolve(bare, fs=fs, run_dir=str(tmp_path))
    both = _tree(sha)
    both["players"][1]["range"] = "AA"
    with pytest.raises(PresetError, match="both a range and a range preset"):
        range_presets.resolve(both, fs=fs, run_dir=str(tmp_path))


# ------------------------------------------------------------------- the job

def test_a_preset_job_is_solved_from_range_files_and_says_which_presets(tmp_path):
    seen = {}

    class Engine(FakeEngine):
        def dry_run_report(self, config_path):
            # What the engine is handed: a config whose ranges are files
            # beside it, holding the stored text.
            with open(config_path, "r", encoding="utf-8") as f:
                config = json.load(f)
            for player in config["players"]:
                assert player["range"].startswith("@file:ranges/")
                path = os.path.join(os.path.dirname(config_path), player["range"][len("@file:"):])
                with open(path, "r", encoding="utf-8", newline="") as f:
                    seen[player["seat"]] = f.read()
            return super().dry_run_report(config_path)

    worker, fs = _worker(tmp_path, engine=Engine())
    fixture = _fixture()
    worker.process_job(_queued(fs, fixture))

    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"], worker.api.reports[-1]
    players = fixture["blob"]["EngineTree"]["players"]
    assert seen == {p["seat"]: fixture["ranges"][range_presets.blob_path("plo", p["preset"]["sha256"])]
                    for p in players}

    record = fs.json(f"plosolutions/{JOB_ID}/solve.json")
    assert record["presets"] == [
        {"seat": p["seat"], "id": p["preset"]["id"], "sha256": p["preset"]["sha256"], "name": p["preset"]["name"]}
        for p in players]
    # The recorded config names the file, never the megabyte of hands.
    assert [p["range"] for p in record["config"]["players"]] == [
        f"@file:ranges/{p['preset']['sha256']}.txt" for p in players]
    # And the ranges are kept on this machine for the next job that names them.
    cache = os.path.join(worker.settings.work_dir, "range-presets")
    assert sorted(os.listdir(cache)) == sorted(f"{p['preset']['sha256']}.txt" for p in players)


def test_a_job_with_typed_ranges_records_no_presets(tmp_path):
    from ht_fakes import PLO_BLOB_PATH, plo_gametree_blob
    worker, fs = _worker(tmp_path)
    fs.put_json(PLO_BLOB_PATH, plo_gametree_blob())
    worker.process_job({"id": JOB_ID, "blobPath": PLO_BLOB_PATH, "attemptCount": 1})
    assert worker.api.statuses()[-1] == "Done"
    assert "presets" not in fs.json(f"plosolutions/{JOB_ID}/solve.json")


def test_a_preset_that_cannot_be_fetched_fails_the_job_by_name(tmp_path):
    worker, fs = _worker(tmp_path)
    job = _queued(fs)
    for path in [p for p in fs.files if p.startswith("rangepresets/")]:
        del fs.files[path]
    worker.process_job(job)
    assert worker.api.statuses()[-1] == "Failed"
    assert "could not fetch the range preset" in worker.api.reports[-1]["error"]
    assert worker.engine.calls == []  # nothing was solved
    assert not [p for p in fs.uploads if p.startswith("plosolutions/")]


def test_presets_are_a_plo_thing_and_the_report_says_so():
    assert PIPELINE_LIMITS["range_presets"]["games"] == ["plo"]
    assert pipeline_refusal(_fixture()["blob"]["EngineTree"]) is None
    holdem = gametree_blob()["EngineTree"]
    assert pipeline_refusal(holdem) is None
    holdem["players"][0].pop("range")
    holdem["players"][0]["preset"] = {"id": "x", "sha256": "0" * 64, "name": "x"}
    assert "range preset" in pipeline_refusal(holdem)


# ------------------------------------------------------------ a real engine

def _hands(document):
    """The hands a strategy document lists, each as a set of its cards."""
    found = re.findall(r'"hand":\s*"((?:[2-9TJQKA][cdhs]){4})"', json.dumps(document))
    return {frozenset(re.findall("..", hand)) for hand in found}


@pytest.mark.skipif(not os.environ.get("HT_ENGINE_EXE"), reason="needs an engine build (HT_ENGINE_EXE)")
def test_a_real_engine_solves_the_ranges_the_presets_hold(tmp_path):
    """The fixture's job through the worker's own code with engine.exe behind
    it. The hands the solve lists for the seat to act are the preset's, less
    the ones the board takes: the engine read the file, and read it right."""
    exe = os.environ["HT_ENGINE_EXE"]
    settings = _settings(tmp_path, threads=2, max_iterations=400)
    settings.engine_exe = exe
    fs = FakeFs()
    worker = Worker(fs=fs, api=FakeApi(), engine=EngineCli(exe),
                    registry=ArtifactRegistry(settings.artifact_dir, max_gb=1, ext=".hta"),
                    settings=settings)
    fixture = _fixture()
    worker.process_job(_queued(fs, fixture))
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"], worker.api.reports[-1]

    tree = fixture["blob"]["EngineTree"]
    board = set(tree["board"].split())
    oop = tree["players"][0]
    text = fixture["ranges"][range_presets.blob_path("plo", oop["preset"]["sha256"])]
    stored = [entry.split(":")[0] for entry in text.split(",")]
    live = {frozenset(re.findall("..", hand)) for hand in stored} - {
        frozenset(re.findall("..", hand)) for hand in stored if set(re.findall("..", hand)) & board}
    assert 0 < len(live) < len(stored)  # the board takes some, or this proves less

    root = fs.json(f"plosolutions/{JOB_ID}/spots/_root/solutions-1000.json.gz")
    assert _hands(root) == live

    record = fs.json(f"plosolutions/{JOB_ID}/solve.json")
    assert [p["seat"] for p in record["presets"]] == ["BB", "BTN"]
    # The artifact's own metadata names the file too, not the hands.
    assert [p["range"] for p in record["metadata"]["config"]["players"]] == [
        f"@file:ranges/{p['preset']['sha256']}.txt" for p in tree["players"]]


def _engine_form(csv_path):
    """A MonkerSolver `hand,weight,EV` export in the engine's range grammar,
    the way the API stores one (minus its ordering, which the engine ignores)."""
    entries = []
    with open(csv_path, "r", encoding="utf-8") as f:
        for line in f:
            parts = line.strip().split(",")
            if len(parts) < 2:
                continue
            weight = float(parts[1])
            if weight <= 0:
                continue
            entries.append(parts[0] if weight >= 1 else f"{parts[0]}:{weight:.4f}".rstrip("0"))
    return ",".join(entries)


@pytest.mark.skipif(not os.environ.get("HT_ENGINE_EXE"), reason="needs an engine build (HT_ENGINE_EXE)")
def test_a_real_engine_reads_a_whole_preflop_range_from_a_file(tmp_path):
    """Two real MonkerSolver ranges, 61,856 and 65,306 hands, as presets on
    the page's default flop: the engine's dry run takes the megabyte files."""
    from ht_solve_watcher import compose_solve_config

    with open(os.path.join(_HERE, "..", "..", "frontend", "e2e", "fixtures", "solver-plo-flop-upload.json"),
              "r", encoding="utf-8") as f:
        tree = json.load(f)["engineTree"]
    fs = FakeFs()
    texts = [_engine_form(CALL_CSV), _engine_form(OPEN_CSV)]
    assert [t.count(",") + 1 for t in texts] == [65306, 61856]
    for player, text, name in zip(tree["players"], texts, ("Call", "Open")):
        del player["range"]
        player["preset"] = {"id": name.lower() + "0000000", "sha256": _store(fs, text), "name": name}

    run_dir = str(tmp_path / "job")
    os.makedirs(run_dir)
    resolved, used = range_presets.resolve(tree, fs=fs, run_dir=run_dir, cache_dir=str(tmp_path / "cache"))
    assert [u["name"] for u in used] == ["Call", "Open"]

    settings = _settings(tmp_path)
    config = compose_solve_config(resolved, artifact_path=str(tmp_path / "a.hta"), settings=settings,
                                  threads=2, stop_file=os.path.join(run_dir, "STOP"))
    path = os.path.join(run_dir, "config.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(config, f)
    ok, message, printed = EngineCli(os.environ["HT_ENGINE_EXE"]).dry_run_report(path)
    assert ok, message
    assert "decision" in printed
