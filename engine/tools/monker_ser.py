#!/usr/bin/env python3
"""Decode MonkerSolver's card-abstraction tables (`holdem*.ser`, `omaha*.ser`).

MonkerSolver solves 3+ way postflop in production, and these files are how it
buckets hands. They are the reference for the sampled core's abstraction work
(engine/CLAUDE.md, per-core abstraction rule; roadmap M8e), decoded here so a
session can read the schema off one tracked file instead of reverse-engineering
a Java stream again.

The files themselves are Monker's proprietary output and several gigabytes,
so they are NEVER committed. `engine/tools/monker-tables.json` lists them
(name, size, sha256) and `engine/tools/fetch_monker_tables.py` copies them
into `engine/reference/monker/` (gitignored) from wherever they are kept.
`engine/docs/plo-bucketing.md` is the full write-up of the PLO tables, and
`engine/tools/plo_streets.py` reads the PLO turn and river files:

    python engine/tools/monker_ser.py summary engine/reference/monker/holdem*.ser
    python engine/tools/monker_ser.py board engine/reference/monker/holdemflop_30_4.ser 5985
    python engine/tools/monker_ser.py plo engine/reference/monker/omahaflop_30_4.ser QcTs3d
    python engine/tools/monker_ser.py plo engine/reference/monker/omahaflop_30_4.ser QcTs3d --hand AhKhJd9c
    python engine/tools/monker_ser.py plo engine/reference/monker/omahaflop_30_4.ser QcTs3d --bucket 100
    python engine/tools/monker_ser.py plo-verify engine/reference/monker/omahaflop_30_4.ser
    python engine/tools/monker_ser.py --self-test

Format (decoded 2026-09-19 against Monker's `holdem{flop,turn,river}*.ser`,
engine at d61cb5e): zlib stream wrapping Java serialization of a Trove
`TIntObjectHashMap<int, TShortIntHashMap | TShortShortHashMap>` - one inner map
per board, one entry per hand. Every map is Externalizable and writes, in
block data: version byte, THash version byte, load factor f32, auto-compaction
f32, then per-class version bytes and no-entry sentinels, then `size` i32 and
the pairs. Inner maps are written with `writeObject`, so each one appears as
its own TC_OBJECT token between the outer map's block-data segments, and the
outer key that precedes it is the last i32 of the preceding block data.

What the eight holdem files hold:

| file                  | boards (outer keys)              | inner value | content                                 |
|-----------------------|----------------------------------|-------------|-----------------------------------------|
| holdemflop, holdemflop2 | 1,755 = suit-canonical flops   | i32         | two per-hand features, fixed point / MAX_INT |
| holdemturn, holdemturn2 | 16,432 = suit-canonical turns  | i32         | the same two features                   |
| holdemriver           | 42,783 (filled lazily, not all)  | i32         | one feature: strength rank, ~1,950 values |
| holdemflop_30_4, holdemturn_30_4 | as above              | i16         | bucket 0..119 = 4 * strength + tier     |
| holdemriver_30        | as above                         | i16         | bucket 0..29, strength only             |

So Monker's abstraction is: per canonical board, expected hand strength
quantized to 30 buckets, crossed on flop and turn with a 4-level tier of a
second feature (the `holdem*2` file; almost certainly the second moment, the
classic E[HS] / E[HS^2] pair), and 30 strength buckets alone on the river.
Only 69-117 of the 120 flop buckets are occupied on any one board.

The hand key is a packed i16, `rank1 << 8 | suit1 << 6 | rank2 << 2 | suit2`,
with rank1 >= rank2 always (checked over all 881,374 flop entries), ranks
0..12 = deuce..ace, and suits 0..3 that are CLASSES relative to the board's
canonical suit order rather than real suits - which is why a board carries
78-643 hand keys, not 1,176: hands are suit-canonicalized per board before
they are bucketed. The board key is only ever used as an opaque id here; the
holdem files use the same board-key sets as the PLO ones (packed flop cards,
a turn index, packed river cards - docs/plo-bucketing.md section 2.5).

Feature values in the i32 files are fixed point scaled so that MAX_INT
(2147483647) is 1.0. The river file's ~1,950 distinct values are ranks, not
equities.

PLO (`omaha*.ser`, decoded 2026-12-03 against tables Monker 2.1.16 wrote that
day, byte-identical to its 2024 output). The FLOP files have the holdem
layout with i32 hand keys: `omahaflop_30_4` (and other `omahaflop_<n>_<t>`)
is `TIntObjectHashMap<int, TIntShortHashMap>` holding bucket 0..119 =
4 * strength + tier, the same 30 x 4 split as holdem, strength 29 the
strongest (top set on QcTs3d) and 95-120 buckets live per board; `omahaflop`
and `omahaflop2` are `TIntIntHashMap` features (on QcTs3d the first reads
0.60 for the AKJ9 wrap). All three have 1,755 boards.

Neither key stores a real suit. Every card carries `n` instead, the number of
FLOP cards that share its suit:

- Board key: the three flop cards as 6-bit `rank << 2 | n`, ascending by
  (rank, n), packed `c1 << 12 | c2 << 6 | c3`. n is 1 on a rainbow flop, 2 for
  the two suited cards of a two-tone flop and 3 on a monotone flop, so the
  1,755 keys are exactly the flops up to suit relabelling.
- Hand key: `r1 << 20 | r2 << 16 | r3 << 12 | r4 << 8 | n1 << 6 | n2 << 4 |
  n3 << 2 | n4` with the four cards sorted by (rank, n) DESCENDING and n in
  0..3. This is lossy, which is why a flop carries 12,222-66,718 keys rather
  than 211,876 hands: on a rainbow flop K-of-one-board-suit with
  9-of-another-board-suit (both n=1) shares a key with two cards of the SAME
  board suit, so a backdoor-flush draw and no draw get one bucket.

Verified by `plo-verify`: for every texture (rainbow, two-tone, monotone,
paired, trips) and 20 random flops, the keys produced by all C(49, 4) real
hands equal the table's key set exactly, nothing missing and nothing extra.

The PLO TURN and RIVER files are a different layout that this tool refuses and
`plo_streets.py` (same folder) decodes: each board maps to an ARRAY of 16
maps, the array index a 4-bit flush mask and the i16 key four rank nibbles
(`omahaturn_30_4`: 16,432 boards keyed by a turn index; `omahariver_30`:
42,783 keyed by five packed cards).
"""
from __future__ import annotations

