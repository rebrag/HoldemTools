"""A flop's TURNS, published when it is solved.

Every solve that starts on the flop and is published as documents - a
heads-up Pot-Limit Omaha flop, and a flop of three or more players in either
game - used to publish its flop and nothing else: each later street was read
the first time somebody dealt its card, which is a wait of seconds on the
street a reader opens next. Since 2026-12-26 the worker publishes turn streets
itself, once the job is Done, without waiting for a card:

  - in order of how often the flop line behind each is played, read off the
    flop's own documents (plo_spots.turn_streets), so what a budget leaves on
    demand is the rare lines;
  - within two budgets, a number of streets and a number of seconds
    (HT_TURN_PREPUBLISH_STREETS, HT_TURN_PREPUBLISH_SECONDS); either at zero
    publishes exactly what a flop always published;
  - only for a solve laid out a street a file (plo_spots.py, layout 2);
  - each street exactly as a street asked for on the queue is published, the
    same bytes, under the street's own lock, so one asked for while it is
    being published ahead goes up once and is never answered as an error;
  - a Pot-Limit Omaha turn with the whole ranges a requested one has, unless
    HT_TURN_PREPUBLISH_RANGES turns them off.

Requests off the queue are served meanwhile, and on a small pool where one
thread took them one at a time (HT_NODEREQ_WORKERS).

Everything here runs on the fakes; with HT_ENGINE_EXE the last tests publish a
small real flop of each kind and hold a turn published ahead to the same turn
read on request, byte for byte.
"""

import gzip
import json
import os
import threading
import time

import pytest

import plo_spots
import published
import test_multiway
import test_plo_flop
import test_plo_multiway
from artifact_registry import ArtifactRegistry
from ht_fakes import (
    PLO_FLOP_BLOB_PATH, PLO_FLOP_BOARD, PLO_FLOP_DEALS, PLO_FLOP_TREE, PLO_TURN_LINES, FakeApi, FakeFs,
    FakeMessage, FakeQueue, flop_engine, plo_gametree_blob,
)
from ht_solve_watcher import (
    NODEREQ_POLL_SECS, NODEREQ_WORKERS, TURN_PREPUBLISH_MAX_FAILURES, TURN_PREPUBLISH_SECONDS,
    TURN_PREPUBLISH_STREETS, EngineCli, JobFailed, Settings, Worker, _HeldLocks, capabilities_report,
)
from plo_spots import Spot

JOB_ID = "7e2b9c41-5a3d-4f18-b6c0-9d1e2f3a4b5c"
STREETS = plo_spots.LAYOUT_STREETS
DOCUMENTS = ("next-actions", "solutions-200", "solutions-1000", "players")
BOARD = PLO_FLOP_BOARD.split()
CARDS = [card for card in plo_spots.DECK if card not in BOARD]
# How often the toy flop plays each action, by the line it is taken at.
# Three lines deal a turn: bet-call 0.35, check-check 0.15, check-bet-call 0.12.
FREQUENCIES = {
    "": {"X": 0.3, "R10": 0.7},
    "X": {"X": 0.5, "R10": 0.5},
    "R10": {"F": 0.2, "C": 0.5, "R40": 0.3},
    "X-R10": {"F": 0.1, "C": 0.8, "R40": 0.1},
    "R10-R40": {"F": 0.5, "C": 0.5},
    "X-R10-R40": {"F": 0.5, "C": 0.5},
}
ORDER = ["R10-C", "X-X", "X-R10-C"]

# The three flops a worker publishes this way, each a fake engine and a tree:
# (the engine, the tree, the blob's path, the game, the queue message's kind).
KINDS = {
    "plo": (flop_engine, PLO_FLOP_TREE, PLO_FLOP_BLOB_PATH, "plo", "plo"),
    "holdem-3": (test_multiway.mw_engine, test_multiway.MW_TREE, test_multiway.BLOB_PATH, "nlhe", "spots"),
    "plo-3": (test_plo_multiway.mw_engine, test_plo_multiway.MW_TREE, test_plo_multiway.BLOB_PATH, "plo", "plo"),
}


def _settings(tmp_path, **kw):
    return Settings(engine_exe="engine.exe", artifact_dir=str(tmp_path / "artifacts"),
                    work_dir=str(tmp_path / "work"), watcher_id="m13001", claim_poll_secs=0.01, **kw)


def _worker(tmp_path, *, kind="plo", engine=None, fs=None, queue=None, layout=STREETS, said=True, **kw):
    make = KINDS[kind][0]
    engine = engine or make()
    engine.has_street = True
    if said:
        engine.frequencies = {line: dict(shares) for line, shares in FREQUENCIES.items()}
    settings = _settings(tmp_path, **kw)
    worker = Worker(fs=fs or FakeFs(), api=FakeApi(), engine=engine,
                    registry=ArtifactRegistry(settings.artifact_dir, max_gb=1, ext=".hta"),
                    settings=settings, queue=queue)
    if layout is not None:
        published.api_reads(worker, layout)
    return worker, worker.fs


def _job(fs, kind="plo"):
    _, tree, blob_path, _, _ = KINDS[kind]
    seats = [p["seat"] for p in tree["players"]]
    fs.put_json(blob_path, plo_gametree_blob(
        EngineTree=tree, AlivePositions=seats, ActingPos=seats[-1],
        Seats=[{"Pos": p["seat"], "Name": p["seat"], "StackChips": p["stack"]} for p in tree["players"]]))
    return {"id": JOB_ID, "blobPath": blob_path, "attemptCount": 1}


def _solved(tmp_path, **kw):
    kind = kw.get("kind", "plo")
    worker, fs = _worker(tmp_path, **kw)
    worker.process_job(_job(fs, kind))
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"], worker.api.reports[-1]
    return worker, fs


def _base():
    return plo_spots.solve_base(JOB_ID)


def _turn_path(line, card):
    return plo_spots.street_path(JOB_ID, Spot(flop=line, turn_card=card))


def _turns_up(fs):
    """The turn streets published, in the order they went up."""
    prefix = f"{_base()}/streets/_flop/"
    return [p for p in fs.uploads if p.startswith(prefix) and "/_turn/" not in p]


def _message(kind="plo", **fields):
    return FakeMessage(json.dumps({"kind": kind, "job_id": JOB_ID, **fields}))


def _in_order(count=None):
    every = [_turn_path(line, card) for line in ORDER for card in CARDS]
    return every if count is None else every[:count]


# ------------------------------------------------------------- the order

def _solutions(shares):
    return json.dumps({"action_solutions": [{"action": {"code": code}, "overall_frequency": share}
                                            for code, share in shares.items()]}).encode()


