#!/usr/bin/env python3
"""Decode MonkerSolver's PLO TURN and RIVER tables (omahaturn*.ser, omahariver*.ser).

Companion to monker_ser.py (same folder), which reads the flop tables and the
holdem files. The turn/river files use a different layout:

    TIntObjectHashMap<int board, TShortShortHashMap[16] | TShortIntHashMap[16]>

Each board maps to an ARRAY of 16 maps. The array index is a 4-bit "flush
mask" and each map's i16 key is the hand's four ranks; see
engine/docs/plo-bucketing.md for the full description. Everything here reads
the tables from a path you pass; nothing from them is embedded. TABLE below is
a file such as engine/reference/monker/omahaturn_30_4.ser and TABLE_DIR the
folder holding them (engine/reference/monker, filled by fetch_monker_tables.py).

    python plo_streets.py board  TABLE 2c5c8dJd                  # turn: one board, per-mask summary
    python plo_streets.py board  TABLE 2c5c8dJd --hand AcKc7h7d  # that hand's key and value
    python plo_streets.py board  TABLE 2c5c8dJdQs --bucket 29    # river: hand classes in one bucket
    python plo_streets.py verify TABLE [--samples 12]            # regenerate key sets from real hands
    python plo_streets.py rules  TABLE_DIR turn 2c5c8dJd         # features vs buckets on boards
    python plo_streets.py turn-index 2c5c8dJd | turn-board 9331  # turn board <-> index
    python plo_streets.py --self-test
"""
from __future__ import annotations

import argparse
import collections
import itertools
import os
import random
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import monker_ser as ms  # noqa: E402

Card = tuple[int, int]
_R = "23456789TJQKA"

# ------------------------------------------------------------------ board keys

_PATTERNS = ("1111", "211", "22", "31", "4")  # turn suit patterns, in index order


def _turn_forms() -> list[tuple[str, tuple]]:
    """Every canonical turn board, in Monker's index order (16,432)."""
    multisets = lambda n: itertools.combinations_with_replacement(range(13), n)  # noqa: E731
    pairs = list(itertools.combinations(range(13), 2))
    out: list[tuple[str, tuple]] = []
    out += [("1111", m) for m in multisets(4)]
    out += [("211", (p, s)) for p in pairs for s in multisets(2)]
    out += [("22", (a, b)) for i, a in enumerate(pairs) for b in pairs[i:]]
    out += [("31", (t, x)) for t in itertools.combinations(range(13), 3) for x in range(13)]
    out += [("4", q) for q in itertools.combinations(range(13), 4)]
    return out


_TURN_FORMS = _turn_forms()
_TURN_INDEX = {f: i for i, f in enumerate(_TURN_FORMS)}


def _turn_form(board: list[Card]) -> tuple[str, tuple]:
    by: dict[int, list[int]] = collections.defaultdict(list)
    for r, s in board:
        by[s].append(r)
    groups = sorted((tuple(sorted(v)) for v in by.values()), key=lambda g: (-len(g), g))
    sizes = "".join(str(len(g)) for g in groups)
    if sizes == "1111":
        return sizes, tuple(sorted(r for r, _ in board))
    if sizes == "211":
        return sizes, (groups[0], tuple(sorted(groups[1] + groups[2])))
    if sizes == "22":
        return sizes, (groups[0], groups[1])
    if sizes == "31":
        return sizes, (groups[0], groups[1][0])
    return sizes, groups[0]


def turn_index(board: list[Card]) -> int:
    """The omahaturn* board key: an index 0..16431 over canonical turn boards."""
    if len(board) != 4:
        raise ValueError("a turn board has four cards")
    return _TURN_INDEX[_turn_form(board)]


def turn_board(index: int) -> list[Card]:
    """One real board for a turn index; suited groups get c, d, ... in order."""
    pat, f = _TURN_FORMS[index]
    if pat == "1111":
        return [(r, s) for s, r in enumerate(f)]
    if pat == "211":
        return [(f[0][0], 0), (f[0][1], 0), (f[1][0], 1), (f[1][1], 2)]
    if pat == "22":
        return [(f[0][0], 0), (f[0][1], 0), (f[1][0], 1), (f[1][1], 1)]
    if pat == "31":
        return [(r, 0) for r in f[0]] + [(f[1], 1)]
    return [(r, 0) for r in f]