import argparse
import collections
import glob
import io
import itertools
import os
import random
import struct
import sys
import zlib
from dataclasses import dataclass, field
from typing import Iterable, Iterator

MAX_INT = 2147483647

# Java serialization tokens.
_TC_NULL = 0x70
_TC_REFERENCE = 0x71
_TC_CLASSDESC = 0x72
_TC_OBJECT = 0x73
_TC_STRING = 0x74
_TC_ARRAY = 0x75
_TC_BLOCKDATA = 0x77
_TC_ENDBLOCKDATA = 0x78
_TC_BLOCKDATALONG = 0x7A
_BASE_HANDLE = 0x7E0000
_MAGIC = 0xACED
_VERSION = 5

_OUTER = "gnu.trove.map.hash.TIntObjectHashMap"
_INNER_INT = "gnu.trove.map.hash.TShortIntHashMap"
_INNER_SHORT = "gnu.trove.map.hash.TShortShortHashMap"
_INNER_OMAHA_SHORT = "gnu.trove.map.hash.TIntShortHashMap"
_INNER_OMAHA_INT = "gnu.trove.map.hash.TIntIntHashMap"

# inner map class -> (game, kind, struct format of one key/value pair)
_INNER_TYPES = {
    _INNER_SHORT: ("holdem", "buckets", ">hh"),
    _INNER_INT: ("holdem", "features", ">hi"),
    _INNER_OMAHA_SHORT: ("omaha", "buckets", ">ih"),
    _INNER_OMAHA_INT: ("omaha", "features", ">ii"),
}