def test_a_pot_limit_omaha_decision_says_how_often_each_action_is_taken():
    docs = {"solutions-200": _solutions({"X": 0.25, "R10": 0.75})}
    assert plo_spots.action_frequencies(docs, "plo") == {"X": 0.25, "R10": 0.75}
    assert plo_spots.action_frequencies(docs) == {"X": 0.25, "R10": 0.75}
    # As a walk hands them over when it packs: gzipped.
    packed = {name: plo_spots.pack(doc) for name, doc in docs.items()}
    assert plo_spots.action_frequencies(packed, "plo") == {"X": 0.25, "R10": 0.75}


def test_a_holdem_decision_has_its_whole_range_added_up_by_weight():
    # Two hands: one held whole that always checks, one held at a quarter
    # that always bets. Four fifths of the range checks.
    held = {"range": {"actions": ["X", "R4.5"], "weight": [1_000_000, 250_000],
                      "frequency": [[10_000, 0], [0, 10_000]]}}
    said = plo_spots.action_frequencies({"range": json.dumps(held).encode()}, "nlhe")
    assert said == pytest.approx({"X": 0.8, "R4.5": 0.2})
    # A range nobody holds says nothing.
    empty = {"range": {"actions": ["X"], "weight": [0, 0], "frequency": [[10_000, 10_000]]}}
    assert plo_spots.action_frequencies({"range": json.dumps(empty).encode()}, "nlhe") == {}


@pytest.mark.parametrize("docs", [{}, {"solutions-200": b"not json"}, {"solutions-200": b"[]"},
                                  {"solutions-200": b'{"action_solutions": 7}'}])
def test_documents_that_do_not_say_are_no_frequencies(docs):
    assert plo_spots.action_frequencies(docs, "plo") == {}
    assert plo_spots.action_frequencies(docs, "nlhe") == {}


def _flop(engine, game="plo"):
    """The toy flop as a walk returns it, read through the fake engine."""
    artifact = os.path.abspath(__file__)  # the fake asks only that its artifact exists

    def batch(asks):
        return [engine.spot(artifact, response, limit=limit, weight_from=weight, flop_actions=where.flop)
                for response, where, limit, weight in asks]
    return plo_spots.walk_street(batch, Spot(), packed=True, game=game,
                                 ranges=plo_spots.ALL_RANGES if game == "nlhe" else 0)


@pytest.mark.parametrize("kind", ["plo", "holdem-3"])
def test_a_flops_turns_are_every_line_that_deals_one_times_every_card_most_played_first(kind):
    make, _, _, game, _ = KINDS[kind]
    engine = make()
    engine.frequencies = FREQUENCIES
    streets = plo_spots.turn_streets(_flop(engine, game), game)
    # Three lines end the flop without ending the hand, 49 cards each.
    assert len(streets) == 3 * 49 and len(CARDS) == 49
    assert list(dict.fromkeys(start.flop for start, _ in streets)) == ORDER
    assert [start for start, _ in streets] == [Spot(flop=line, turn_card=card) for line in ORDER for card in CARDS]
    # A line's share is the product of its actions' shares.
    shares = {start.flop: share for start, share in streets}
    assert shares == pytest.approx({"R10-C": 0.7 * 0.5, "X-X": 0.3 * 0.5, "X-R10-C": 0.3 * 0.5 * 0.8})
    # A card on the board is never dealt.
    assert not {start.turn_card for start, _ in streets} & set(BOARD)


def test_a_flop_that_does_not_say_how_it_is_played_keeps_the_walks_order():
    streets = plo_spots.turn_streets(_flop(flop_engine()), "plo")
    # Every action alike: check-check is one in four, bet-call one in six.
    assert list(dict.fromkeys(start.flop for start, _ in streets)) == PLO_FLOP_DEALS == ["X-X", "R10-C", "X-R10-C"]
    assert {start.flop: share for start, share in streets} == pytest.approx(
        {"X-X": 1 / 4, "R10-C": 1 / 6, "X-R10-C": 1 / 12})


def test_lines_played_equally_often_keep_the_walks_order_and_an_unplayed_line_comes_last():
    engine = flop_engine()
    engine.frequencies = {**FREQUENCIES, "": {"X": 1.0, "R10": 0.0}, "X": {"X": 0.0, "R10": 1.0},
                          "X-R10": {"F": 0.0, "C": 1.0, "R40": 0.0}}
    streets = plo_spots.turn_streets(_flop(engine), "plo")
    assert list(dict.fromkeys(start.flop for start, _ in streets)) == ["X-R10-C", "X-X", "R10-C"]
    assert len(streets) == 3 * 49  # a line never played is still a street somebody can open


def test_a_solve_that_is_not_a_flop_has_no_turns_to_list():
    tree = b'{"next_actions":{"available_actions":[],"game":{"board":"AhKd7c4s","current_street":{"type":"TURN"}}}}'
    with pytest.raises(plo_spots.SpotWalkError, match="does not start on a flop"):
        plo_spots.turn_streets({"": {"next-actions": tree}})
    with pytest.raises(plo_spots.SpotWalkError, match="no tree document"):
        plo_spots.turn_streets({})


# ----------------------------------------------- the turns a job publishes

@pytest.mark.parametrize("kind", list(KINDS))
def test_a_flop_publishes_its_most_played_turns_once_it_is_done_and_leaves_the_rest(tmp_path, kind):
    worker, fs = _worker(tmp_path, kind=kind, turn_prepublish_streets=52, turn_prepublish_readers=1)
    done_after = []
    report = worker.api.report

    def noting(job_id, status=None, **kw):
        if status == "Done":
            done_after.append(len(fs.uploads))
        return report(job_id, status=status, **kw)

    worker.api.report = noting
    worker.process_job(_job(fs, kind))
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"], worker.api.reports[-1]

    # The first 52 in order: every card of the most played line, three of the next.
    assert _turns_up(fs) == _in_order(52)
    assert _in_order(52)[-1] == _turn_path("X-X", CARDS[2])
    # ... and the others are not there: read when somebody deals their card.
    for path in _in_order()[52:]:
        assert path not in fs.files
    assert not [p for p in fs.files if p.endswith("block.json")]
    # The flop, its artifact and solve.json went up first and the job was
    # Done before any turn: its owner opens the flop while the turns go up.
    before = [p for p in fs.uploads[:done_after[0]] if p.startswith(_base())]
    assert before == [f"{_base()}/streets/_root.zip", f"{_base()}/artifact.hta", f"{_base()}/solve.json"]
    assert not set(_turns_up(fs)) & set(fs.uploads[:done_after[0]])
    # A turn street's file is its decisions, as a requested one's is.
    game = KINDS[kind][3]
    names = ("next-actions", "players", "range") if game == "nlhe" else DOCUMENTS
    assert list(plo_spots.unpack_street(fs.files[_turn_path("R10-C", CARDS[0])])) == [
        f"{line or '_root'}/{name}.json.gz" for line in PLO_TURN_LINES for name in names]
    # solve.json is the flop's, as it was: what is up beyond it is the files'.
    record = fs.json(f"{_base()}/solve.json")
    assert record["documents"]["on_demand"] is True and len(record["documents"]["lines"]) == 6