def _flush_suits(board: list[Card]) -> set[int]:
    """Suits that matter for hand keys: >= 2 board cards on the turn, >= 3 on the river."""
    need = 2 if len(board) == 4 else 3
    return {s for s, c in collections.Counter(s for _, s in board).items() if c >= need}


def river_key(board: list[Card]) -> int:
    """The omahariver* board key: five 6-bit (rank << 2 | in_flush_suit), ascending."""
    if len(board) != 5:
        raise ValueError("a river board has five cards")
    flush = _flush_suits(board)
    key = 0
    for r, f in sorted((r, int(s in flush)) for r, s in board):
        key = key << 6 | r << 2 | f
    return key


def unpack_river_key(key: int) -> list[tuple[int, int]]:
    return [((key >> (6 * i)) >> 2 & 0xF, (key >> (6 * i)) & 3) for i in reversed(range(5))]


def river_board(key: int) -> list[Card]:
    """One real board for a river key: flush-suit cards in clubs, the rest spread so no other suit has 3."""
    cs = unpack_river_key(key)
    flagged = [(r, 0) for r, f in cs if f]
    plain = [r for r, f in cs if not f]
    pool = (1, 2, 3) if flagged else (0, 1, 2, 3)
    for suits in itertools.product(pool, repeat=len(plain)):
        board = flagged + list(zip(plain, suits))
        if len(set(board)) == 5 and not (_flush_suits(board) - ({0} if flagged else set())):
            return board
    raise ValueError(f"no board has river key {key}")


def board_key(board: list[Card]) -> int:
    return turn_index(board) if len(board) == 4 else river_key(board)


# ------------------------------------------------------------------ hand keys

def hand_key(hand: list[Card], board: list[Card]) -> tuple[int, int]:
    """(mask, rank key) of four hole cards on a turn or river board.

    Each card is flagged when its suit is a flush suit of the board (see
    _flush_suits). Cards sort by (rank, flag) descending; the rank key is the
    four rank nibbles in that order and the mask has bit 3 for the first card
    down to bit 0 for the last.
    """
    if len(hand) != 4:
        raise ValueError("a PLO hand has four cards")
    flush = _flush_suits(board)
    cs = sorted(((r, int(s in flush)) for r, s in hand), reverse=True)
    key = mask = 0
    for r, f in cs:
        key = key << 4 | r
        mask = mask << 1 | f
    return mask, key


def class_str(mask: int, key: int) -> str:
    """'AK77 1100': ranks, then which of those cards are in a flush suit."""
    ranks = [(key >> s) & 0xF for s in (12, 8, 4, 0)]
    return "".join(_R[r] for r in ranks) + " " + f"{mask:04b}"


def hands_by_key(board: list[Card]) -> dict[tuple[int, int], list[tuple[Card, ...]]]:
    deck = [(r, s) for r in range(12, -1, -1) for s in range(4) if (r, s) not in board]
    out: dict[tuple[int, int], list] = collections.defaultdict(list)
    for h in itertools.combinations(deck, 4):
        out[hand_key(list(h), board)].append(h)
    return out


# ------------------------------------------------------------------ file reading

class _Reader(ms._Reader):
    def value(self):
        t = self.peek()
        if t == ms._TC_NULL:
            self.p += 1
            return None
        if t == ms._TC_ARRAY:
            self.p += 1
            desc = self.class_desc()
            self.handles.append(("array", desc["name"]))
            return ("array", desc["name"], [self.value() for _ in range(self.i32())])
        if t == ms._TC_REFERENCE:
            raise ValueError("unexpected back-reference to a whole object")
        return self.obj()


_FMT = {"TShortShortHashMap": (">hh", "buckets"), "TShortIntHashMap": (">hi", "features")}


