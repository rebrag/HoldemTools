"""A solved Pot-Limit Omaha tree, published one decision at a time.

A hold'em board is published as schema-4 street bundles, a whole 13x13 grid a
node. A PLO node cannot be: a full-range river is 178,365 hands a seat, so the
selecting and the aggregating happen where the artifact is, and what a browser
is sent is `engine spot`'s three small documents for the one decision it is
looking at (engine/README.md; the monorepo CLAUDE.md, "/plo").

The deployed API has no engine and no artifact. So the worker runs `engine
spot` for EVERY decision of the tree at solve time and uploads what it printed;
the API then serves a stored document where the local path runs the engine.
That is how GTO Wizard's own API reads to a client (docs/reference/
gtowizard-api/): a decision is addressed by its line and its board, and after
an action that ends a street the client picks a card, adds it to the board and
asks again - any card answers at once. A river tree is small (ten decisions
are 8 seconds and 150 KB gzipped). A tree that starts on the turn is the turn's
decisions and then, after every turn line that sees a river, that river's
decisions once for each of the 48 cards - which is how the engine's own tree
holds them, one subtree a card, so a decision published is still a decision
node of the tree. There are thousands, and minutes of `engine spot` across a
pool of processes.

Layout, under one prefix per job (the job id is the solve's id on /plo):

  plosolutions/{job_id}/solve.json
  plosolutions/{job_id}/spots/{key}/next-actions.json.gz
  plosolutions/{job_id}/spots/{key}/solutions-200.json.gz
  plosolutions/{job_id}/spots/{key}/solutions-1000.json.gz
  plosolutions/{job_id}/spots/{key}/players.json.gz
  plosolutions/{job_id}/spots/{key}/range.json.gz      (some decisions; RANGE_REQUEST)

`{key}` names the decision:

  _root                              the root, whichever street it is on
  {river line}                       a river tree's decision past its root
  _turn/{turn line}                  a turn tree's turn decision past its root
  _turn/{turn line}/{card}/_root     the river after that line and that card
  _turn/{turn line}/{card}/{river line}

A line is the action line as the documents spell it (dash-joined codes,
"X-R20") and a card is the river card ("2h"). `_root` and `_turn` start with
an underscore, which is outside the alphabet of a line, so no request can name
either by accident and a turn tree's keys cannot collide with a river tree's.

A tree that starts on the FLOP cannot be published whole: its turns and rivers
are a million decisions. Only its flop decisions are published when it is
solved; every later street is published when somebody first deals its card,
from the artifact the worker keeps (and a copy of it beside the documents, so
an evicted or a second worker reads the same file). What a flop tree has under
the turn card it dealt is laid out exactly as a turn tree is, below a prefix:

  _root                              the flop's first decision
  _flop/{flop line}                  a flop decision past it
  _flop/{flop line}/{turn card}/...  the turn tree's keys, after that line and card

A STREET is the unit published on demand: every decision of one street after
one deal, walked by `walk_street` and closed by a `block.json` beside the
street's first decision, written after its documents. A street with its
block.json up is whole; one without it is not published yet.

A flop's TURN streets need not wait to be asked for (2026-12-26): the worker
publishes them itself once the flop is solved, the same street the same way,
in the order `turn_streets` gives - the turns behind the flop lines the solve
plays most first, read off the flop's own documents - and within a budget of
its own. This module only lists them; which are published, and when, is the
worker's (ht_solve_watcher.py, `_prepublish_turns`).

That is LAYOUT 1, a document a blob, and it costs an upload a document: an
exact turn is 6,752 of them. LAYOUT 2 (2026-12-26) makes the street the unit
of storage too. Every decision is on exactly one street - the stretch of
betting between two deals - and a street is one blob:

  plosolutions/{job_id}/streets/{street}.zip

`{street}` is what the keys of the street's decisions begin with:

  _root                                        the street the tree starts on
  _turn/{turn line}/{card}                     a turn tree's river
  _flop/{flop line}/{turn card}                a flop tree's turn
  _flop/{flop line}/{turn card}/_turn/{turn line}/{river card}    and its river

and inside it each document of each decision is a member,
`{line}/{document}.json.gz`, where `{line}` is the decision's line ON THAT
STREET (`_root` for its first decision). A member is the gzipped document
layout 1 would have uploaded as a blob, byte for byte, and it is STORED, not
deflated again: the API hands a member's bytes on exactly as it hands a blob
on. The archive carries no timestamp, so the same street is the same blob.

Two things stay outside a street file. A Pot-Limit Omaha decision's whole
range is megabytes where the rest of the street is kilobytes, and most
readers never ask for it, so it stays the blob it was
(`spots/{key}/range.json.gz`); a hold'em range is the strategy document and
goes in the file. And there is no block.json: a street is up when its file
is. A street the worker could NOT publish is still answered the way it was,
with `{error}` in a block.json where the street's first decision would be,
which the API reads only when the street's file is not there.

Which layout a solve is in is its solve.json's `layout`, and a solve stays in
the one it was published in: a street read on request days later is written
the way the flop was. A new solve is published as street files only once the
API has said it reads them (the worker asks in its capabilities report); an
API from before them says nothing and gets layout 1, which this module still
writes.

A street is read in ONE engine process where the engine can (`engine spot
--street`, 2026-12-25): the engine walks the street's decisions itself, in the
order `walk_street` would, and writes the documents `engine spot --batch`
writes for the same requests, byte for byte (engine/tests/spot_street_check.hpp
holds the two to each other). An engine from before the flag is asked a tree
level at a time, a batch a slice of a level, which opens the artifact again
for every one of them: nine seconds for a Pot-Limit Omaha street of eight
decisions where the one process takes one.

The documents are the engine's bytes, gzipped and nothing else: the shape has
one definition, engine/src/io/spot.cpp. The parameters they were asked with
are the ones /plo sends (frontend/src/pages/plo/PloSolutions.tsx) and the ones
the API will serve a stored solve for (backend/Services/PloSolveStore.cs); the
three agree through tests/fixtures/plo_published.json and
plo_turn_published.json, which this module's tests write and the backend's
read.

A No-Limit Hold'em flop of THREE OR MORE seats is published the flop tree's
way, under the same prefix and the same keys (2026-12-10): the schema-4 bundles
a heads-up board is published as are keyed OOP / IP, and `engine spot` reads
any seat count. What differs is the documents a decision has (`requests_for`):
a hold'em range is 1,326 hands at most, so every decision gets its whole range
and the page builds its 13x13 grid from that; there are no top-hands
documents to ask for.

Pure apart from the `spot` callable it is handed: no Azure, no subprocess.
"""