def test_by_default_every_turn_of_a_small_flop_goes_up(tmp_path):
    worker, fs = _solved(tmp_path)
    assert worker.settings.turn_prepublish_streets == TURN_PREPUBLISH_STREETS >= 441
    assert worker.settings.turn_prepublish_seconds == TURN_PREPUBLISH_SECONDS > 0
    assert sorted(_turns_up(fs)) == sorted(_in_order()) and len(_turns_up(fs)) == 147
    # Each of them once.
    assert len(set(_turns_up(fs))) == 147


@pytest.mark.parametrize("budget", [dict(turn_prepublish_streets=0), dict(turn_prepublish_seconds=0.0)])
def test_a_budget_of_nothing_publishes_exactly_what_a_flop_always_did(tmp_path, budget):
    worker, fs = _solved(tmp_path, **budget)
    assert [p for p in fs.uploads if p.startswith(_base())] == [
        f"{_base()}/streets/_root.zip", f"{_base()}/artifact.hta", f"{_base()}/solve.json"]
    # ... and those are the bytes a worker that publishes its turns puts up
    # for the same flop: the budget decides what is added, never what is there.
    other, other_fs = _solved(tmp_path / "ahead")
    for path in (f"{_base()}/streets/_root.zip", f"{_base()}/artifact.hta"):
        assert other_fs.files[path] == fs.files[path]
    ahead, plain = other_fs.json(f"{_base()}/solve.json"), fs.json(f"{_base()}/solve.json")
    assert {k: v for k, v in ahead.items() if k != "solved_utc"} == {k: v for k, v in plain.items() if k != "solved_utc"}
    assert worker.settings.prepublishes_turns() is False and worker._turn_plans == {}


def test_a_solve_laid_out_a_document_a_blob_publishes_no_turn_ahead(tmp_path):
    """An API that has not said it reads street files gets the older layout,
    where a street is dozens of uploads: its turns stay on demand."""
    for layout in (plo_spots.LAYOUT, None):
        worker, fs = _solved(tmp_path / str(layout), layout=layout)
        assert fs.json(f"{_base()}/solve.json")["layout"] == plo_spots.LAYOUT
        assert not [p for p in fs.files if "/_flop/" in p and p.count("/") > 5]
        assert not [p for p in fs.files if p.endswith(".zip")] and worker._turn_plans == {}


def test_a_job_that_fails_publishes_no_turn_and_keeps_no_plan(tmp_path):
    worker, fs = _worker(tmp_path)

    def refuse(*_a, **_k):
        raise OSError("the registry could not be written")

    # After the flop is up and its turns are listed, the job still fails.
    worker.registry.touch = refuse
    worker.process_job(_job(fs))
    assert worker.api.statuses()[-1] == "Failed"
    assert _turns_up(fs) == [] and worker._turn_plans == {}


# ------------------------------------------------- the same street, the same bytes

@pytest.mark.parametrize("kind", list(KINDS))
def test_a_turn_published_ahead_is_the_turn_a_request_publishes_byte_for_byte(tmp_path, kind):
    make, _, _, game, message_kind = KINDS[kind]

    def engine():
        made = make()
        made.has_range = True
        return made

    ahead, ahead_fs = _solved(tmp_path / "ahead", kind=kind, engine=engine(), plo_range_decisions=2)
    asked = [("R10-C", CARDS[0]), ("X-X", CARDS[7]), ("X-R10-C", CARDS[48])]
    queue = FakeQueue([_message(message_kind, flop_actions=line, turn_card=card) for line, card in asked])
    served, served_fs = _solved(tmp_path / "asked", kind=kind, engine=engine(), queue=queue,
                                plo_range_decisions=2, turn_prepublish_streets=0)
    while served.drain_node_requests_once():
        pass
    assert len(queue.deleted) == len(asked)

    def published_under(fs, line, card):
        start = Spot(flop=line, turn_card=card)
        prefix = f"{_base()}/spots/{plo_spots.key_of(start)[:-len('/_root')]}/"
        return {p: fs.files[p] for p in fs.files
                if p == plo_spots.street_path(JOB_ID, start) or p.startswith(prefix)}

    for line, card in asked:
        requested = published_under(served_fs, line, card)
        assert requested and published_under(ahead_fs, line, card) == requested, (line, card)
        ranges = [p for p in requested if p.endswith("/range.json.gz")]
        # A Pot-Limit Omaha street's whole ranges are blobs beside its file,
        # the first two decisions' here; a hold'em street's are inside it.
        assert len(ranges) == (0 if game == "nlhe" else 2)
    # Nothing was refused on either side.
    assert not [p for p in list(ahead_fs.files) + list(served_fs.files) if p.endswith("block.json")]


def test_whole_ranges_go_up_before_the_street_they_belong_to(tmp_path):
    engine = flop_engine()
    engine.has_range = True
    worker, fs = _solved(tmp_path, engine=engine, turn_prepublish_streets=2, turn_prepublish_readers=1,
                         plo_range_decisions=3)
    after = fs.uploads[fs.uploads.index(f"{_base()}/solve.json") + 1:]
    first, second = (Spot(flop="R10-C", turn_card=card) for card in CARDS[:2])

    def ranges(start):
        return sorted(plo_spots.spot_path(JOB_ID, plo_spots.key_of(Spot(flop=start.flop, turn_card=start.turn_card,
                                                                         turn=line)), "range")
                      for line in PLO_TURN_LINES[:3])

    # Street by street: its three ranges, then the file that says it is up.
    assert sorted(after[:3]) == ranges(first) and after[3] == plo_spots.street_path(JOB_ID, first)
    assert sorted(after[4:7]) == ranges(second) and after[7] == plo_spots.street_path(JOB_ID, second)
    assert len(after) == 8