def iter_boards(path: str):
    """Stream (board key, kind, {mask: {rank key: value}}) for every board of a turn/river table."""
    r = _Reader(ms._zlib_chunks(path))
    if r.u16() != ms._MAGIC or r.u16() != ms._VERSION or r.u8() != ms._TC_OBJECT:
        raise ValueError(f"{path}: not a Java serialization stream")
    desc = r.class_desc()
    if desc is None or desc["name"] != ms._OUTER:
        raise ValueError(f"{path}: outer map is {desc and desc['name']}")
    r.handles.append(("obj", desc["name"]))
    pending = b""
    while True:
        b = r.block()
        if b is not None:
            pending = (pending + b)[-4:]
            continue
        if r.peek() == ms._TC_ENDBLOCKDATA:
            return
        (board,) = struct.unpack(">i", pending)
        pending = b""
        v = r.value()
        if not v or v[0] != "array":
            raise ValueError(f"{path}: board {board} is not an array of maps; flop tables are read by monker_ser.py")
        maps, kind = {}, ""
        for mask, el in enumerate(v[2]):
            if el is None:
                continue
            name, items = el
            fmt, kind = _FMT[name.rsplit(".", 1)[-1]]
            pairs = ms._split_pairs(b"".join(x for x in items if isinstance(x, bytes)), fmt)
            maps[mask] = {k & 0xFFFF: x for k, x in pairs}
        yield board, kind, maps


def load(path: str, only) -> tuple[str, dict[int, dict[int, dict[int, int]]]]:
    wanted = set(only)
    kind, out = "", {}
    for board, k, maps in iter_boards(path):
        kind = k or kind
        if board in wanted:
            out[board] = maps
            if len(out) == len(wanted):
                break
    return kind, out


# ------------------------------------------------------------------ CLI

def _value(kind: str, v: int, street: str) -> str:
    if kind == "features":
        return f"{v / ms.MAX_INT:.6f}"
    if street == "turn":
        return f"bucket {v} (strength {v >> 2}, tier {v & 3})"
    return f"bucket {v}"


def _board(args) -> None:
    board = ms.parse_cards(args.board)
    street = "turn" if len(board) == 4 else "river"
    key = board_key(board)
    kind, got = load(args.path, [key])
    if key not in got:
        sys.exit(f"board key {key} not in {args.path}")
    maps = got[key]
    groups = hands_by_key(board)
    print(f"{os.path.basename(args.path)}  {street} {ms.cards_str(board)}  board key {key}  "
          f"({len(groups):,} hand classes, {sum(map(len, groups.values())):,} hands)")
    if args.hand:
        hand = ms.parse_cards(args.hand)
        mask, hk = hand_key(hand, board)
        v = maps[mask][hk]
        print(f"{ms.cards_str(hand)} -> class {class_str(mask, hk)} ({len(groups[(mask, hk)])} hands), {_value(kind, v, street)}")
        if kind != "buckets":
            return
        args.bucket = v
    if args.bucket is not None:
        ks = [k for k in groups if maps[k[0]][k[1]] == args.bucket]
        ks.sort(key=lambda k: -len(groups[k]))
        print(f"bucket {args.bucket}: {len(ks)} classes, {sum(len(groups[k]) for k in ks):,} hands")
        for k in ks[: args.examples]:
            print(f"  {class_str(*k)}  {len(groups[k]):>5}  {ms.cards_str(groups[k][0])}")
        return
    print("mask  keys  values")
    for mask in range(16):
        d = maps.get(mask, {})
        if d:
            print(f"{mask:04b}  {len(d):>4}  {min(d.values())}..{max(d.values())}")


def _verify(args) -> None:
    rng = random.Random(args.seed)
    name = os.path.basename(args.path)
    if "turn" in name:
        idx = sorted({0, 16431} | set(rng.sample(range(16432), args.samples)))
        boards = {i: turn_board(i) for i in idx}
    else:
        deck = [(r, s) for r in range(13) for s in range(4)]
        boards = {}
        while len(boards) < args.samples:
            b = rng.sample(deck, 5)
            boards[river_key(b)] = b
    _, got = load(args.path, boards)
    bad = 0
    for key, board in boards.items():
        maps = got.get(key)
        gen: dict[int, set[int]] = collections.defaultdict(set)
        for mask, hk in hands_by_key(board):
            gen[mask].add(hk)
        ok = maps is not None and all(gen.get(m, set()) == set(maps.get(m, {})) for m in range(16))
        bad += not ok
        print(f"{'ok  ' if ok else 'FAIL'} {key:>10}  {ms.cards_str(board)}")
    print(f"{len(boards) - bad}/{len(boards)} boards: every hand's key, and nothing else, is in the table")
    sys.exit(1 if bad else 0)