from __future__ import annotations

import gzip
import io
import json
import re
import zipfile
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

PREFIX = "plosolutions"
#: The layouts above, as solve.json names them: a document a blob, and a
#: street a file.
LAYOUT = 1
LAYOUT_STREETS = 2
LAYOUTS: Tuple[int, ...] = (LAYOUT, LAYOUT_STREETS)
#: Where a solve's street files are kept, and what one is.
STREETS_DIR = "streets"
STREET_EXT = ".zip"
ROOT_LINE = "_root"
#: The directory a turn tree's decisions past its root are kept under.
TURN_DIR = "_turn"
#: The directory a flop tree's decisions past its root are kept under.
FLOP_DIR = "_flop"
#: Written beside a street's first decision once every decision of the street
#: is up: what says an on-demand street is whole.
BLOCK_MARKER = "block.json"
#: How many hands a strategy document lists. The page asks for the first and
#: offers the second behind "show more".
HAND_LIMITS: Tuple[int, ...] = (200, 1000)
#: Hands lighter than this are left out of a strategy document, as GTO
#: Wizard's own client asks. The range report is asked without it.
WEIGHT_FROM = 0.01
#: A tree with more decisions than this is refused before it is solved: the
#: documents are computed for every one, at up to a second each. A river
#: tree's cap, and a turn tree's - whose count already holds 48 rivers after
#: every line that deals one, so a turn with a single bet size is thousands.
MAX_DECISIONS = 400
MAX_TURN_DECISIONS = 6000
#: The most decisions ONE street of a flop tree may have: what is published
#: at once, the flop's when it is solved and a turn's or a river's when its
#: card is first dealt.
MAX_STREET_DECISIONS = 400

_CODE_RE = re.compile(r"^[A-Za-z0-9.]{1,12}$")
_LINE_RE = re.compile(r"^([A-Za-z0-9.]{1,12}(-[A-Za-z0-9.]{1,12}){0,15})?$")
_CARD_RE = re.compile(r"^[2-9TJQKA][shdc]$")
_DRY_RUN_TREE_RE = re.compile(r"tree:\s*\d+\s*nodes\s*\((\d+)\s*decision")
_DRY_RUN_CELLS_RE = re.compile(r"abstraction:\s*(\d+)\s*storage cells")
_DRY_RUN_STREETS_RE = re.compile(r"streets:\s*at most (\d+) flop, (\d+) turn, (\d+) river")
#: The games a solve is published for, as an artifact's metadata names them.
PLO = "plo"
NLHE = "nlhe"
#: Every card, in the order a turn tree's rivers are walked and listed.
DECK: Tuple[str, ...] = tuple(r + s for r in "23456789TJQKA" for s in "cdhs")

#: (document name, `engine spot --response`, --limit, --weight-from)
REQUESTS: Tuple[Tuple[str, str, Optional[int], Optional[float]], ...] = (
    ("next-actions", "next-actions", None, None),
    *((f"solutions-{n}", "plo", n, WEIGHT_FROM) for n in HAND_LIMITS),
    ("players", "players", None, None),
)

#: The whole range of the seat to act, in columns (`engine spot --response
#: range`): what /solutions/plo evaluates a typed hand search over, since a
#: published solve has no artifact left to ask. It is megabytes where the
#: other documents are kilobytes, so it is an extra with a budget: a walk
#: writes it for its first `MAX_RANGE_DECISIONS` decisions, breadth first (the
#: ones nearest the root, which are opened most), and never for a turn tree's
#: rivers, of which there are a thousand and more. A decision without one
#: still has everything else; the page then offers the hand types the range
#: report lists instead of a typed search.
RANGE_DOCUMENT = "range"
RANGE_REQUEST: Tuple[str, str, Optional[int], Optional[float]] = (RANGE_DOCUMENT, "range", None, None)
MAX_RANGE_DECISIONS = 60


#: A hold'em decision: the tree, the seats' report and the whole range, which
#: is what the page draws its grid from. No top-hands documents.
NLHE_REQUESTS: Tuple[Tuple[str, str, Optional[int], Optional[float]], ...] = (
    ("next-actions", "next-actions", None, None),
    ("players", "players", None, None),
    RANGE_REQUEST,
)
#: "Every decision", as a range budget.
ALL_RANGES = 1 << 30


def requests_for(with_range: bool, game: Optional[str] = None,
                 ) -> Tuple[Tuple[str, str, Optional[int], Optional[float]], ...]:
    """The documents one decision is asked for. A hold'em decision always has
    its whole range; a Pot-Limit Omaha one has it when the walk's budget says."""
    if game == NLHE:
        return NLHE_REQUESTS
    return REQUESTS + (RANGE_REQUEST,) if with_range else REQUESTS


def documents_of(game: Optional[str]) -> Tuple[str, ...]:
    """The names of the documents every decision of a game's solve has."""
    return tuple(name for name, _, _, _ in requests_for(False, game))