class _Reader:
    """Java serialization reader over bytes or a stream of byte chunks.

    The PLO tables decompress to 0.5-2.6 GB, so they are read as a stream and
    only the boards asked for are kept.
    """

    def __init__(self, data: bytes | Iterable[bytes]):
        if isinstance(data, (bytes, bytearray)):
            self._chunks: Iterator[bytes] = iter(())
            self.buf = bytes(data)
        else:
            self._chunks = iter(data)
            self.buf = b""
        self.p = 0
        self.handles: list[object] = []

    def _fill(self, n: int) -> None:
        while len(self.buf) - self.p < n:
            chunk = next(self._chunks, None)
            if chunk is None:
                raise EOFError("unexpected end of the serialization stream")
            self.buf = self.buf[self.p :] + chunk
            self.p = 0

    def take(self, n: int) -> bytes:
        self._fill(n)
        v = self.buf[self.p : self.p + n]
        self.p += n
        return v

    def peek(self) -> int:
        self._fill(1)
        return self.buf[self.p]

    def u8(self) -> int:
        v = self.peek()
        self.p += 1
        return v

    def u16(self) -> int:
        return struct.unpack(">H", self.take(2))[0]

    def i32(self) -> int:
        return struct.unpack(">i", self.take(4))[0]

    def i64(self) -> int:
        return struct.unpack(">q", self.take(8))[0]

    def utf(self) -> str:
        return self.take(self.u16()).decode("latin1")

    def class_desc(self) -> dict | None:
        t = self.u8()
        if t == _TC_NULL:
            return None
        if t == _TC_REFERENCE:
            ref = self.handles[self.i32() - _BASE_HANDLE]
            if not isinstance(ref, dict):
                raise ValueError("class reference points at a non-class handle")
            return ref
        if t != _TC_CLASSDESC:
            raise ValueError(f"expected class descriptor, got 0x{t:02x}")
        name = self.utf()
        self.i64()  # serialVersionUID
        flags = self.u8()
        desc = {"name": name, "flags": flags}
        self.handles.append(desc)
        for _ in range(self.u16()):
            typecode = self.u8()
            self.utf()  # field name
            if typecode in (ord("L"), ord("[")):
                if self.u8() != _TC_STRING:
                    raise ValueError("expected field type string")
                self.utf()
                self.handles.append("string")
        if self.u8() != _TC_ENDBLOCKDATA:
            raise ValueError("expected end of class annotation")
        desc["super"] = self.class_desc()
        return desc

    def block(self) -> bytes | None:
        """The next block-data segment, or None if the next token is not one."""
        t = self.peek()
        if t == _TC_BLOCKDATA:
            self.p += 1
            return self.take(self.u8())
        if t == _TC_BLOCKDATALONG:
            self.p += 1
            return self.take(self.i32())
        return None

    def obj(self) -> tuple[str, list]:
        """One TC_OBJECT: (class name, items), items being block-data bytes or nested objects."""
        t = self.u8()
        if t != _TC_OBJECT:
            raise ValueError(f"expected object, got 0x{t:02x}")
        desc = self.class_desc()
        if desc is None:
            raise ValueError("object with null class")
        self.handles.append(("obj", desc["name"]))
        items: list = []
        while True:
            b = self.block()
            if b is not None:
                items.append(b)
            elif self.peek() == _TC_ENDBLOCKDATA:
                self.p += 1
                return desc["name"], items
            else:
                items.append(self.obj())


def _zlib_chunks(path: str, size: int = 1 << 22) -> Iterator[bytes]:
    d = zlib.decompressobj()
    with open(path, "rb") as f:
        while chunk := f.read(size):
            out = d.decompress(chunk)
            if out:
                yield out
    tail = d.flush()
    if tail:
        yield tail


def iter_boards(path: str) -> Iterator[tuple[int, str, bytes]]:
    """Stream (board key, inner map class, inner map block data) for every board."""
    r = _Reader(_zlib_chunks(path))
    if r.u16() != _MAGIC or r.u16() != _VERSION:
        raise ValueError(f"{path}: not a Java serialization stream")
    if r.u8() != _TC_OBJECT:
        raise ValueError(f"{path}: stream does not start with an object")
    desc = r.class_desc()
    if desc is None or desc["name"] != _OUTER:
        raise ValueError(f"{path}: outer map is {desc and desc['name']}, expected {_OUTER}")
    r.handles.append(("obj", desc["name"]))
    pending = b""
    while True:
        b = r.block()
        if b is not None:
            pending = (pending + b)[-4:]
            continue
        t = r.peek()
        if t == _TC_ENDBLOCKDATA:
            return
        if t == _TC_ARRAY:
            raise ValueError(f"{path}: boards map to arrays of maps (Monker's omaha turn/river layout); "
                             "read it with plo_streets.py")
        if len(pending) < 4:
            raise ValueError(f"{path}: inner map without a preceding key")
        (board,) = struct.unpack(">i", pending)
        pending = b""
        name, items = r.obj()
        yield board, name, b"".join(x for x in items if isinstance(x, bytes))


def _split_pairs(blob: bytes, pair_fmt: str) -> list[tuple[int, int]]:
    """An inner map's block data: a short header ending in `size`, then `size` pairs.

    The header length varies by Trove version, so it is found rather than
    assumed: the i32 just before the pairs must equal the pair count.
    """
    pair_size = struct.calcsize(pair_fmt)
    for header in range(8, 32):
        rest = len(blob) - header
        if rest < 0:
            break
        if rest % pair_size == 0 and struct.unpack_from(">i", blob, header - 4)[0] == rest // pair_size:
            return list(struct.iter_unpack(pair_fmt, memoryview(blob)[header:]))
    raise ValueError("could not locate the pair array in an inner map")