def test_without_whole_ranges_a_pot_limit_omaha_turn_is_its_file_alone(tmp_path):
    engine = flop_engine()
    engine.has_range = True
    worker, fs = _solved(tmp_path, engine=engine, turn_prepublish_ranges=False, turn_prepublish_streets=3)
    after = fs.uploads[fs.uploads.index(f"{_base()}/solve.json") + 1:]
    assert sorted(after) == sorted(_in_order(3))
    # The flop keeps its own (a setting of the turns published ahead, no more),
    # and so does a turn that is asked for.
    assert plo_spots.spot_path(JOB_ID, "", "range") in fs.files
    worker.queue = FakeQueue([_message(flop_actions="X-R10-C", turn_card="2h")])
    assert worker.drain_node_requests_once() is True
    asked = plo_spots.key_of(Spot(flop="X-R10-C", turn_card="2h"))
    assert plo_spots.spot_path(JOB_ID, asked, "range") in fs.files
    assert not [d for d in worker.engine.streets[1:4] if "range" in d["documents"]]


def test_a_holdem_turn_has_its_ranges_whatever_the_setting(tmp_path):
    worker, fs = _solved(tmp_path, kind="holdem-3", turn_prepublish_ranges=False, turn_prepublish_streets=1)
    members = plo_spots.unpack_street(fs.files[_in_order(1)[0]])
    assert [m for m in members if m.endswith("/range.json.gz")] == [
        f"{line or '_root'}/range.json.gz" for line in PLO_TURN_LINES]


# ----------------------------------------------------------- where it stops

def test_the_seconds_budget_stops_it_and_what_is_left_is_read_when_dealt(tmp_path):
    worker, fs = _worker(tmp_path, turn_prepublish_seconds=3.0, turn_prepublish_readers=1,
                         queue=FakeQueue())
    ticks = iter(range(10_000))
    worker._monotonic = lambda: float(next(ticks))  # a second every time the clock is read
    worker.process_job(_job(fs))
    assert worker.api.statuses()[-1] == "Done"
    # The clock is read once to set the deadline (0 + 3) and once before each
    # street: 1 and 2 are inside it, 3 is not, and nothing is asked after.
    assert _turns_up(fs) == _in_order(2)
    # A turn it did not reach is still published when its card is dealt.
    left = Spot(flop="X-R10-C", turn_card="2h")
    worker.queue.messages.append(_message(flop_actions=left.flop, turn_card=left.turn_card))
    assert worker.drain_node_requests_once() is True
    assert plo_spots.is_street_file(fs.files[plo_spots.street_path(JOB_ID, left)])


def test_what_it_did_is_what_it_says(tmp_path):
    engine = flop_engine()
    engine.has_range = True
    worker, fs = _worker(tmp_path, engine=engine, turn_prepublish_streets=10, turn_prepublish_readers=2)
    worker.process_job(_job(fs))
    plan = worker._plan_turns(JOB_ID, _flop(engine), game="plo", board="".join(BOARD), own_board=BOARD,
                              layout=STREETS)
    assert plan is not None and len(plan.streets) == 147
    done = worker._prepublish_turns(worker._turn_plans.pop(JOB_ID))
    # A second pass over the same plan finds its ten up and reads nothing.
    assert done["turns"] == 147 and done["budget"] == 10
    assert (done["published"], done["already_up"], done["unread"], done["stopped"]) == (0, 10, 0, None)
    assert done["readers"] == 2 and done["ranges"] is True
    assert len(_turns_up(fs)) == 10


def test_a_turn_the_engine_cannot_read_is_skipped_and_never_refused(tmp_path):
    engine = flop_engine()
    bad = f"{PLO_FLOP_BOARD} {CARDS[1]}"

    def gate(flop, turn, board):
        if board == bad:
            raise JobFailed("engine spot failed on the street (exit 1): a bucket map is unreadable")

    engine.street_gate = gate
    worker, fs = _solved(tmp_path, engine=engine, turn_prepublish_streets=4, turn_prepublish_readers=1)
    assert _turns_up(fs) == [p for p in _in_order(4) if not p.endswith(f"/{CARDS[1]}.zip")]
    # No block.json says the street cannot be published: prepublishing never
    # answers for a street, so the reader who deals that card is the one who asks.
    assert not [p for p in fs.files if p.endswith("block.json")]
    engine.street_gate = None
    worker.queue = FakeQueue([_message(flop_actions="R10-C", turn_card=CARDS[1])])
    assert worker.drain_node_requests_once() is True
    assert plo_spots.is_street_file(fs.files[_turn_path("R10-C", CARDS[1])])


def test_streets_that_fail_one_after_another_end_the_run(tmp_path):
    engine = flop_engine()
    asked = []

    def gate(flop, turn, board):
        if len(board.split()) == 4:
            asked.append(board)
            raise JobFailed("engine spot did not run")

    engine.street_gate = gate
    worker, fs = _solved(tmp_path, engine=engine, turn_prepublish_readers=1)
    # Three were tried, not a hundred and forty-seven, and none was refused.
    assert len(asked) == TURN_PREPUBLISH_MAX_FAILURES == 3
    assert _turns_up(fs) == [] and not [p for p in fs.files if p.endswith("block.json")]


def test_an_upload_that_fails_ends_the_run_and_the_job_stays_done(tmp_path):
    worker, fs = _worker(tmp_path, turn_prepublish_readers=1)
    real = fs.get_file_client
    third = _in_order(3)[-1]

    def flaky(path):
        client = real(path)
        if path == third:
            client.upload_data = lambda *a, **k: (_ for _ in ()).throw(OSError("503 from storage"))
        return client

    fs.get_file_client = flaky
    worker.process_job(_job(fs))
    assert worker.api.statuses() == ["Solving", "Extracting", "Uploading", "Done"]
    assert _turns_up(fs) == _in_order(2) and third not in fs.files
    # The street that did not go up is not remembered as up: it is published
    # when it is asked for.
    fs.get_file_client = real
    worker.queue = FakeQueue([_message(flop_actions="R10-C", turn_card=CARDS[2])])
    assert worker.drain_node_requests_once() is True
    assert plo_spots.is_street_file(fs.files[third])


def test_a_drain_ends_the_run_between_two_streets(tmp_path):
    engine = flop_engine()
    worker, fs = _worker(tmp_path, engine=engine, turn_prepublish_readers=1)

    def gate(flop, turn, board):
        if board == f"{PLO_FLOP_BOARD} {CARDS[1]}":
            open(worker.settings.drain_file, "w").close()

    engine.street_gate = gate
    worker.process_job(_job(fs))
    assert worker.api.statuses()[-1] == "Done"
    assert _turns_up(fs) == _in_order(2)