def street_documents(ranges: int, game: Optional[str] = None) -> List[Dict[str, Any]]:
    """What `engine spot --street` is asked for each decision of a street:
    `requests_for`, as that mode's documents file spells it. The whole range
    goes to the street's first `ranges` decisions (`"first"`), which is the
    budget `walk_street` spends a level at a time; a hold'em decision always
    has its range, and with no budget nobody is asked for one."""
    ranged = game == NLHE or ranges > 0
    out: List[Dict[str, Any]] = []
    for name, response, limit, weight in requests_for(ranged, game):
        document: Dict[str, Any] = {"name": name, "response": response}
        if limit is not None:
            document["limit"] = int(limit)
        if weight is not None:
            document["weight_from"] = float(weight)
        if name == RANGE_DOCUMENT and game != NLHE:
            document["first"] = int(ranges)
        out.append(document)
    return out


class _RangeBudget:
    """Which decisions of a walk get the whole-range document: eligible ones,
    in the order the walk reaches them, until the budget is spent. Asked from
    the walk's own thread, a level at a time."""

    def __init__(self, ranges: int) -> None:
        self.left = max(0, int(ranges))

    def take(self, level: List["Spot"], eligible: Callable[["Spot"], bool]) -> frozenset:
        chosen = []
        for where in level:
            if self.left <= 0:
                break
            if eligible(where):
                chosen.append(where)
                self.left -= 1
        return frozenset(chosen)


def _read_group(batch: "BatchFn", spots: List["Spot"], ranged: frozenset,
                game: Optional[str] = None) -> List[Dict[str, bytes]]:
    """One batch: every document of `spots`, {document name: bytes} a spot."""
    plan = [(where, requests_for(where in ranged, game)) for where in spots]
    asks: List[SpotAsk] = [(response, where, limit, weight)
                           for where, requests in plan for _, response, limit, weight in requests]
    printed = batch(asks)
    if len(printed) != len(asks):
        raise SpotWalkError(f"the solver answered {len(printed)} of {len(asks)} requests")
    out: List[Dict[str, bytes]] = []
    at = 0
    for _, requests in plan:
        out.append({name: printed[at + k] for k, (name, _, _, _) in enumerate(requests)})
        at += len(requests)
    return out


@dataclass(frozen=True)
class Spot:
    """Where one decision is: its line on each street the tree has, and the
    river card once a turn tree has dealt one. A river tree uses `river`
    alone; all empty is the root of any tree. A flop tree also has its flop
    line and, past the flop, the turn card it dealt (`turn_card`); `card` is
    always the river card."""
    turn: str = ""
    card: str = ""
    river: str = ""
    flop: str = ""
    turn_card: str = ""

    def describe(self) -> str:
        head = f"flop {self.flop}, turn card {self.turn_card}, " if self.turn_card else ""
        if self.card:
            return f"{head}turn {self.turn}, river card {self.card}, river {self.river or '(first to act)'}"
        if self.turn:
            return f"{head}turn {self.turn}"
        if self.turn_card:
            return f"{head}turn (first to act)"
        if self.flop:
            return f"flop {self.flop}"
        return self.river or "the root"

    def street(self) -> str:
        """The street a FLOP tree's decision here is on: what an action
        extends. (A turn or river tree's walk does not ask.)"""
        return "river" if self.card else "turn" if self.turn_card else "flop"


#: One document to ask for: (response, where, limit, weight_from).
SpotAsk = Tuple[str, Spot, Optional[int], Optional[float]]
#: spot(response, where, limit, weight_from) -> what `engine spot` printed.
SpotFn = Callable[[str, Spot, Optional[int], Optional[float]], bytes]
#: batch([ask, ...]) -> what `engine spot` printed for each, in order: one
#: process for all of them (`engine spot --batch`), the same bytes.
BatchFn = Callable[[List[SpotAsk]], List[bytes]]


#: street(start, documents, max_decisions) -> every decision of the street
#: `start` is the first decision of, in the order `walk_street` reaches them,
#: each as (the street's own line, {document name: what `engine spot`
#: printed}): one process for the whole street (`engine spot --street`), the
#: same bytes. `documents` is `street_documents`. None from an engine that has
#: no such mode; the street is then read a level at a time through a BatchFn.
StreetFn = Callable[[Spot, List[Dict[str, Any]], int], Optional[List[Tuple[str, Dict[str, bytes]]]]]


class SpotWalkError(Exception):
    """The walk met something it cannot publish; the message is the user's."""


def street_too_long(street: str, max_decisions: int) -> str:
    """What a street with more decisions than are published at once is
    refused with, whichever way it was read."""
    return (f"the {street} has more than {max_decisions} decisions, which is more than this "
            "worker publishes at once for one street; use fewer bet sizes or raises")


def solve_base(job_id: str) -> str:
    return f"{PREFIX}/{job_id}"


def key_of(where: Spot) -> str:
    """The decision's key in the layout; "" is the root."""
    if where.turn_card:
        rest = key_of(Spot(turn=where.turn, card=where.card, river=where.river))
        return f"{FLOP_DIR}/{where.flop}/{where.turn_card}/{rest or ROOT_LINE}"
    if where.flop:
        return f"{FLOP_DIR}/{where.flop}"
    if where.card:
        return f"{TURN_DIR}/{where.turn}/{where.card}/{where.river or ROOT_LINE}"
    if where.turn:
        return f"{TURN_DIR}/{where.turn}"
    return where.river