@dataclass
class MonkerTable:
    path: str
    kind: str  # "buckets" (i16 values) or "features" (i32 values)
    game: str = ""  # "holdem" or "omaha"
    boards: dict[int, dict[int, int]] = field(default_factory=dict)

    @property
    def is_two_dimensional(self) -> bool:
        """True for the 30x4 flop/turn bucket maps (values reach past 29)."""
        return self.kind == "buckets" and any(v > 29 for d in self.boards.values() for v in d.values())


def _inner_type(path: str, name: str) -> tuple[str, str, str]:
    info = _INNER_TYPES.get(name)
    if info is None:
        raise ValueError(f"{path}: unexpected inner map {name}")
    return info


def load(path: str, only: Iterable[int] | None = None) -> MonkerTable:
    """Read a table; with `only`, keep just those boards and stop once all are found."""
    wanted = None if only is None else set(only)
    table = MonkerTable(path=path, kind="")
    for board, name, blob in iter_boards(path):
        game, kind, fmt = _inner_type(path, name)
        if table.kind and (table.kind, table.game) != (kind, game):
            raise ValueError(f"{path}: mixed inner map types")
        table.kind, table.game = kind, game
        if wanted is None or board in wanted:
            table.boards[board] = dict(_split_pairs(blob, fmt))
            if wanted is not None and len(table.boards) == len(wanted):
                break
    return table


def unpack_hand(key: int) -> tuple[int, int, int, int]:
    """(rank1, suit1, rank2, suit2); ranks 0..12 = 2..A, suits are per-board classes."""
    return (key >> 8) & 0xF, (key >> 6) & 3, (key >> 2) & 0xF, key & 3


def pack_hand(rank1: int, suit1: int, rank2: int, suit2: int) -> int:
    return rank1 << 8 | suit1 << 6 | rank2 << 2 | suit2


def split_bucket(value: int) -> tuple[int, int]:
    """(strength bucket 0..29, tier 0..3) of a 30x4 flop/turn bucket id."""
    return value >> 2, value & 3


_RANKS = "23456789TJQKA"
_SUITS = "cdhs"


def hand_str(key: int) -> str:
    r1, s1, r2, s2 = unpack_hand(key)
    return f"{_RANKS[r1]}{_RANKS[r2]}[{s1}{s2}]"


# ---------------------------------------------------------------- PLO keys

Card = tuple[int, int]  # (rank 0..12 = 2..A, suit 0..3 = c d h s)


def parse_cards(text: str) -> list[Card]:
    """'QcTs3d' or 'Qc Ts 3d' -> [(10, 0), (8, 3), (1, 1)]."""
    s = "".join(text.split()).replace(",", "")
    if len(s) % 2:
        raise ValueError(f"cannot read cards from {text!r}")
    cards = []
    for i in range(0, len(s), 2):
        r, su = _RANKS.find(s[i].upper()), _SUITS.find(s[i + 1].lower())
        if r < 0 or su < 0:
            raise ValueError(f"bad card {s[i:i + 2]!r} in {text!r}")
        cards.append((r, su))
    if len(set(cards)) != len(cards):
        raise ValueError(f"duplicate card in {text!r}")
    return cards


def cards_str(cards: Iterable[Card]) -> str:
    return "".join(_RANKS[r] + _SUITS[s] for r, s in cards)


def _suit_counts(board: Iterable[Card]) -> collections.Counter:
    return collections.Counter(s for _, s in board)


def plo_flop_key(flop: list[Card]) -> int:
    """The omahaflop board key: (rank, n) ascending, 6 bits a card, n = flop cards of its suit."""
    if len(flop) != 3:
        raise ValueError("a PLO flop table key needs exactly three board cards")
    count = _suit_counts(flop)
    key = 0
    for r, n in sorted((r, count[s]) for r, s in flop):
        key = key << 6 | r << 2 | n
    return key


def unpack_plo_flop(key: int) -> list[tuple[int, int]]:
    """[(rank, n)] ascending, as stored."""
    return [((key >> sh) >> 2 & 0xF, (key >> sh) & 3) for sh in (12, 6, 0)]


def example_flop(key: int) -> list[Card]:
    """One real flop with this key: suited cards in clubs, the others in d, h, s."""
    others = iter((1, 2, 3))
    return [(r, 0) if n >= 2 else (r, next(others)) for r, n in unpack_plo_flop(key)]


def plo_hand_key(hand: list[Card], flop: list[Card]) -> int:
    """The omahaflop hand key of four hole cards on this flop."""
    if len(hand) != 4:
        raise ValueError("a PLO hand has four cards")
    count = _suit_counts(flop)
    cs = sorted(((r, count.get(s, 0)) for r, s in hand), reverse=True)
    key = 0
    for r, _ in cs:
        key = key << 4 | r
    for _, n in cs:
        key = key << 2 | n
    return key


