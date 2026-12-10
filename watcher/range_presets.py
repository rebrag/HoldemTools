"""Range presets: a job whose seat names a stored range instead of carrying one.

A preflop solver's Pot-Limit Omaha range, written out hand by hand, is about a
megabyte. That is far past what an upload carries (the API caps a typed range
at 16 KB), so the site keeps such ranges in storage as presets and an upload
names one. The API resolves the name when the job is queued
(backend/Services/RangePresets.cs), so the tree this worker reads holds, for
such a seat,

    {"seat": "BTN", "stack": 8000,
     "preset": {"id": "...", "sha256": "<64 hex>", "name": "...", ...}}

in place of a `range`. The SHA-256 is of the range text and is the name of its
blob, so the job is tied to the range as it was when it was queued: a preset
edited or deleted afterwards changes nothing here.

What this module does with it is the engine's own mechanism, nothing new: it
fetches the text, checks it against the hash, writes it beside the job's
config as `ranges/{sha}.txt` and gives the seat `"range": "@file:ranges/{sha}.txt"`,
which the engine reads at load (engine/src/config/config.cpp). The text is
every hand written out in the engine's range grammar, which it reads as an
index per hand rather than a scan per entry.

Pure apart from the file system it is handed and the two directories it is
told to write in.
"""

from __future__ import annotations

import copy
import gzip
import hashlib
import os
import re
import tempfile
from typing import Any, Dict, List, Mapping, Optional, Tuple

BASE = "rangepresets"
_SHA_RE = re.compile(r"^[0-9a-f]{64}$")
# What a stored range is written in: cards, the colon and digits of a weight,
# commas. Anything else is not a range this site stored.
_TEXT_RE = re.compile(r"^[2-9TJQKAcdhs:.,01]+$")
# Room for every hand there is, written out with a weight (270,725 x ~16).
MAX_TEXT_BYTES = 8 * 1024 * 1024


class PresetError(Exception):
    """A preset the job names could not be turned into a range. The message
    is the job's error."""


def blob_path(game: str, sha256: str) -> str:
    return f"{BASE}/{game}/ranges/{sha256}.txt.gz"


def names_preset(engine_tree: Mapping[str, Any]) -> bool:
    """Whether any seat of the tree names a preset."""
    players = engine_tree.get("players")
    return isinstance(players, list) and any(isinstance(p, dict) and "preset" in p for p in players)


def _check(text: str, sha256: str, where: str) -> str:
    if hashlib.sha256(text.encode("utf-8")).hexdigest() != sha256:
        raise PresetError(f"the range preset {where} does not match its own hash, so it was not used")
    if not _TEXT_RE.match(text):
        raise PresetError(f"the range preset {where} is not a list of hands, so it was not used")
    return text


def fetch(fs: Any, game: str, sha256: str, cache_dir: Optional[str] = None) -> str:
    """The range text a hash names: from this machine's cache when it is
    there and still matches, else from storage (and then into the cache).
    Raises PresetError when it cannot be had or is not what the hash says."""
    if not _SHA_RE.match(sha256 or ""):
        raise PresetError("the job names a range preset by something that is not a SHA-256")
    cached = os.path.join(cache_dir, f"{sha256}.txt") if cache_dir else None
    if cached and os.path.isfile(cached):
        try:
            with open(cached, "r", encoding="utf-8", newline="") as f:
                return _check(f.read(), sha256, sha256[:12])
        except (OSError, PresetError):
            pass  # a damaged copy is fetched again and written over

    path = blob_path(game, sha256)
    try:
        packed = fs.get_file_client(path).download_file().readall()
    except Exception as e:  # noqa: BLE001 - any storage failure is the same answer
        raise PresetError(f"could not fetch the range preset {path}: {e}") from e
    try:
        raw = gzip.decompress(packed)
    except (OSError, EOFError) as e:
        raise PresetError(f"the range preset {path} is not a gzip file: {e}") from e
    if len(raw) > MAX_TEXT_BYTES:
        raise PresetError(f"the range preset {path} is larger than any range can be")
    text = _check(raw.decode("utf-8", errors="replace"), sha256, path)

    if cached:
        # Written whole or not at all: two solve slots may want the same range.
        os.makedirs(cache_dir, exist_ok=True)  # type: ignore[arg-type]
        fd, tmp = tempfile.mkstemp(prefix=f".{sha256[:12]}-", dir=cache_dir)
        try:
            with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
                f.write(text)
            os.replace(tmp, cached)
        except OSError:
            try:
                os.remove(tmp)
            except OSError:
                pass
    return text


def resolve(engine_tree: Dict[str, Any], *, fs: Any, run_dir: str,
            cache_dir: Optional[str] = None) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    """The tree with every preset turned into a range file beside the job's
    config, and which presets those were: `[{seat, id, sha256, name}]`, for
    solve.json. A tree that names none comes back as it was, with `[]`.

    The input is not modified."""
    if not names_preset(engine_tree):
        return engine_tree, []
    tree = copy.deepcopy(engine_tree)
    game = tree.get("game") or "nlhe"
    used: List[Dict[str, Any]] = []
    for player in tree["players"]:
        if not isinstance(player, dict) or "preset" not in player:
            continue
        preset = player.pop("preset")
        seat = player.get("seat")
        if "range" in player:
            raise PresetError(f"seat {seat} has both a range and a range preset")
        if not isinstance(preset, dict):
            # A bare id is what the page sends and the API resolves; one that
            # reaches a worker was stored by an API that did not.
            raise PresetError(f"seat {seat} names a range preset the API did not resolve to a range")
        sha256 = preset.get("sha256")
        text = fetch(fs, game, sha256 if isinstance(sha256, str) else "", cache_dir)
        ranges_dir = os.path.join(run_dir, "ranges")
        os.makedirs(ranges_dir, exist_ok=True)
        with open(os.path.join(ranges_dir, f"{sha256}.txt"), "w", encoding="utf-8", newline="") as f:
            f.write(text)
        # Relative to the config, which is written into run_dir.
        player["range"] = f"@file:ranges/{sha256}.txt"
        used.append({"seat": seat, "id": preset.get("id"), "sha256": sha256, "name": preset.get("name")})
    return tree, used