def spot_of(key: str) -> Spot:
    """The decision a key names: `key_of`, read back."""
    parts = (key or "").split("/")
    if parts[0] == FLOP_DIR:
        if len(parts) < 4:
            return Spot(flop=parts[1] if len(parts) > 1 else "")
        rest = spot_of("/".join(parts[3:]) if parts[3] != ROOT_LINE else "")
        return Spot(flop=parts[1], turn_card=parts[2], turn=rest.turn, card=rest.card, river=rest.river)
    if parts[0] != TURN_DIR:
        return Spot(river=key or "")
    if len(parts) < 4:
        return Spot(turn=parts[1] if len(parts) > 1 else "")
    return Spot(turn=parts[1], card=parts[2], river="" if parts[3] == ROOT_LINE else parts[3])


def spot_path(job_id: str, key: str, document: str) -> str:
    return f"{solve_base(job_id)}/spots/{key or ROOT_LINE}/{document}.json.gz"


def block_path(job_id: str, start: Spot) -> str:
    """The marker that says the street starting at `start` is published."""
    return f"{solve_base(job_id)}/spots/{key_of(start) or ROOT_LINE}/{BLOCK_MARKER}"


def artifact_path(job_id: str) -> str:
    """Where a flop solve's artifact is kept beside its documents."""
    return f"{solve_base(job_id)}/artifact.hta"


# --------------------------------------------------------------- street files

def street_start(where: Spot) -> Spot:
    """The first decision of the street `where` is on, in a tree of any
    kind: the root until a card has been dealt, then the decision that card
    is followed by."""
    if where.card:
        return replace(where, river="")
    if where.turn_card:
        return replace(where, turn="")
    return Spot()


def street_line(where: Spot) -> str:
    """The decision's line on its own street ("" for the street's first):
    what a street file's members are named by."""
    if where.card:
        return where.river
    if where.turn_card:
        return where.turn
    # The street a tree starts on: whichever line that tree has.
    return where.flop or where.turn or where.river


def street_key(start: Spot) -> str:
    """The street's name in the layout, from its first decision: what the
    keys of its decisions begin with, `_root` for the street the tree starts
    on."""
    key = key_of(start)
    if not key:
        return ROOT_LINE
    return key[:-len(ROOT_LINE) - 1] if key.endswith("/" + ROOT_LINE) else key


def street_path(job_id: str, start: Spot) -> str:
    """The blob one street is published as (layout 2)."""
    return f"{solve_base(job_id)}/{STREETS_DIR}/{street_key(start)}{STREET_EXT}"


def member_name(line: str, document: str) -> str:
    """One document of one decision inside its street's file."""
    return f"{line or ROOT_LINE}/{document}.json.gz"


def in_street_file(document: str, game: Optional[str]) -> bool:
    """Whether a document goes inside its street's file. Everything does but
    a Pot-Limit Omaha whole range, which stays a blob of its own."""
    return document != RANGE_DOCUMENT or game == NLHE


#: The one moment every member of every street file is stamped with: a zip
#: holds a time for each member, and the same street has to be the same blob.
_ZIP_EPOCH = (1980, 1, 1, 0, 0, 0)


def pack_street(decisions: Iterable[Tuple[str, Dict[str, bytes]]]) -> bytes:
    """A street file: every (line on the street, {document name: gzipped
    document}) as members, in the order given. STORED, since a member is
    gzipped already and has to come out as it went in; no timestamps and no
    host marks, so the bytes depend on the documents alone."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_STORED) as archive:
        for line, docs in decisions:
            for name, document in docs.items():
                info = zipfile.ZipInfo(member_name(line, name), date_time=_ZIP_EPOCH)
                info.compress_type = zipfile.ZIP_STORED
                info.create_system = 0
                info.external_attr = 0
                archive.writestr(info, document)
    return buffer.getvalue()


def unpack_street(data: bytes) -> Dict[str, bytes]:
    """A street file's members, {member name: bytes}, in the order they were
    packed. Raises zipfile.BadZipFile for bytes that are not one."""
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        return {info.filename: archive.read(info) for info in archive.infolist()}


def is_street_file(data: Optional[bytes]) -> bool:
    """Whether these bytes are a whole street file. An upload shows as an
    empty blob for a moment before its bytes are committed, and one that
    failed halfway stays that way: neither is a street that is up."""
    if not data:
        return False
    try:
        return bool(unpack_street(data))
    except (zipfile.BadZipFile, ValueError, OSError):
        return False


def locate(job_id: str, key: str, document: str, *, layout: int = LAYOUT,
           game: Optional[str] = None) -> Tuple[str, Optional[str]]:
    """Where one document of one decision is kept: (blob path, member name),
    the member None when the blob is the document itself. The reader's half
    of `uploads_for`, and what the API does with a request (backend
    PloPublished.StreetOf)."""
    if layout == LAYOUT_STREETS and in_street_file(document, game):
        where = spot_of(key)
        return street_path(job_id, street_start(where)), member_name(street_line(where), document)
    return spot_path(job_id, key, document), None


def uploads_for(job_id: str, spots: Dict[str, Dict[str, bytes]], *, layout: int = LAYOUT,
                game: Optional[str] = None) -> Tuple[List[Tuple[str, bytes]], List[Tuple[str, bytes]]]:
    """What a walk's documents go up as, in two groups of (path, bytes): the
    blobs to upload FIRST, and the ones that say a street is up, to upload
    once those are. `spots` is a walk's result with its documents gzipped
    (`packed=True`), in the walk's order.

    Layout 1 is a blob a document, all in the first group (its streets are
    closed by a block.json, or by solve.json). Layout 2 is a file a street in
    the second group, and in the first the documents kept out of the files
    (`in_street_file`), so that a street nobody could see a moment ago is
    never up before its ranges are."""
    if layout == LAYOUT:
        return [(spot_path(job_id, key, name), document)
                for key, docs in spots.items() for name, document in docs.items()], []
    if layout != LAYOUT_STREETS:
        raise ValueError(f"layout {layout!r} is not one this worker writes")
    apart: List[Tuple[str, bytes]] = []
    streets: Dict[Spot, List[Tuple[str, Dict[str, bytes]]]] = {}
    for key, docs in spots.items():
        where = spot_of(key)
        inside = {name: document for name, document in docs.items() if in_street_file(name, game)}
        apart.extend((spot_path(job_id, key, name), document)
                     for name, document in docs.items() if name not in inside)
        streets.setdefault(street_start(where), []).append((street_line(where), inside))
    return apart, [(street_path(job_id, start), pack_street(decisions))
                   for start, decisions in streets.items()]


def max_decisions_for(street: Optional[str]) -> int:
    """The most decisions a tree that starts on this street may have: the
    number `engine dry-run` prints, the artifact's metadata carries and a
    walk publishes."""
    return MAX_TURN_DECISIONS if street == "turn" else MAX_DECISIONS


def decisions_in_dry_run(text: str) -> Optional[int]:
    """The decision count `engine dry-run` prints ("tree: 27 nodes (10
    decision, 17 terminal)"), or None when the line is not there."""
    m = _DRY_RUN_TREE_RE.search(text or "")
    return int(m.group(1)) if m else None