def unpack_plo_hand(key: int) -> list[tuple[int, int]]:
    """[(rank, n)] in stored (descending) order."""
    ranks = [(key >> sh) & 0xF for sh in (20, 16, 12, 8)]
    ns = [(key >> sh) & 3 for sh in (6, 4, 2, 0)]
    return list(zip(ranks, ns))


def plo_class_str(key: int) -> str:
    """'AKQJ 3300': the four ranks, then how many flop cards share each card's suit."""
    cs = unpack_plo_hand(key)
    return "".join(_RANKS[r] for r, _ in cs) + " " + "".join(str(n) for _, n in cs)


def plo_hands_by_key(flop: list[Card]) -> dict[int, list[tuple[Card, ...]]]:
    """Every real four-card hand on this flop, grouped by its table key."""
    deck = [(r, s) for r in range(12, -1, -1) for s in range(4) if (r, s) not in flop]
    groups: dict[int, list[tuple[Card, ...]]] = collections.defaultdict(list)
    for hand in itertools.combinations(deck, 4):
        groups[plo_hand_key(list(hand), flop)].append(hand)
    return groups


# ---------------------------------------------------------------- CLI

def _summary(paths: list[str]) -> None:
    # PowerShell and cmd pass `holdem*.ser` through unexpanded.
    for path in [q for p in paths for q in (sorted(glob.glob(p)) or [p])]:
        kind = game = ""
        boards = hands = 0
        lo_size, hi_size = None, 0
        values: collections.Counter | set = collections.Counter()
        vmin, vmax = None, None
        live: list[int] = []
        two_d = False
        for board, name, blob in iter_boards(path):
            game, kind, fmt = _inner_type(path, name)
            pairs = _split_pairs(blob, fmt)
            boards += 1
            hands += len(pairs)
            lo_size = len(pairs) if lo_size is None else min(lo_size, len(pairs))
            hi_size = max(hi_size, len(pairs))
            vs = [v for _, v in pairs]
            if vs:
                vmin = min(vs) if vmin is None else min(vmin, min(vs))
                vmax = max(vs) if vmax is None else max(vmax, max(vs))
            if kind == "buckets":
                live.append(len(set(vs)))
                two_d = two_d or max(vs, default=0) > 29
            if kind == "buckets" or game == "holdem":
                values.update(vs)
        distinct = f"{len(values)} distinct values" if values else "values"
        print(f"{os.path.basename(path)}: {game} {kind}, {boards} boards, "
              f"{hands} hands ({lo_size}-{hi_size} per board), {distinct} in [{vmin}, {vmax}]")
        if kind == "buckets":
            layout = "30 strength x 4 tiers" if two_d else "30 strength"
            print(f"  layout {layout}; live buckets per board {min(live)}-{max(live)} "
                  f"(mean {sum(live) / len(live):.1f})")
        else:
            print(f"  features are fixed point over MAX_INT; max/MAX_INT = {vmax / MAX_INT:.6f}")


def _board(path: str, board: int) -> None:
    t = load(path, only=[board])
    d = t.boards.get(board)
    if d is None:
        sys.exit(f"board {board} not in {path}")
    show = plo_class_str if t.game == "omaha" else hand_str
    two_d = t.kind == "buckets" and any(v > 29 for v in d.values())
    for key in sorted(d):
        v = d[key]
        if t.kind == "buckets" and two_d:
            s, tier = split_bucket(v)
            print(f"{show(key):>12}  bucket {v:3d}  strength {s:2d}  tier {tier}")
        elif t.kind == "buckets":
            print(f"{show(key):>12}  bucket {v:3d}")
        else:
            print(f"{show(key):>12}  {v / MAX_INT:.6f}")


def _plo_load(path: str, flop_text: str) -> tuple[list[Card], int, MonkerTable, dict[int, int]]:
    flop = parse_cards(flop_text)
    key = plo_flop_key(flop)
    t = load(path, only=[key])
    if t.game != "omaha":
        sys.exit(f"{path} is a {t.game} table; `plo` reads omahaflop*.ser")
    d = t.boards.get(key)
    if d is None:
        sys.exit(f"flop {cards_str(flop)} (key {key}) is not in {path}")
    return flop, key, t, d


def _value_str(kind: str, v: int, two_d: bool) -> str:
    if kind != "buckets":
        return f"{v / MAX_INT:.6f}"
    if two_d:
        s, tier = split_bucket(v)
        return f"bucket {v:3d} (strength {s:2d}, tier {tier})"
    return f"bucket {v:3d}"