def test_an_artifact_that_is_not_held_leaves_every_turn_on_demand(tmp_path):
    worker, fs = _worker(tmp_path)
    worker.process_job(_job(fs))
    plan = worker._plan_turns(JOB_ID, _flop(worker.engine), game="plo", board="".join(BOARD), own_board=BOARD,
                              layout=STREETS)
    worker._turn_plans.clear()
    os.remove(worker.registry.lookup("plo", JOB_ID, "".join(BOARD)))
    uploads = len(fs.uploads)
    done = worker._prepublish_turns(plan)
    assert done["published"] == 0 and "not held" in done["stopped"] and len(fs.uploads) == uploads


def test_the_readers_are_pinned_to_the_slots_cores_and_leave_a_fifth_of_them_free(tmp_path):
    settings = _settings(tmp_path, solve_slots=2, slot_affinity=[list(range(0, 20)), list(range(20, 40))])
    # A reader to every five of the slot's threads: four on a slot of twenty.
    assert settings.turn_readers_for_slot(1) == 4
    assert _settings(tmp_path, threads=16).turn_readers_for_slot(0) == 3
    assert _settings(tmp_path, threads=4).turn_readers_for_slot(0) == 1
    assert _settings(tmp_path, threads=4, turn_prepublish_readers=3).turn_readers_for_slot(0) == 3

    # Each on a share of the slot that leaves one thread in five to nobody:
    # four readers on four threads each, sixteen of the twenty. With all
    # twenty taken, whatever the machine does on the readers' behalf pinned
    # to nothing (the virus scanner, most of all) ran on the OTHER slot's
    # cores, and a solve there lost a fifth of its deal rate; with four
    # free it lost about two percent (measured 2026-12-26).
    assert settings.turn_reader_threads_for_slot(1) == 4
    assert _settings(tmp_path, threads=16).turn_reader_threads_for_slot(0) == 4      # 13 among 3
    assert _settings(tmp_path, threads=4).turn_reader_threads_for_slot(0) == 3       # 3 for the one
    assert _settings(tmp_path, threads=20, turn_prepublish_readers=6).turn_reader_threads_for_slot(0) == 2
    assert _settings(tmp_path, threads=20, turn_prepublish_readers=2).turn_reader_threads_for_slot(0) == 8
    # Never fewer than one, however many readers were asked for.
    assert _settings(tmp_path, threads=4, turn_prepublish_readers=3).turn_reader_threads_for_slot(0) == 1
    assert _settings(tmp_path, threads=1).turn_reader_threads_for_slot(0) == 1

    worker, fs = _worker(tmp_path, solve_slots=2, slot_affinity=[list(range(0, 10)), list(range(10, 20))],
                         turn_prepublish_streets=2)
    worker.process_job(_job(fs), slot=1)
    flop, *turns = worker.engine.streets
    # The flop is read inside the job, as it always was; the turns after it
    # run on the slot's own cores, two readers on four threads each of ten.
    assert "affinity" not in flop and flop["threads"] == worker.settings.spot_workers
    assert len(turns) == 2
    assert all(read["affinity"] == list(range(10, 20)) and read["threads"] == 4 for read in turns)
    assert worker.settings.spot_workers != 4

    # A street asked for off the queue keeps HT_SPOT_WORKERS and no pin.
    reads = len(worker.engine.streets)
    worker.queue = FakeQueue([_message(flop_actions="X-R10-C", turn_card="2h")])
    assert worker.drain_node_requests_once() is True
    assert len(worker.engine.streets) == reads + 1
    asked = worker.engine.streets[-1]
    assert "affinity" not in asked and asked["threads"] == worker.settings.spot_workers


def test_the_workers_own_threads_stay_on_the_slots_cores_too(tmp_path, monkeypatch):
    """Pinning the engine leaves this process's own share of the work loose:
    it gzips what the engine wrote, on threads that start with the whole
    machine to run on. So every thread a turn published ahead is read on -
    the readers, and the gzip threads under them - is pinned to the slot,
    from inside the thread."""
    import ht_solve_watcher

    pinned = []
    monkeypatch.setattr(ht_solve_watcher, "pin_current_thread",
                        lambda cpus: pinned.append((threading.current_thread().name, cpus)) or True)
    engine = flop_engine()
    engine.has_range = True
    worker, fs = _worker(tmp_path, engine=engine, solve_slots=2,
                         slot_affinity=[list(range(0, 10)), list(range(10, 20))],
                         turn_prepublish_streets=2, turn_prepublish_readers=2)
    worker.process_job(_job(fs), slot=1)
    assert len(_turns_up(fs)) == 2
    # Only the slot's cores, on the readers' threads and on the gzip threads
    # each street starts; the flop read inside the job pinned nothing.
    assert pinned and {cpus and tuple(cpus) for _, cpus in pinned} == {tuple(range(10, 20))}
    readers = [name for name, _ in pinned if name.startswith("turns")]
    gzips = [name for name, _ in pinned if not name.startswith("turns")]
    assert 1 <= len(readers) <= 2 and len(gzips) >= 2

    # A street asked for off the queue is read as it always was, unpinned.
    pinned.clear()
    worker.queue = FakeQueue([_message(flop_actions="X-R10-C", turn_card="2h")])
    assert worker.drain_node_requests_once() is True
    assert pinned == []

    # And a slot with no cores of its own pins nothing at all.
    loose, loose_fs = _worker(tmp_path / "loose", turn_prepublish_streets=1)
    loose.process_job(_job(loose_fs))
    assert len(_turns_up(loose_fs)) == 1 and all(cpus is None for _, cpus in pinned)


def test_a_streets_whole_ranges_go_up_together_not_eight_at_a_time(tmp_path):
    """A street's ranges go up before its file, and they used to go
    HT_UPLOAD_WORKERS at a time: three waits for a street of nine decisions.
    They go together now, whatever that setting is."""
    engine = flop_engine()
    engine.has_range = True
    queue = FakeQueue([_message(flop_actions="X-X", turn_card="2h")])
    worker, fs = _solved(tmp_path, engine=engine, queue=queue, turn_prepublish_streets=0, upload_workers=1)
    assert worker._street_uploads({str(n): {} for n in range(6)}) == 6
    assert worker._street_uploads({"": {}}) == 1
    many = Worker(fs=FakeFs(), api=FakeApi(), engine=flop_engine(),
                  registry=ArtifactRegistry(str(tmp_path / "a2"), max_gb=1, ext=".hta"),
                  settings=_settings(tmp_path / "s2"))
    assert many._street_uploads({str(n): {} for n in range(3)}) == 8      # never fewer than the setting
    assert many._street_uploads({str(n): {} for n in range(12)}) == 12
    assert many._street_uploads({str(n): {} for n in range(400)}) == 32   # nor without limit

    # Six range uploads have to be in flight at once for any to finish.
    together = threading.Barrier(len(PLO_TURN_LINES), timeout=10)
    real = fs.get_file_client

    def waiting(path):
        client = real(path)
        if path.endswith("/range.json.gz") and "/_flop/X-X/2h/" in path:
            put = client.upload_data

            def upload(data, **kw):
                together.wait()
                return put(data, **kw)
            client.upload_data = upload
        return client

    fs.get_file_client = waiting
    assert worker.drain_node_requests_once() is True
    assert len(queue.deleted) == 1 and not together.broken
    assert plo_spots.is_street_file(fs.files[_turn_path("X-X", "2h")])