def _rules(args) -> None:
    """Feature files vs the bucket file on given boards: is f2 in [f1^2, f1]; how strength and tier follow."""
    names = {"flop": ("omahaflop.ser", "omahaflop2.ser", "omahaflop_30_4.ser"),
             "turn": ("omahaturn.ser", "omahaturn2.ser", "omahaturn_30_4.ser"),
             "river": ("omahariver.ser", None, "omahariver_30.ser")}[args.street]
    boards = [ms.parse_cards(b) for b in args.boards]

    def read(fname):
        if fname is None:
            return None
        path = os.path.join(args.dir, fname)
        if args.street == "flop":
            keys = [ms.plo_flop_key(b) for b in boards]
            t = ms.load(path, only=keys)
            return {k: {0: d} for k, d in t.boards.items()}
        return load(path, [board_key(b) for b in boards])[1]

    f1, f2, bk = (read(n) for n in names)
    two_d = args.street != "river"
    for b in boards:
        key = ms.plo_flop_key(b) if args.street == "flop" else board_key(b)
        rows = [(f1[key][m][k] / ms.MAX_INT, f2[key][m][k] / ms.MAX_INT if f2 else None, v)
                for m, d in bk[key].items() for k, v in d.items()]
        x = [r[0] for r in rows]
        lo, hi = min(x), max(x)
        strength = (lambda v: v >> 2) if two_d else (lambda v: v)
        by = collections.defaultdict(list)
        for a, c, v in rows:
            by[strength(v)].append((a, c, v))
        ranges = sorted((s, min(r[0] for r in g), max(r[0] for r in g)) for s, g in by.items())
        overlap = sum(1 for p, q in zip(ranges, ranges[1:]) if q[1] < p[2] - 1e-9)
        rel = sum(1 for a, _, v in rows if min(29, int((a - lo) / (hi - lo) * 30)) == strength(v))
        ab = sum(1 for a, _, v in rows if min(29, int(a * 30)) == strength(v))
        print(f"{ms.cards_str(b)}: {len(rows)} keys, f1 {lo:.4f}..{hi:.4f}; {len(by)} strength buckets, "
              f"{overlap} overlapping f1 ranges")
        print(f"  strength = floor(30*f1) for {ab}/{len(rows)}; = floor(30*(f1-min)/(max-min)) for {rel}/{len(rows)}")
        if f2:
            out = sum(1 for a, c, _ in rows if not (a * a - 1e-6 <= c <= a + 1e-6))
            inv = pairs = 0
            for g in by.values():
                g = sorted(g, key=lambda r: r[1])
                for p, q in zip(g, g[1:]):
                    pairs += 1
                    inv += (p[2] & 3) > (q[2] & 3) and q[1] > p[1]
            print(f"  f2 outside [f1^2, f1]: {out};  tier inversions when sorted by f2 within a strength bucket: {inv}/{pairs}")
            if args.cuts:
                # Where tier t ends and t+1 begins in f2, per strength bucket: compare across boards.
                for s in sorted(by):
                    g = by[s]
                    edges = []
                    for t in range(3):
                        below = [r[1] for r in g if (r[2] & 3) <= t]
                        above = [r[1] for r in g if (r[2] & 3) > t]
                        if below and above:
                            edges.append(f"t{t}|t{t + 1} in [{max(below):.4f}, {min(above):.4f}]")
                    print(f"    strength {s:2d}: " + ("  ".join(edges) or "one tier"))