def _plo_bucket_rows(groups: dict[int, list], keys: list[int], limit: int | None) -> None:
    keys = sorted(keys, key=lambda k: (-len(groups[k]), [-r for r, _ in unpack_plo_hand(k)]))
    shown = keys if limit is None else keys[:limit]
    print(f"  {'class':<10} {'hands':>6}  example")
    for k in shown:
        print(f"  {plo_class_str(k):<10} {len(groups[k]):>6}  {cards_str(groups[k][0])}")
    if len(shown) < len(keys):
        print(f"  ... {len(keys) - len(shown)} more classes (--all to list them)")


def _plo(args: argparse.Namespace) -> None:
    flop, key, t, d = _plo_load(args.path, args.flop)
    groups = plo_hands_by_key(flop)
    missing = set(groups) - set(d)
    if missing:
        sys.exit(f"{len(missing)} hand classes on {cards_str(flop)} are not in the table; "
                 "run plo-verify - the key scheme does not match this file")
    two_d = t.kind == "buckets" and max(d.values()) > 29
    print(f"{os.path.basename(args.path)}  flop {cards_str(flop)}  "
          f"(stored as {cards_str(example_flop(key))}, key {key})")
    print(f"{len(groups):,} classes covering {sum(len(v) for v in groups.values()):,} hands. "
          "Class = ranks, then how many flop cards share each card's suit.")

    if args.csv:
        import csv
        with open(args.csv, "w", newline="") as f:
            w = csv.writer(f)
            head = ["hand", "class", "value"] + (["strength", "tier"] if two_d else [])
            w.writerow(head)
            for k, hands in groups.items():
                v = d[k]
                extra = list(split_bucket(v)) if two_d else []
                shown = v if t.kind == "buckets" else f"{v / MAX_INT:.9f}"
                for h in hands:
                    w.writerow([cards_str(h), plo_class_str(k), shown] + extra)
        print(f"wrote every hand to {args.csv}")
        return

    limit = None if args.all else args.examples
    if args.hand:
        hand = parse_cards(args.hand)
        if len(hand) != 4 or set(hand) & set(flop):
            sys.exit("--hand takes four cards that are not on the flop")
        hk = plo_hand_key(hand, flop)
        v = d[hk]
        print(f"\n{cards_str(hand)} -> class {plo_class_str(hk)} ({len(groups[hk])} hands), "
              f"{_value_str(t.kind, v, two_d)}")
        if t.kind != "buckets":
            return
        args.bucket = v
    if args.bucket is not None:
        if t.kind != "buckets":
            sys.exit("--bucket needs a bucket table (omahaflop_30_4.ser), not a feature table")
        keys = [k for k in groups if d[k] == args.bucket]
        print(f"\nbucket {args.bucket}: {len(keys)} classes, "
              f"{sum(len(groups[k]) for k in keys):,} hands")
        if keys:
            _plo_bucket_rows(groups, keys, limit)
        return

    if t.kind != "buckets":
        vals = sorted(d[k] / MAX_INT for k in groups)
        qs = [vals[int(q * (len(vals) - 1))] for q in (0, 0.1, 0.25, 0.5, 0.75, 0.9, 1)]
        print("feature quantiles over classes (0/10/25/50/75/90/100%): " + " ".join(f"{q:.4f}" for q in qs))
        return
    by_bucket: dict[int, list[int]] = collections.defaultdict(list)
    for k in groups:
        by_bucket[d[k]].append(k)
    n_ex = args.examples
    print(f"\n{'bucket':>6} {'str':>3} {'tier':>4} {'classes':>7} {'hands':>7}  examples (most common classes)")
    for b in sorted(by_bucket, reverse=True):
        ks = sorted(by_bucket[b], key=lambda k: -len(groups[k]))
        s, tier = split_bucket(b) if two_d else (b, "-")
        ex = "  ".join(cards_str(groups[k][0]) for k in ks[:n_ex])
        print(f"{b:>6} {s:>3} {tier:>4} {len(ks):>7} {sum(len(groups[k]) for k in ks):>7}  {ex}")