# ------------------------------------ a street asked for while it goes up ahead

def _held_open(engine, board):
    """Hold the read of one street open: (reached, release)."""
    reached, release = threading.Event(), threading.Event()

    def gate(flop, turn, asked):
        if asked == board:
            reached.set()
            assert release.wait(10), "the test never released the read"

    engine.street_gate = gate
    return reached, release


def test_a_street_asked_for_while_it_is_being_published_ahead_goes_up_once(tmp_path):
    engine = flop_engine()
    engine.has_range = True
    second = Spot(flop="R10-C", turn_card=CARDS[1])
    reached, release = _held_open(engine, f"{PLO_FLOP_BOARD} {second.turn_card}")
    queue = FakeQueue()
    worker, fs = _worker(tmp_path, engine=engine, queue=queue, turn_prepublish_streets=3,
                         turn_prepublish_readers=1)
    job = threading.Thread(target=worker.process_job, args=(_job(fs),))
    job.start()
    assert reached.wait(10)
    # The job is Done and its second turn is being read. Somebody deals that card.
    assert worker.api.statuses()[-1] == "Done"
    queue.messages.append(_message(flop_actions=second.flop, turn_card=second.turn_card))
    served = []
    request = threading.Thread(target=lambda: served.append(worker.drain_node_requests_once()))
    request.start()
    request.join(0.3)
    # It waits for that one street rather than reading it a second time ...
    assert request.is_alive() and plo_spots.street_path(JOB_ID, second) not in fs.files
    release.set()
    request.join(10)
    job.join(10)
    assert not request.is_alive() and not job.is_alive() and served == [True]
    # ... and finds it up: published once, its ranges once, the message done with.
    path = plo_spots.street_path(JOB_ID, second)
    assert fs.uploads.count(path) == 1 and plo_spots.is_street_file(fs.files[path])
    ranges = [p for p in fs.uploads if p.startswith(f"{_base()}/spots/_flop/R10-C/{second.turn_card}/")]
    assert len(ranges) == len(set(ranges)) == len(PLO_TURN_LINES)
    assert [s["board"] for s in engine.streets].count(f"{PLO_FLOP_BOARD} {second.turn_card}") == 1
    assert len(queue.deleted) == 1
    assert not [p for p in fs.files if p.endswith("block.json")]
    assert _turns_up(fs) == _in_order(3)
    assert len(worker._street_locks) == 0


def test_a_street_asked_for_first_is_served_at_once_and_skipped_when_its_turn_comes(tmp_path):
    engine = flop_engine()
    first = Spot(flop="R10-C", turn_card=CARDS[0])
    reached, release = _held_open(engine, f"{PLO_FLOP_BOARD} {first.turn_card}")
    queue = FakeQueue()
    worker, fs = _worker(tmp_path, engine=engine, queue=queue, turn_prepublish_streets=3,
                         turn_prepublish_readers=1)
    job = threading.Thread(target=worker.process_job, args=(_job(fs),))
    job.start()
    assert reached.wait(10)
    # While the first turn is being read, somebody deals the third one's card.
    third = Spot(flop="R10-C", turn_card=CARDS[2])
    queue.messages.append(_message(flop_actions=third.flop, turn_card=third.turn_card))
    assert worker.drain_node_requests_once() is True
    # Served without waiting for the turns ahead of it.
    assert plo_spots.is_street_file(fs.files[plo_spots.street_path(JOB_ID, third)])
    assert plo_spots.street_path(JOB_ID, first) not in fs.files
    release.set()
    job.join(10)
    assert not job.is_alive()
    assert sorted(_turns_up(fs)) == sorted(_in_order(3))
    assert all(fs.uploads.count(path) == 1 for path in _in_order(3))
    assert [s["board"] for s in engine.streets].count(f"{PLO_FLOP_BOARD} {third.turn_card}") == 1


def test_a_street_this_worker_put_up_is_not_looked_up_in_storage_again(tmp_path):
    worker, fs = _solved(tmp_path, turn_prepublish_streets=1)
    opened = []
    real = fs.get_file_client
    fs.get_file_client = lambda path: opened.append(path) or real(path)
    worker.queue = FakeQueue([_message(flop_actions="R10-C", turn_card=CARDS[0])])
    assert worker.drain_node_requests_once() is True
    assert opened == [] and len(worker.queue.deleted) == 1


def test_a_streets_lock_is_kept_only_while_somebody_holds_it():
    locks = _HeldLocks()
    order = []

    def second():
        with locks.hold("a"):
            order.append("second")

    with locks.hold("a"):
        assert len(locks) == 1
        waiting = threading.Thread(target=second)
        waiting.start()
        waiting.join(0.2)
        assert waiting.is_alive() and order == []
        with locks.hold("b"):
            assert len(locks) == 2
        assert len(locks) == 1
        order.append("first")
    waiting.join(5)
    assert order == ["first", "second"]
    # Nobody holds or waits for either: nothing is kept.
    assert len(locks) == 0


# --------------------------------------------------------- the request pool

def _two_solves(tmp_path, **kw):
    """Two flop solves published by one worker, no turns ahead: (worker, fs, ids)."""
    engine = flop_engine()
    worker, fs = _worker(tmp_path, engine=engine, queue=FakeQueue(), turn_prepublish_streets=0, **kw)
    ids = [JOB_ID, "0f9e8d7c-6b5a-4c3d-9e2f-1a0b9c8d7e6f"]
    for job_id in ids:
        worker.process_job({**_job(fs), "id": job_id})
    assert worker.api.statuses().count("Done") == 2
    return worker, fs, ids