def cells_in_dry_run(text: str) -> Optional[int]:
    """The storage cells of a bucketed solve, as `engine dry-run` prints them
    ("abstraction: 27345120 storage cells in 393676 groups ..."): one per
    bucket and action at every decision, which is what a sampled solve has to
    fill. None when the line is not there (an engine that does not print it,
    or a solve with no abstraction)."""
    m = _DRY_RUN_CELLS_RE.search(text or "")
    return int(m.group(1)) if m else None


def streets_in_dry_run(text: str) -> Optional[Dict[str, int]]:
    """The most decisions any one street of the tree holds between two deals,
    by street, as `engine dry-run` prints them ("streets: at most 33 flop, 33
    turn, 33 river decisions between two deals"). It is what `walk_street`
    will be asked to publish at once, known before anything is solved. None
    from an engine that does not print the line."""
    m = _DRY_RUN_STREETS_RE.search(text or "")
    return {"flop": int(m.group(1)), "turn": int(m.group(2)), "river": int(m.group(3))} if m else None


def board_cards(board: Any) -> List[str]:
    """The cards of a board as a document or a config spells it ("QsJh2h8d"
    or "Qs Jh 2h 8d")."""
    text = str(board or "").replace(" ", "")
    return [text[i:i + 2] for i in range(0, len(text), 2)]


def _actions(next_actions: Dict[str, Any]) -> List[Dict[str, Any]]:
    entries = ((next_actions.get("next_actions") or {}).get("available_actions")) or []
    return [(entry or {}).get("action") or {} for entry in entries]


def _code(action: Dict[str, Any]) -> str:
    code = action.get("code")
    if not isinstance(code, str) or not _CODE_RE.match(code):
        raise SpotWalkError(f"the solver named an action this pipeline cannot address: {code!r}")
    return code


def child_lines(line: str, next_actions: Dict[str, Any]) -> List[str]:
    """The lines one step past `line` that are themselves decisions on this
    street: every action that neither ends the hand nor deals a card."""
    return [f"{line}-{_code(a)}" if line else _code(a)
            for a in _actions(next_actions)
            if not (a.get("is_hand_end") or a.get("next_street"))]


def children(where: Spot, next_actions: Dict[str, Any], rivers: Optional[List[str]]) -> List[Spot]:
    """The decisions one action past `where`. `rivers` is the cards a turn
    tree can deal (None for a river tree): an action that ends the turn
    without ending the hand is followed by one river per card."""
    on_turn = rivers is not None and not where.card
    out: List[Spot] = []
    for action in _actions(next_actions):
        if action.get("is_hand_end"):
            continue
        code = _code(action)
        if on_turn:
            line = f"{where.turn}-{code}" if where.turn else code
            if action.get("next_street"):
                out.extend(Spot(turn=line, card=card) for card in rivers or [])
            else:
                out.append(Spot(turn=line))
        elif not action.get("next_street"):
            out.append(Spot(turn=where.turn, card=where.card,
                            river=f"{where.river}-{code}" if where.river else code))
    return out


def _river_cards(root: Dict[str, Any]) -> Optional[List[str]]:
    """What the root's own tree document says the tree is: None for a river
    tree, the 48 cards its board leaves for a turn tree."""
    game = (root.get("next_actions") or {}).get("game") or {}
    street = str((game.get("current_street") or {}).get("type") or "").upper()
    board = board_cards(game.get("board"))
    if street == "RIVER" or (not street and len(board) == 5):
        return None
    if street != "TURN" or len(board) != 4 or not all(_CARD_RE.match(c) for c in board):
        raise SpotWalkError(
            f"the solve starts on a street this worker does not publish ({street or 'unknown'}, "
            f"board {game.get('board')!r})")
    return [card for card in DECK if card not in board]


def ranged_keys(spots: Dict[str, Dict[str, bytes]]) -> List[str]:
    """The keys of a walk's decisions that got the whole-range document."""
    return [key for key, docs in spots.items() if RANGE_DOCUMENT in docs]


def pack(document: bytes) -> bytes:
    """Gzipped with no timestamp, so the same document is the same blob."""
    return gzip.compress(document, mtime=0)