def _plo_verify(path: str, n_random: int, seed: int) -> None:
    """Check the key scheme against a table: every real hand's key, and nothing else, is stored."""
    textures = ["QcTs3d", "AcKc4d", "9h9s5h", "2c8c9c", "JcJdJh", "7c7dAh", "7c7dAc", "KhQh2h"]
    flops = [parse_cards(f) for f in textures]
    rng = random.Random(seed)
    deck = [(r, s) for r in range(13) for s in range(4)]
    flops += [rng.sample(deck, 3) for _ in range(n_random)]
    keys = {plo_flop_key(f): f for f in flops}
    t = load(path, only=keys)
    if t.game != "omaha":
        sys.exit(f"{path} is a {t.game} table")
    bad = 0
    for key, flop in keys.items():
        d = t.boards.get(key)
        if d is None:
            print(f"FAIL {cards_str(flop)}: board key {key} not in the table")
            bad += 1
            continue
        got = set(plo_hands_by_key(flop))
        extra, missing = got - set(d), set(d) - got
        status = "ok  " if not (extra or missing) else "FAIL"
        bad += bool(extra or missing)
        print(f"{status} {cards_str(flop)}  {len(d):>6} stored keys, "
              f"{len(missing)} never produced, {len(extra)} produced but missing")
    print(f"{len(keys) - bad}/{len(keys)} flops match exactly")
    if bad:
        sys.exit(1)


# ---------------------------------------------------------------- self-test

def _java_utf(s: str) -> bytes:
    b = s.encode("latin1")
    return struct.pack(">H", len(b)) + b


def _class_desc(name: str, superclass: bytes) -> bytes:
    # Externalizable | block-data flags (0x0c), no fields.
    return bytes([_TC_CLASSDESC]) + _java_utf(name) + struct.pack(">qBH", 1, 0x0C, 0) + bytes([_TC_ENDBLOCKDATA]) + superclass


def _block(b: bytes) -> bytes:
    return bytes([_TC_BLOCKDATA, len(b)]) + b


def _encode(boards: dict[int, dict[int, int]], inner_name: str, pair_fmt: str) -> bytes:
    """A minimal writer for the same layout, used only to round-trip the parser.

    The first inner object carries a full class descriptor; later ones are
    written as back-references, which is what a real stream does too.
    """
    out = io.BytesIO()
    out.write(struct.pack(">HH", _MAGIC, _VERSION))
    out.write(bytes([_TC_OBJECT]) + _class_desc(_OUTER, bytes([_TC_NULL])))
    # outer handle: class desc = 0x7E0000, object = 0x7E0001
    header = struct.pack(">BBffBiBi", 0, 0, 0.5, 0.5, 0, 0, 0, len(boards))
    inner_handle = None
    first = True
    keys = list(boards)
    for i, board in enumerate(keys):
        prefix = header if first else b""
        out.write(_block(prefix + struct.pack(">i", board)))
        if inner_handle is None:
            out.write(bytes([_TC_OBJECT]) + _class_desc(inner_name, bytes([_TC_NULL])))
            inner_handle = _BASE_HANDLE + 2  # outer class, outer object, inner class
        else:
            out.write(bytes([_TC_OBJECT, _TC_REFERENCE]) + struct.pack(">i", inner_handle))
        pairs = boards[board]
        body = struct.pack(">BBffBhhBi", 0, 0, 0.5, 0.5, 0, 0, 0, 0, len(pairs))
        body += b"".join(struct.pack(pair_fmt, k, v) for k, v in pairs.items())
        out.write(bytes([_TC_BLOCKDATALONG]) + struct.pack(">i", len(body)) + body + bytes([_TC_ENDBLOCKDATA]))
        first = False
    out.write(bytes([_TC_ENDBLOCKDATA]))
    return zlib.compress(out.getvalue())