def test_requests_are_served_side_by_side(tmp_path):
    """One thread took requests one at a time, so a street waited behind
    whatever was being read. Two are served at once now: a street of another
    solve goes up while the first one's read is held open."""
    worker, fs, (one, two) = _two_solves(tmp_path, noderequest_poll_secs=0.01)
    assert worker.settings.noderequest_workers == NODEREQ_WORKERS >= 2
    engine = worker.engine
    reached, release = _held_open(engine, f"{PLO_FLOP_BOARD} 2h")
    held = json.dumps({"kind": "plo", "job_id": one, "flop_actions": "X-X", "turn_card": "2h"})
    free = json.dumps({"kind": "plo", "job_id": two, "flop_actions": "X-X", "turn_card": "3d"})
    worker.queue.messages += [FakeMessage(held), FakeMessage(free)]
    loop = threading.Thread(target=worker.node_request_loop, daemon=True)
    loop.start()
    try:
        assert reached.wait(10)
        second = plo_spots.street_path(two, Spot(flop="X-X", turn_card="3d"))
        deadline = time.monotonic() + 10
        while second not in fs.files and time.monotonic() < deadline:
            time.sleep(0.01)
        assert second in fs.files
        assert plo_spots.street_path(one, Spot(flop="X-X", turn_card="2h")) not in fs.files
    finally:
        release.set()
        worker._stop.set()
        loop.join(10)
    # A drain waits for the request in flight: the loop is gone, the street is up.
    assert not loop.is_alive()
    assert plo_spots.is_street_file(fs.files[plo_spots.street_path(one, Spot(flop="X-X", turn_card="2h"))])
    assert len(worker.queue.deleted) == 2


def test_no_more_are_received_than_there_are_servers(tmp_path):
    worker, fs, (one, _) = _two_solves(tmp_path, noderequest_workers=1, noderequest_poll_secs=0.01)
    reached, release = _held_open(worker.engine, f"{PLO_FLOP_BOARD} 2h")
    worker.queue.messages += [
        FakeMessage(json.dumps({"kind": "plo", "job_id": one, "flop_actions": "X-X", "turn_card": card}))
        for card in ("2h", "3d", "4s")]
    loop = threading.Thread(target=worker.node_request_loop, daemon=True)
    loop.start()
    try:
        assert reached.wait(10)
        time.sleep(0.3)
        # The one server is busy: the other two messages are still on the
        # queue, visible to any worker, not held hidden here.
        assert len(worker.queue.messages) == 2
    finally:
        release.set()
        deadline = time.monotonic() + 10
        while len(worker.queue.deleted) < 3 and time.monotonic() < deadline:
            time.sleep(0.01)
        worker._stop.set()
        loop.join(10)
    assert len(worker.queue.deleted) == 3 and not loop.is_alive()


def test_an_empty_queue_is_asked_again_after_the_poll_setting(tmp_path):
    waits = []
    settings = _settings(tmp_path, noderequest_poll_secs=0.125)
    worker = Worker(fs=FakeFs(), api=FakeApi(), engine=flop_engine(),
                    registry=ArtifactRegistry(settings.artifact_dir, max_gb=1, ext=".hta"),
                    settings=settings, queue=FakeQueue())

    def wait(seconds):
        waits.append(seconds)
        if len(waits) == 3:
            worker._stop.set()

    worker._wait = wait
    worker.node_request_loop()
    assert waits == [0.125] * 3
    assert _settings(tmp_path).noderequest_poll_secs == NODEREQ_POLL_SECS <= 0.5


def test_two_requests_for_one_holdem_board_are_served_one_at_a_time(tmp_path):
    """A heads-up hold'em river request may have to bring its board's
    artifact back with a solve. Two for one board must not each decide that,
    so a board's requests still take turns; another board does not wait."""
    worker, _ = _worker(tmp_path, queue=FakeQueue())
    entered, release = [], threading.Event()
    first_in, other_in = threading.Event(), threading.Event()

    def serve(req):
        entered.append((req["board"], req["node_id"]))
        (other_in if req["board"] == "8d4c2c" else first_in).set()
        assert release.wait(10)

    worker._serve_node_request = serve
    req = {"stacks": "s", "node_name": "n", "board": "AhKd7c"}
    first = threading.Thread(target=worker.handle_node_request, args=({**req, "node_id": "r:0:c:c:2h"},))
    second = threading.Thread(target=worker.handle_node_request, args=({**req, "node_id": "r:0:c:c:3d"},))
    other = threading.Thread(target=worker.handle_node_request,
                             args=({**req, "board": "8d4c2c", "node_id": "r:0:c:c:2h"},))
    first.start()
    assert first_in.wait(10)
    second.start()
    other.start()
    assert other_in.wait(10)
    second.join(0.2)
    # The other board is being served beside the first; the same board waits.
    assert second.is_alive() and ("AhKd7c", "r:0:c:c:3d") not in entered
    release.set()
    for thread in (first, second, other):
        thread.join(10)
        assert not thread.is_alive()
    assert sorted(entered) == [("8d4c2c", "r:0:c:c:2h"), ("AhKd7c", "r:0:c:c:2h"), ("AhKd7c", "r:0:c:c:3d")]


# ----------------------------------------------------------- the settings

def test_the_settings_come_from_the_environment():
    env = {"HT_TURN_PREPUBLISH_STREETS": "120", "HT_TURN_PREPUBLISH_SECONDS": "45.5",
           "HT_TURN_PREPUBLISH_RANGES": "0", "HT_TURN_PREPUBLISH_READERS": "3",
           "HT_NODEREQ_WORKERS": "6", "HT_NODEREQ_POLL_SECS": "0.5"}
    settings = Settings.from_env(env)
    assert (settings.turn_prepublish_streets, settings.turn_prepublish_seconds) == (120, 45.5)
    assert settings.turn_prepublish_ranges is False and settings.turn_prepublish_readers == 3
    assert (settings.noderequest_workers, settings.noderequest_poll_secs) == (6, 0.5)

    plain = Settings.from_env({})
    assert (plain.turn_prepublish_streets, plain.turn_prepublish_seconds) == (
        TURN_PREPUBLISH_STREETS, TURN_PREPUBLISH_SECONDS)
    assert plain.turn_prepublish_ranges is True and plain.turn_prepublish_readers == 0
    assert (plain.noderequest_workers, plain.noderequest_poll_secs) == (NODEREQ_WORKERS, NODEREQ_POLL_SECS)
    for off in ("0", "false", "No", "OFF"):
        assert Settings.from_env({"HT_TURN_PREPUBLISH_RANGES": off}).turn_prepublish_ranges is False
    for on in ("1", "true", "yes"):
        assert Settings.from_env({"HT_TURN_PREPUBLISH_RANGES": on}).turn_prepublish_ranges is True
    # Nothing below zero, and never no server and no sleep at all.
    low = Settings.from_env({"HT_TURN_PREPUBLISH_STREETS": "-5", "HT_TURN_PREPUBLISH_SECONDS": "-1",
                             "HT_NODEREQ_WORKERS": "0", "HT_NODEREQ_POLL_SECS": "0"})
    assert (low.turn_prepublish_streets, low.turn_prepublish_seconds) == (0, 0.0)
    assert low.noderequest_workers == 1 and low.noderequest_poll_secs == 0.05