_KNOWN_TURN = {31: "Ts4h2d2c", 1831: "Kh3c2d2c", 9331: "Jd8c5d2c", 11931: "AdQdKc9c", 12031: "8d6c3c2c",
               15631: "KcQcTc7d", 15731: "Tc5c3c2c", 16431: "AcKcQcJc"}


def _self_test() -> None:
    assert len(_TURN_FORMS) == 16432 and len(_TURN_INDEX) == 16432
    for i in range(16432):
        assert turn_index(turn_board(i)) == i
    for i, s in _KNOWN_TURN.items():  # indices whose boards were recovered from omahaturn_30_4.ser
        assert turn_index(ms.parse_cards(s)) == i, (i, s)
    # suit relabelling does not change the index
    assert turn_index(ms.parse_cards("Jh8d5h2d")) == 9331
    # river keys read off omahariver_30.ser
    assert river_key(ms.parse_cards("2cKcAc2dAd")) == 449585
    assert river_key(ms.parse_cards("9cTcTdThKd")) == 478283820
    assert unpack_river_key(4) == [(0, 0)] * 4 + [(1, 0)]
    assert river_key(river_board(86299996)) == 86299996
    # hand keys: on 2c5c8dJd (two flush suits) a card of either suit is flagged
    b = ms.parse_cards("2c5c8dJd")
    assert hand_key(ms.parse_cards("AcKc7h7d"), b) == (0b1110, 0xCB55)
    assert class_str(0b1110, 0xCB55) == "AK77 1110"
    # lossy: two clubs (a flush draw) and a club plus a diamond (none) share one key
    assert hand_key(ms.parse_cards("AcKc7h7s"), b) == hand_key(ms.parse_cards("AcKd7h7s"), b) == (0b1100, 0xCB55)
    # a flagged card sorts before an unflagged card of the same rank
    assert hand_key(ms.parse_cards("AhAc3s4s"), ms.parse_cards("2c5c9cJd")) == (0b1000, 0xCC21)
    # river: 4 + 4 + C(47,4) check of the deck
    rb = ms.parse_cards("2c7cQc3dAd")
    assert sum(len(v) for v in hands_by_key(rb).values()) == 178365
    print("plo_streets self-test OK")


def main(argv=None) -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--self-test", action="store_true")
    sub = ap.add_subparsers(dest="cmd")
    p = sub.add_parser("board", help="one turn/river board: per-mask summary, a hand's value, or a bucket's classes")
    p.add_argument("path")
    p.add_argument("board", help="4 cards (turn) or 5 cards (river), e.g. 2c5c8dJd")
    p.add_argument("--hand")
    p.add_argument("--bucket", type=int)
    p.add_argument("--examples", type=int, default=20)
    v = sub.add_parser("verify", help="regenerate every hand's key on sampled boards and compare")
    v.add_argument("path")
    v.add_argument("--samples", type=int, default=12)
    v.add_argument("--seed", type=int, default=1)
    r = sub.add_parser("rules", help="relate the feature files to the bucket file on some boards")
    r.add_argument("dir", help="folder holding the omaha*.ser files")
    r.add_argument("street", choices=["flop", "turn", "river"])
    r.add_argument("boards", nargs="+")
    r.add_argument("--cuts", action="store_true", help="print the f2 interval between tiers for every strength bucket")
    ti = sub.add_parser("turn-index", help="cards -> omahaturn board key")
    ti.add_argument("board")
    tb = sub.add_parser("turn-board", help="omahaturn board key -> one real board")
    tb.add_argument("index", type=int)
    args = ap.parse_args(argv)
    try:
        if args.self_test:
            _self_test()
        elif args.cmd == "board":
            _board(args)
        elif args.cmd == "verify":
            _verify(args)
        elif args.cmd == "rules":
            _rules(args)
        elif args.cmd == "turn-index":
            print(turn_index(ms.parse_cards(args.board)))
        elif args.cmd == "turn-board":
            print(ms.cards_str(turn_board(args.index)))
        else:
            ap.print_help()
    except (ValueError, EOFError, OSError, KeyError) as e:
        sys.exit(f"error: {e}")


if __name__ == "__main__":
    main()