def _self_test() -> None:
    import tempfile

    boards = {5985: {pack_hand(12, 0, 12, 1): 4 * 29 + 0, pack_hand(0, 0, 0, 1): 3},
              12747: {pack_hand(7, 2, 3, 0): 4 * 15 + 2}}
    with tempfile.TemporaryDirectory() as tmp:
        p = os.path.join(tmp, "buckets.ser")
        with open(p, "wb") as f:
            f.write(_encode(boards, _INNER_SHORT, ">hh"))
        t = load(p)
        assert t.kind == "buckets" and t.game == "holdem" and t.boards == boards, t
        assert t.is_two_dimensional
        assert split_bucket(t.boards[12747][pack_hand(7, 2, 3, 0)]) == (15, 2)
        assert load(p, only=[12747]).boards == {12747: boards[12747]}

        feats = {b: {k: MAX_INT // (i + 1) for i, k in enumerate(d)} for b, d in boards.items()}
        p = os.path.join(tmp, "features.ser")
        with open(p, "wb") as f:
            f.write(_encode(feats, _INNER_INT, ">hi"))
        t = load(p)
        assert t.kind == "features" and t.boards == feats, t

        # PLO: one board, stored the way Monker keys it, read back by flop.
        flop = parse_cards("QcTs3d")
        hand_keys = {plo_hand_key(h, flop): 4 * (i % 30) + i % 4
                     for i, h in enumerate(map(list, itertools.combinations(parse_cards("AhKhJd9c8s"), 4)))}
        p = os.path.join(tmp, "omahaflop_30_4.ser")
        with open(p, "wb") as f:
            f.write(_encode({plo_flop_key(flop): hand_keys, 99: {1: 2}}, _INNER_OMAHA_SHORT, ">ih"))
        t = load(p, only=[plo_flop_key(flop)])
        assert t.game == "omaha" and t.kind == "buckets" and t.boards == {plo_flop_key(flop): hand_keys}, t

    # Holdem key helpers.
    assert unpack_hand(pack_hand(12, 3, 0, 1)) == (12, 3, 0, 1)
    assert hand_str(pack_hand(12, 3, 0, 1)) == "A2[31]"

    # PLO keys, against values read off Monker's own omahaflop_30_4.ser.
    assert plo_flop_key(parse_cards("2c2d2h")) == 4161          # trips: n = 1, 1, 1
    assert plo_flop_key(parse_cards("AhAsAc")) == 203889
    assert plo_flop_key(parse_cards("QcQdKd")) == plo_flop_key(parse_cards("KsQsQh"))  # suit relabelling
    assert unpack_plo_flop(plo_flop_key(parse_cards("QcQdKd"))) == [(10, 1), (10, 2), (11, 2)]
    assert unpack_plo_flop(plo_flop_key(parse_cards("2c8c9c"))) == [(0, 3), (6, 3), (7, 3)]
    assert plo_flop_key(example_flop(plo_flop_key(parse_cards("6h3h7d")))) == plo_flop_key(parse_cards("6h3h7d"))
    flop = parse_cards("2c9dTh")  # rainbow: n is 1 for c d h and 0 for spades
    # Ks Kc Jh 7s -> (K,1) (K,0) (J,1) (7,0): sorted by (rank, n) descending.
    assert plo_hand_key(parse_cards("KsKcJh7s"), flop) == 0xBB9544
    assert plo_class_str(0xBB9544) == "KKJ7 1010"
    # Same ranks, same n pattern, different real suits -> one key (the lossy part).
    assert plo_hand_key(parse_cards("AcKc8s7s"), flop) == plo_hand_key(parse_cards("AcKd8s7s"), flop)
    groups = plo_hands_by_key(flop)
    assert sum(len(v) for v in groups.values()) == 211876 and len(groups) == 19178
    print("monker_ser self-test OK")


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--self-test", action="store_true", help="round-trip a synthetic stream and exit")
    sub = ap.add_subparsers(dest="cmd")
    s = sub.add_parser("summary", help="boards, hands, value range, bucket layout per file")
    s.add_argument("paths", nargs="+")
    b = sub.add_parser("board", help="dump one board's hand -> value rows (board = raw key)")
    b.add_argument("path")
    b.add_argument("board", type=int)
    p = sub.add_parser("plo", help="PLO flop: hands per bucket, one bucket, or one hand's bucket")
    p.add_argument("path", help="omahaflop_30_4.ser (buckets) or omahaflop.ser / omahaflop2.ser (features)")
    p.add_argument("flop", help="e.g. QcTs3d")
    p.add_argument("--bucket", type=int, help="list the hand classes in this bucket")
    p.add_argument("--hand", help="four hole cards, e.g. AhKhJd9c: its class, bucket and bucket-mates")
    p.add_argument("--examples", type=int, default=4, help="examples per bucket / classes per listing")
    p.add_argument("--all", action="store_true", help="list every class in --bucket / --hand output")
    p.add_argument("--csv", help="write every real hand with its class and value to this file")
    v = sub.add_parser("plo-verify", help="check the PLO key scheme against a flop table")
    v.add_argument("path")
    v.add_argument("--flops", type=int, default=20, help="random flops besides one of each texture")
    v.add_argument("--seed", type=int, default=1)
    args = ap.parse_args(argv)
    try:
        _run(ap, args)
    except (ValueError, EOFError, OSError) as e:
        sys.exit(f"error: {e}")


def _run(ap: argparse.ArgumentParser, args: argparse.Namespace) -> None:
    if args.self_test:
        _self_test()
    elif args.cmd == "summary":
        _summary(args.paths)
    elif args.cmd == "board":
        _board(args.path, args.board)
    elif args.cmd == "plo":
        if args.examples < 1:
            ap.error("--examples must be at least 1")
        _plo(args)
    elif args.cmd == "plo-verify":
        _plo_verify(args.path, args.flops, args.seed)
    else:
        ap.print_help()


if __name__ == "__main__":
    main()