def test_the_report_says_what_is_up_when_a_flop_is_solved(tmp_path):
    report = capabilities_report(_settings(tmp_path, turn_prepublish_streets=250, turn_prepublish_seconds=90.0,
                                           turn_prepublish_ranges=False), None)
    assert report["pipeline"]["solve"]["turns_at_solve"] == {
        "max_streets": 250, "max_seconds": 90.0, "whole_ranges": False}
    # A budget of nothing is said as nothing, whichever of the two is zero.
    for off in (dict(turn_prepublish_streets=0), dict(turn_prepublish_seconds=0.0)):
        said = capabilities_report(_settings(tmp_path, **off), None)["pipeline"]["solve"]["turns_at_solve"]
        assert (said["max_streets"], said["max_seconds"]) == (0, 0.0)
    # Additive: the table's schema did not move for it.
    assert report["pipeline"]["schema"] == 1


# ------------------------------------------------------ with a real engine

REAL = {
    "plo": (test_plo_flop.REAL_TREE, PLO_FLOP_BLOB_PATH, "plo", "plo",
            dict(plo_flop_deals=2_000_000, plo_flop_max_seconds=600)),
    "holdem-3": (test_multiway.REAL_TREE, test_multiway.BLOB_PATH, "nlhe", "spots",
                 dict(multiway_deals=2_000_000, multiway_min_deals=2_000_000, multiway_max_seconds=600)),
    "plo-3": (test_plo_multiway.REAL_TREE, test_plo_multiway.BLOB_PATH, "plo", "plo",
              dict(multiway_deals=2_000_000, multiway_min_deals=2_000_000, multiway_max_seconds=600)),
}


def _real_job(fs, kind):
    tree, blob_path, _, _, _ = REAL[kind]
    seats = [p["seat"] for p in tree["players"]]
    fs.put_json(blob_path, plo_gametree_blob(
        EngineTree=tree, AlivePositions=seats, ActingPos=seats[-1],
        Seats=[{"Pos": p["seat"], "Name": p["seat"], "StackChips": p["stack"]} for p in tree["players"]]))
    return {"id": JOB_ID, "blobPath": blob_path, "attemptCount": 1}


def _real_worker(tmp_path, kind, **kw):
    settings = _settings(tmp_path, threads=4, plo_range_decisions=2, **{**REAL[kind][4], **kw})
    worker = Worker(fs=FakeFs(), api=FakeApi(), engine=EngineCli(os.environ["HT_ENGINE_EXE"]),
                    registry=ArtifactRegistry(settings.artifact_dir, max_gb=1, ext=".hta"),
                    settings=settings, queue=FakeQueue())
    published.api_reads(worker, STREETS)
    return worker, worker.fs


@pytest.mark.skipif(not os.environ.get("HT_ENGINE_EXE"), reason="needs an engine build (HT_ENGINE_EXE)")
@pytest.mark.parametrize("kind", list(REAL))
def test_a_real_flop_publishes_the_turns_inside_its_budget_and_each_is_the_turn_a_request_reads(tmp_path, kind):
    """A small real flop of each kind through the worker's own code: the turns
    inside the street budget are up as street files once the job is Done, in
    the order the solve's own flop gives them, and the ones outside it are
    not. Then the same solve again with no budget, the same turns asked for
    off the queue: every blob of them is byte for byte the one published
    ahead. (A solve is deterministic at a fixed number of deals, so the two
    jobs solve one tree.)"""
    budget = 5
    ahead, ahead_fs = _real_worker(tmp_path / "ahead", kind, turn_prepublish_streets=budget)
    ahead.process_job(_real_job(ahead_fs, kind))
    assert ahead.api.statuses()[-1] == "Done", ahead.api.reports[-1]
    game, message_kind = REAL[kind][2], REAL[kind][3]
    # The order is this module's reading of the flop the worker published.
    ordered = [start for start, _ in plo_spots.turn_streets(_published_flop(ahead_fs), game)]
    assert len(ordered) % 49 == 0 and len(ordered) > budget
    inside, outside = ordered[:budget], ordered[budget:]
    for start in inside:
        assert plo_spots.is_street_file(ahead_fs.files[plo_spots.street_path(JOB_ID, start)]), start
    for start in outside:
        assert plo_spots.street_path(JOB_ID, start) not in ahead_fs.files, start
    assert not [p for p in ahead_fs.files if p.endswith("block.json")]

    asked, asked_fs = _real_worker(tmp_path / "asked", kind, turn_prepublish_streets=0)
    asked.process_job(_real_job(asked_fs, kind))
    assert asked.api.statuses()[-1] == "Done", asked.api.reports[-1]
    assert not [p for p in asked_fs.files if "/streets/_flop/" in p]
    asked.queue.messages += [_message(message_kind, flop_actions=start.flop, turn_card=start.turn_card)
                             for start in inside]
    while asked.drain_node_requests_once():
        pass

    def turns(fs):
        """Everything published past the flop: a turn's street file, and
        the whole ranges beside it (`spots/_flop/{line}/{card}/...`; a flop
        decision's own range is `spots/_flop/{line}/range.json.gz`)."""
        found = {}
        for path in fs.files:
            rest = path[len(_base()) + 1:].split("/")
            if rest[:2] == ["streets", "_flop"] or (rest[:2] == ["spots", "_flop"] and len(rest) > 4):
                found[path] = fs.files[path]
        return found

    assert turns(asked_fs) and turns(ahead_fs) == turns(asked_fs)
    if game == "plo":
        assert len([p for p in turns(ahead_fs) if p.endswith("/range.json.gz")]) == 2 * budget
    # And the flop itself is the same flop with a budget and without one.
    assert ahead_fs.files[f"{_base()}/streets/_root.zip"] == asked_fs.files[f"{_base()}/streets/_root.zip"]


def _published_flop(fs):
    """The flop's documents out of its street file, keyed as a walk keys
    them ("" for the first decision), in the order solve.json lists them."""
    members = plo_spots.unpack_street(fs.files[f"{_base()}/streets/_root.zip"])
    out = {}
    for listed in fs.json(f"{_base()}/solve.json")["documents"]["lines"]:
        key = "" if listed == plo_spots.ROOT_LINE else listed
        line = plo_spots.street_line(plo_spots.spot_of(key)) or plo_spots.ROOT_LINE
        out[key] = {name.split("/", 1)[1][:-len(".json.gz")]: gzip.decompress(data)
                    for name, data in members.items() if name.split("/", 1)[0] == line}
    return out
