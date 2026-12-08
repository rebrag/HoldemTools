"""Tabulate a solved PLO flop for a side-by-side with another solver: every
flop decision's action frequencies and both seats' EVs, a few turns after the
flop is checked through and after a bet is called, and what a list of named
hands does at the three flop decisions that matter most.

    python tools/plo_flop_report.py <engine.exe> <artifact.hta> [--json out.json]
        [--turn-cards 2s,7h,Kd] [--hands "top set=KsKd7c2s,air=8s7s3d2c"]

It reads the artifact through `engine spot`, one process per document, so it
says exactly what `/plo` would show. EVs are `engine spot`'s: the seat's share
of the pot at that decision, in the artifact's display units (big blinds for a
tree from /solver), with whatever the seat has put in since the root counted
as part of the pot it is contesting. A fold is therefore 0, and the two seats'
EVs at a decision add up to its pot. The default hands are for Kh 9h 4c
(`configs/plo_flop_spr4_pot.json`, docs/plo-flop-vs-monker.md).
"""
import argparse
import json
import subprocess
import sys


def spot(exe, hta, response, flop="", turn="", river="", board="", limit=None, weight_from=None, zero=False):
    cmd = [exe, "spot", hta, "--response", response, "--compact"]
    if flop:
        cmd += ["--flop-actions", flop]
    if turn:
        cmd += ["--turn-actions", turn]
    if river:
        cmd += ["--river-actions", river]
    if board:
        cmd += ["--board", board]
    if limit is not None:
        cmd += ["--limit", str(limit)]
    if weight_from is not None:
        cmd += ["--weight-from", str(weight_from)]
    if zero:
        cmd += ["--show-zero-action-combos"]
    out = subprocess.run(cmd, capture_output=True, text=True)
    if out.returncode != 0:
        raise RuntimeError(f"{' '.join(cmd)}: {out.stderr.strip() or out.stdout.strip()}")
    return json.loads(out.stdout)


def cards(hand):
    return frozenset(hand[i:i + 2] for i in range(0, len(hand), 2))


# Hands to read side by side on Kh 9h 4c: one of each kind of holding.
NAMED = [
    ("top set, nut flush draw", "AhKsKdQh"),
    ("top set, no draw", "KsKd7c2s"),
    ("middle set", "9s9dAc5s"),
    ("bottom set", "4s4dAc8s"),
    ("top two pair", "KsQd9s3c"),
    ("aces, nut flush draw", "AhAs7h2c"),
    ("aces, no draw", "AsAd7c2s"),
    ("nut flush draw and a wrap", "AhQhJsTd"),
    ("wrap, no flush draw", "QsJsTd8c"),
    ("bare nut flush draw", "Ah5h8s2c"),
    ("king-high flush draw", "QhJh6s2c"),
    ("top pair, weak kicker", "Ks8d6s2c"),
    ("gutshot, nothing else", "JsTs6d2c"),
    ("air", "8s7s3d2c"),
]


def decision(exe, hta, **at):
    tree = spot(exe, hta, "next-actions", **at)["next_actions"]
    sol = spot(exe, hta, "plo", limit=0, **at)
    rep = spot(exe, hta, "players", **at)["players_report"]
    game = tree["game"]
    return {
        "actor": game["active_position"],
        "pot": float(game["pot"]),
        "actions": [
            {
                "code": s["action"]["code"],
                "name": s["action"]["display_name"],
                "allin": s["action"]["allin"],
                "frequency": s["overall_frequency"],
                "ends_street": a["action"]["next_street"],
                "ends_hand": a["action"]["is_hand_end"] or a["action"]["is_showdown"],
            }
            for s, a in zip(sol["action_solutions"], tree["available_actions"])
        ],
        "ev": {p["player"]["position"]: p["ev"] for p in rep},
    }