def walk(spot: Optional[SpotFn] = None, *, batch: Optional[BatchFn] = None,
         max_decisions: Optional[int] = None, workers: int = 4,
         packed: bool = False, ranges: int = 0) -> Dict[str, Dict[str, bytes]]:
    """Every decision's documents, {key: {document name: bytes}}, breadth
    first from the root ("" is the root's key). `max_decisions` is the most
    decisions to publish and defaults to what the street the tree starts on
    allows. With `packed` the documents are returned gzipped, ready to upload
    - a turn tree's are a gigabyte otherwise.

    The documents come from one of two callables, and are the same bytes
    either way. `spot` asks for one document at a time, from up to `workers`
    threads: one engine process a document. `batch` asks for a whole
    breadth-first level at once, split into up to `workers` batches that run
    side by side: one engine process a batch, which reads the artifact once
    rather than once a document. Given both, `batch` is used.

    `ranges` is how many decisions also get the whole-range document
    (RANGE_REQUEST): the first that many, a turn tree's rivers never. It is 0
    unless the caller knows its engine has the response."""
    if spot is None and batch is None:
        raise ValueError("walk needs spot or batch")
    budget = _RangeBudget(ranges)
    ranged: frozenset = frozenset()

    def finish(where: Spot, docs: Dict[str, bytes]) -> Tuple[Dict[str, bytes], Dict[str, Any]]:
        try:
            tree = json.loads(docs["next-actions"])
        except ValueError as e:
            raise SpotWalkError(f"the solver's tree document for {where.describe()} is not JSON: {e}")
        if packed:
            docs = {name: pack(document) for name, document in docs.items()}
        return docs, tree

    def one(where: Spot) -> Tuple[Dict[str, bytes], Dict[str, Any]]:
        assert spot is not None
        return finish(where, {name: spot(response, where, limit, weight)
                              for name, response, limit, weight in requests_for(where in ranged)})

    def group(spots: List[Spot]) -> List[Tuple[Dict[str, bytes], Dict[str, Any]]]:
        assert batch is not None
        return [finish(where, docs) for where, docs in zip(spots, _read_group(batch, spots, ranged))]

    def level_documents(pool: ThreadPoolExecutor, level: List[Spot]):
        if batch is None:
            return list(pool.map(one, level))
        # Contiguous slices, one batch each, as even as they come; results
        # are put back in the level's order.
        n = min(max(1, workers), len(level))
        bounds = [len(level) * i // n for i in range(n + 1)]
        slices = [level[bounds[i]:bounds[i + 1]] for i in range(n)]
        out: List[Tuple[Dict[str, bytes], Dict[str, Any]]] = []
        for part in pool.map(group, slices):
            out.extend(part)
        return out

    out: Dict[str, Dict[str, bytes]] = {}
    level = [Spot()]
    rivers: Optional[List[str]] = None
    cap = max_decisions
    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        while level:
            if cap is not None and len(out) + len(level) > cap:
                raise SpotWalkError(
                    f"the tree has more than {cap} decisions, which is more than this "
                    "worker publishes for one Pot-Limit Omaha solve; use fewer bet sizes or raises")
            nxt: List[Spot] = []
            # A decision past a dealt river card is one of a thousand like it.
            ranged = budget.take(level, lambda where: not where.card)
            for where, (docs, tree) in zip(level, level_documents(pool, level)):
                if not out:
                    rivers = _river_cards(tree)
                    if cap is None:
                        cap = max_decisions_for("turn" if rivers is not None else "river")
                out[key_of(where)] = docs
                nxt.extend(children(where, tree, rivers))
            level = nxt
    return out


_STREET_TYPE = {"flop": "FLOP", "turn": "TURN", "river": "RIVER"}


def street_child(where: Spot, code: str) -> Spot:
    """The decision one action further along the street `where` is on, in a
    flop tree."""
    def ext(line: str) -> str:
        return f"{line}-{code}" if line else code
    street = where.street()
    if street == "river":
        return Spot(flop=where.flop, turn_card=where.turn_card, turn=where.turn, card=where.card,
                    river=ext(where.river))
    if street == "turn":
        return Spot(flop=where.flop, turn_card=where.turn_card, turn=ext(where.turn))
    return Spot(flop=ext(where.flop))


def walk_street(batch: BatchFn, start: Spot, *, max_decisions: int = MAX_STREET_DECISIONS,
                workers: int = 4, packed: bool = False, ranges: int = 0,
                game: Optional[str] = None,
                street_reader: Optional[StreetFn] = None,
                on_thread: Optional[Callable[[], Any]] = None) -> Dict[str, Dict[str, bytes]]:
    """Every decision of ONE street of a flop tree, {key: {document name:
    bytes}}, breadth first from `start`, the street's first decision (the
    root for the flop; the decision after a dealt card for a turn or a
    river). An action that ends the street or the hand is not followed: what
    lies past a deal is published when its card is dealt. Each breadth-first
    level is read as `walk` reads one, a slice a process. `ranges` is `walk`'s:
    the first that many decisions of the street also get the whole range.
    `game` picks the documents a decision has (`requests_for`); a hold'em
    street's decisions all get their range, whatever `ranges` says.

    With `street_reader` the whole street is asked of ONE process first (the
    engine walks it; module docstring). What comes back is held to what the
    walk below would have returned - the same keys in the same order, each
    with the same documents in the same order - and where the engine has no
    such mode (it answers None) the walk below reads the street.

    `on_thread` is called once in every thread this walk starts, before it
    does anything: a caller that keeps a street's work to some cores pins
    the gzip threads with it (the worker, for a flop's turns)."""
    street = start.street()
    budget = _RangeBudget(ranges)
    ranged: frozenset = frozenset()

    def finish(where: Spot, docs: Dict[str, bytes]) -> Tuple[Dict[str, bytes], Dict[str, Any]]:
        try:
            tree = json.loads(docs["next-actions"])
        except ValueError as e:
            raise SpotWalkError(f"the solver's tree document for {where.describe()} is not JSON: {e}")
        game = (tree.get("next_actions") or {}).get("game") or {}
        shown = str((game.get("current_street") or {}).get("type") or "").upper()
        if shown != _STREET_TYPE[street]:
            raise SpotWalkError(f"{where.describe()} is on the {shown or 'unknown'} street, "
                                f"where the walk expected the {street}")
        if packed:
            docs = {name: pack(document) for name, document in docs.items()}
        return docs, tree

    def group(spots: List[Spot]) -> List[Tuple[Dict[str, bytes], Dict[str, Any]]]:
        return [finish(where, docs) for where, docs in zip(spots, _read_group(batch, spots, ranged, game))]

    out: Dict[str, Dict[str, bytes]] = {}
    found = street_reader(start, street_documents(ranges, game), max_decisions) if street_reader else None
    if found is not None:
        if len(found) > max_decisions:
            raise SpotWalkError(street_too_long(street, max_decisions))
        if not found or found[0][0] != "":
            raise SpotWalkError(f"the solver's index of the street at {start.describe()} does not start there")
        read: List[Tuple[Spot, Dict[str, bytes]]] = []
        for place, (line, docs) in enumerate(found):
            if not isinstance(line, str) or not _LINE_RE.match(line):
                raise SpotWalkError(f"the solver named a line this pipeline cannot address: {line!r}")
            where = replace(start, **{street: line})
            # The documents the walk below asks this decision for, in its order.
            names = [name for name, _, _, _ in requests_for(place < ranges, game)]
            if sorted(docs) != sorted(names):
                raise SpotWalkError(f"the solver wrote {sorted(docs)} for {where.describe()}, "
                                    f"where this worker publishes {sorted(names)}")
            read.append((where, {name: docs[name] for name in names}))
        # Checked and gzipped side by side, a decision a thread, as the walk
        # below does a slice a thread: a Pot-Limit Omaha decision with its
        # whole range is megabytes of JSON, and gzipping a street of them one
        # after another took longer than the engine took to read it. The
        # bytes and their order do not depend on the thread count.
        if packed and len(read) > 1 and workers > 1:
            with ThreadPoolExecutor(max_workers=min(workers, len(read)), initializer=on_thread) as pool:
                finished = list(pool.map(lambda item: finish(*item), read))
        else:
            finished = [finish(*item) for item in read]
        for (where, _), (docs, _) in zip(read, finished):
            out[key_of(where)] = docs
        if len(out) != len(found):
            raise SpotWalkError(f"the solver's index of the street at {start.describe()} lists a decision twice")
        return out

    level = [start]
    with ThreadPoolExecutor(max_workers=max(1, workers), initializer=on_thread) as pool:
        while level:
            if len(out) + len(level) > max_decisions:
                raise SpotWalkError(street_too_long(street, max_decisions))
            ranged = budget.take(level, lambda where: True)
            n = min(max(1, workers), len(level))
            bounds = [len(level) * i // n for i in range(n + 1)]
            slices = [level[bounds[i]:bounds[i + 1]] for i in range(n)]
            read: List[Tuple[Dict[str, bytes], Dict[str, Any]]] = []
            for part in pool.map(group, slices):
                read.extend(part)
            nxt: List[Spot] = []
            for where, (docs, tree) in zip(level, read):
                out[key_of(where)] = docs
                for action in _actions(tree):
                    if action.get("is_hand_end") or action.get("next_street"):
                        continue
                    nxt.append(street_child(where, _code(action)))
            level = nxt
    return out


# ------------------------------------------------ a flop's turns, in order

def _unpacked(document: bytes) -> bytes:
    """A walk's document as the engine printed it, whether or not the walk
    gzipped it (`packed`)."""
    return gzip.decompress(document) if document[:2] == b"\x1f\x8b" else document


def _number(value: Any) -> float:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else 0.0


def action_frequencies(docs: Dict[str, bytes], game: Optional[str] = None) -> Dict[str, float]:
    """How often the seat to act takes each action at ONE decision, by the
    action's code, out of the documents a walk read for it. A Pot-Limit Omaha
    decision's top-hands document states it (`overall_frequency`, the share of
    the whole range, not of the hands listed). A hold'em decision has no such
    document, so its whole range is added up: each hand's frequency by the
    weight the seat still holds of it. Empty when the documents do not say -
    a document that is not there or does not read - and the caller then takes
    the actions as equally likely."""
    try:
        if game == NLHE:
            held = (json.loads(_unpacked(docs[RANGE_DOCUMENT])) or {}).get("range") or {}
            weights = [_number(w) for w in held.get("weight") or []]
            total = sum(weights)
            if total <= 0:
                return {}
            out: Dict[str, float] = {}
            for code, column in zip(held.get("actions") or [], held.get("frequency") or []):
                taken = sum(w * _number(f) for w, f in zip(weights, column))
                out[str(code)] = taken / total
            # The column is in the document's own unit (a hand's frequencies
            # add up to one over it): shares of the range add up to one.
            whole = sum(out.values())
            return {code: share / whole for code, share in out.items()} if whole > 0 else {}
        listed = (json.loads(_unpacked(docs[f"solutions-{HAND_LIMITS[0]}"])) or {}).get("action_solutions") or []
        return {str((entry.get("action") or {}).get("code")): _number(entry.get("overall_frequency"))
                for entry in listed if isinstance(entry, dict)}
    except (KeyError, ValueError, TypeError, AttributeError, OSError):
        return {}


def turn_streets(flop: Dict[str, Dict[str, bytes]], game: Optional[str] = None) -> List[Tuple[Spot, float]]:
    """Every TURN street of a flop solve, from the flop's own documents (what
    `walk_street` returned for the root): one for each flop line that ends the
    flop without ending the hand, times each card the board leaves, as the
    Spot of the street's first decision with how often the solve plays the
    line that leads to it.

    In the order to publish them ahead of anybody asking: the lines by how
    often they are played, most played first, and a line's cards in the
    deck's order - so that when a budget runs out, the turns left to be read
    on request are the ones behind the lines the solve seldom takes. A line's
    share is the product of the shares of its actions, each read at the
    decision it was taken at (`action_frequencies`); a decision that does not
    say counts its actions alike. Lines played equally often keep the walk's
    order, so the list depends on the documents alone."""
    try:
        root = json.loads(_unpacked(flop[""]["next-actions"]))
    except (KeyError, ValueError) as e:
        raise SpotWalkError(f"the flop's first decision has no tree document to list its turns from: {e}")
    board = board_cards(((root.get("next_actions") or {}).get("game") or {}).get("board"))
    if len(board) != 3 or not all(_CARD_RE.match(card) for card in board):
        raise SpotWalkError(f"the solve does not start on a flop (board {''.join(board)!r})")
    cards = [card for card in DECK if card not in board]

    reach: Dict[str, float] = {"": 1.0}
    closing: List[Tuple[str, float]] = []
    # Breadth first, as the walk left them: a decision's line is met after
    # the decision that leads to it.
    for key, docs in flop.items():
        line = spot_of(key).flop
        here = reach.get(line)
        if here is None:
            raise SpotWalkError(f"flop {line!r} was read before the decision that leads to it")
        try:
            actions = _actions(json.loads(_unpacked(docs["next-actions"])))
        except (KeyError, ValueError) as e:
            raise SpotWalkError(f"the tree document of flop {line or '(first to act)'} does not read: {e}")
        said = action_frequencies(docs, game)
        for action in actions:
            if action.get("is_hand_end"):
                continue
            code = _code(action)
            share = said.get(code, 0.0) if said else 1.0 / len(actions)
            after = f"{line}-{code}" if line else code
            if action.get("next_street"):
                closing.append((after, here * share))
            else:
                reach[after] = here * share
    ordered = sorted(range(len(closing)), key=lambda at: (-closing[at][1], at))
    return [(Spot(flop=closing[at][0], turn_card=card), closing[at][1]) for at in ordered for card in cards]


def street_request(obj: Any) -> Optional[Spot]:
    """The street a queue message asks to publish, as the Spot of its first
    decision, or None when the message is not one. A message is {"kind":
    "plo", "job_id", "flop_actions", "turn_card", "turn_actions",
    "river_card"}: the flop line and turn card name a turn; the turn line and
    river card after them name a river. Every value is held to a line's or a
    card's alphabet, since each becomes an engine argument. `kind` is "plo"
    for a Pot-Limit Omaha solve and "spots" for any other solve published
    this way (STREET_REQUEST_KINDS); the two are read alike, since what the
    solve is comes from its own solve.json."""
    if not isinstance(obj, dict) or obj.get("kind") not in STREET_REQUEST_KINDS:
        return None
    def text(key: str) -> str:
        value = obj.get(key) or ""
        return value if isinstance(value, str) else "?"
    flop, turn_card, turn, river_card = (text(k) for k in ("flop_actions", "turn_card", "turn_actions", "river_card"))
    if not _LINE_RE.match(flop) or not flop or not _CARD_RE.match(turn_card):
        return None
    if not turn and not river_card:
        return Spot(flop=flop, turn_card=turn_card)
    if not _LINE_RE.match(turn) or not turn or not _CARD_RE.match(river_card) or river_card == turn_card:
        return None
    return Spot(flop=flop, turn_card=turn_card, turn=turn, card=river_card)


#: The `kind` of a queue message that asks for a street (`street_request`).
STREET_REQUEST_KINDS = ("plo", "spots")


def solve_record(*, metadata: Dict[str, Any], lines: List[str], config: Dict[str, Any],
                 watcher_id: str, solved_utc: str, street: Optional[str] = None,
                 artifact: Optional[str] = None,
                 ranges: Optional[List[str]] = None,
                 presets: Optional[List[Dict[str, Any]]] = None,
                 layout: int = LAYOUT) -> Dict[str, Any]:
    """solve.json: what the API lists the solve from (the artifact's own
    metadata, which is all that is left of the artifact once the documents are
    up) and what the documents beside it were asked with. `lines` are the
    decisions' keys. A flop solve also names its `street` and the `artifact`
    kept beside the documents: its `lines` are the flop's alone, and the
    streets after it are published on demand (`walk_street`). `ranges` are
    the keys of the decisions that also have the whole-range document; the
    key is absent from a solve with none (an engine from before it).
    `presets` are the seats that were solved with a range preset, as
    range_presets.resolve reports them: the config beside them knows such a
    seat's range only as a file (`@file:ranges/{sha}.txt`), so this is what
    says which range it was, and the API names it on the solve's list row.
    A hold'em solve has no top-hands documents, so its `hand_limits` is empty
    and it has no `weight_from`. `layout` is how the documents were uploaded
    (module docstring): it is what tells the API where to read a decision,
    and a worker how to write a street of this solve that is asked for later."""
    strategies = any(name.startswith("solutions-") for name in documents_of(metadata.get("game")))
    documents: Dict[str, Any] = {"hand_limits": list(HAND_LIMITS) if strategies else []}
    if strategies:
        documents["weight_from"] = WEIGHT_FROM
    documents["lines"] = [line or ROOT_LINE for line in lines]
    record: Dict[str, Any] = {
        "layout": layout,
        "game": metadata.get("game"),
        "metadata": metadata,
        "config": config,
        "documents": documents,
        "engine_version": metadata.get("solver_version"),
        "engine_build": metadata.get("engine_build"),
        "solved_utc": solved_utc,
        "watcher_id": watcher_id,
    }
    if ranges:
        record["documents"]["ranges"] = [key or ROOT_LINE for key in ranges]
    if presets:
        record["presets"] = [dict(p) for p in presets]
    if street:
        record["street"] = street
    if artifact:
        record["artifact"] = artifact
        record["documents"]["on_demand"] = True
    return record