def walk_street(exe, hta, key, base):
    """Every decision of one street, breadth first. `key` is the argument the
    street's line goes in; `base` the arguments that address the street."""
    out, queue = {}, [""]
    while queue:
        line = queue.pop(0)
        node = decision(exe, hta, **base, **{key: line})
        out[line or "(root)"] = node
        for a in node["actions"]:
            if a["ends_street"] or a["ends_hand"]:
                continue
            queue.append(f"{line}-{a['code']}" if line else a["code"])
    return out


def fmt(node):
    acts = "  ".join(f"{a['code']} {100 * a['frequency']:.1f}%" for a in node["actions"])
    ev = "  ".join(f"{k} {v:.3f}" if v is not None else f"{k} -" for k, v in node["ev"].items())
    return f"{node['actor']:>4} | pot {node['pot']:>6.1f} | {acts:<38} | EV {ev}"


def main():
    ap = argparse.ArgumentParser(description=__doc__.strip().splitlines()[0])
    ap.add_argument("exe")
    ap.add_argument("hta")
    ap.add_argument("--json", help="also write everything as JSON here")
    ap.add_argument("--turn-cards", default="2s,7h,Kd", help="turn cards to walk, comma separated")
    ap.add_argument("--hands", help="name=hand pairs, comma separated, in place of the default list")
    args = ap.parse_args()
    exe, hta = args.exe, args.hta
    named = NAMED
    if args.hands:
        named = [tuple(p.split("=", 1)) for p in args.hands.split(",")]

    board = spot(exe, hta, "next-actions")["next_actions"]["game"]["board"]
    report = {"board": board, "flop": walk_street(exe, hta, "flop", {})}
    print(f"FLOP {board}")
    for line, node in report["flop"].items():
        print(f"  {line:<14} {fmt(node)}")

    # Turns: after a checked flop and after the first bet size is called.
    root_codes = [a["code"] for a in report["flop"]["(root)"]["actions"]]
    bets = [c for c in root_codes if c.startswith("R")]
    flop_lines = ["X-X"] + ([f"{bets[0]}-C"] if bets else [])
    report["turns"] = {}
    for flop_line in flop_lines:
        for card in [c for c in args.turn_cards.split(",") if c]:
            base = {"flop": flop_line, "board": board + card}
            try:
                turn = walk_street(exe, hta, "turn", base)
            except RuntimeError as e:
                print(f"TURN {flop_line} {card}: {e}")
                continue
            report["turns"][f"{flop_line} {card}"] = turn
            print(f"TURN after {flop_line}, {card}")
            for line, node in turn.items():
                print(f"  {line:<14} {fmt(node)}")

    # Named hands, at the three flop decisions that matter most: what each
    # does and what each action is worth to it.
    report["named_hands"] = {}
    spots = [("first to act", ""), ("after a check", "X")] + ([("facing a bet", bets[0])] if bets else [])
    for label, flop_line in spots:
        sol = spot(exe, hta, "plo", flop=flop_line, limit=300000, weight_from=0, zero=True)
        by_hand = {}
        for s in sol["action_solutions"]:
            for h in s["hands"]:
                by_hand.setdefault(cards(h["hand"]), {})[s["action"]["code"]] = (h["frequency"], h["ev"])
        codes = [s["action"]["code"] for s in sol["action_solutions"]]
        actor = report["flop"][flop_line or "(root)"]["actor"]
        print(f"HANDS, {actor} {label}: " + " / ".join(codes) + "  (frequency %, EV)")
        table = {}
        for name, hand in named:
            row = by_hand.get(cards(hand))
            if row is None:
                print(f"  {hand}  {name:<28} not in range")
                continue
            table[hand] = {c: row.get(c) for c in codes}
            cells = "  ".join(
                f"{c} {100 * row[c][0]:5.1f}% {('%7.2f' % row[c][1]) if row[c][1] is not None else '      -'}"
                if c in row else f"{c}     -" for c in codes)
            print(f"  {hand}  {name:<28} {cells}")
        report["named_hands"][f"{actor} {label}"] = table
    if args.json:
        with open(args.json, "w") as f:
            json.dump(report, f, indent=1)


if __name__ == "__main__":
    main()
