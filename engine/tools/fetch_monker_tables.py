#!/usr/bin/env python3
"""Copy MonkerSolver's abstraction tables into place and check them against the manifest.

The tables are Monker's proprietary output and several gigabytes, so the
files live outside git (see `source` in engine/tools/monker-tables.json, the
manifest beside this script) and only their names, sizes and sha256 are
tracked. This script copies them
from a folder that holds them - normally the Google Drive folder, read
through Google Drive for desktop - verifying every byte on the way:

    python engine/tools/fetch_monker_tables.py                      # Drive -> engine/reference/monker/
    python engine/tools/fetch_monker_tables.py --only "omahaflop*"  # just the PLO flop tables
    python engine/tools/fetch_monker_tables.py --to ~/MonkerSolver/Tables   # restore Monker's own folder
    python engine/tools/fetch_monker_tables.py --from D:/backup/monkerTables
    python engine/tools/fetch_monker_tables.py --check ~/MonkerSolver/Tables  # verify a folder, copy nothing
    python engine/tools/fetch_monker_tables.py --self-test

With no --from it looks for the Drive folder under every Google Drive for
desktop mount it can find (Windows drive letters, macOS CloudStorage) and
under $MONKER_TABLES_SRC. A file already at the destination with the right
size and sha256 is left alone; anything else is copied to a `.part` file,
hashed while copying and renamed only if it matches.
"""
from __future__ import annotations

import argparse
import fnmatch
import glob
import hashlib
import json
import os
import shutil
import string
import sys
from pathlib import Path

ENGINE = Path(__file__).resolve().parent.parent
MANIFEST = Path(__file__).resolve().parent / "monker-tables.json"
DEFAULT_DEST = ENGINE / "reference" / "monker"
CHUNK = 1 << 24


def load_manifest(path: Path = MANIFEST) -> dict:
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def drive_candidates(manifest: dict) -> list[Path]:
    """Folders that may hold the tables, most specific first."""
    rel = manifest["source"]["google_drive_folder"]  # "My Drive/03 Poker/..."
    out: list[Path] = []
    env = os.environ.get("MONKER_TABLES_SRC")
    if env:
        out.append(Path(env).expanduser())
    if os.name == "nt":
        for letter in string.ascii_uppercase:
            out.append(Path(f"{letter}:/") / rel)
    out += [Path(p) / rel for p in glob.glob(os.path.expanduser("~/Library/CloudStorage/GoogleDrive-*"))]
    out.append(Path.home() / "Google Drive" / rel)
    return out


def find_source(manifest: dict) -> Path | None:
    for p in drive_candidates(manifest):
        try:
            if p.is_dir():
                return p
        except OSError:  # an unready drive letter
            continue
    return None


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(CHUNK):
            h.update(chunk)
    return h.hexdigest()


def matches(path: Path, entry: dict) -> bool:
    return path.is_file() and path.stat().st_size == entry["bytes"] and sha256_file(path) == entry["sha256"]


def copy_verified(src: Path, dst: Path, entry: dict) -> None:
    """Copy through a .part file, hashing as it goes; rename only on a match."""
    if src.stat().st_size != entry["bytes"]:
        raise ValueError(f"{src}: {src.stat().st_size} bytes, manifest says {entry['bytes']}")
    part = dst.with_name(dst.name + ".part")
    h = hashlib.sha256()
    with open(src, "rb") as fi, open(part, "wb") as fo:
        while chunk := fi.read(CHUNK):
            h.update(chunk)
            fo.write(chunk)
    if h.hexdigest() != entry["sha256"]:
        part.unlink()
        raise ValueError(f"{src}: sha256 does not match the manifest")
    os.replace(part, dst)
    shutil.copystat(src, dst)


def select(manifest: dict, patterns: list[str] | None) -> list[dict]:
    files = manifest["files"]
    if not patterns:
        return files
    chosen = [e for e in files if any(fnmatch.fnmatch(e["name"], p) for p in patterns)]
    if not chosen:
        raise ValueError(f"no manifest file matches {patterns}")
    return chosen


def check(folder: Path, entries: list[dict]) -> int:
    """Count files that are missing or differ. A rebuilt copy of a file Monker writes in a varying
    order (`regenerates_with_different_bytes`) is reported but not counted."""
    bad = 0
    for e in entries:
        p = folder / e["name"]
        if not p.is_file():
            print(f"missing   {e['name']}")
            bad += 1
            continue
        size = p.stat().st_size
        if size == e["bytes"] and sha256_file(p) == e["sha256"]:
            print(f"ok        {e['name']}")
            continue
        what = f"{size} bytes, manifest {e['bytes']}" if size != e["bytes"] else "same size, different sha256"
        if e.get("regenerates_with_different_bytes"):
            print(f"rebuilt   {e['name']}: {what} (expected: Monker writes this one in a varying order)")
        else:
            print(f"DIFFERS   {e['name']}: {what}")
            bad += 1
    return bad


def fetch(src: Path, dest: Path, entries: list[dict]) -> int:
    dest.mkdir(parents=True, exist_ok=True)
    failed = 0
    total = sum(e["bytes"] for e in entries)
    done = 0
    for e in entries:
        s, d = src / e["name"], dest / e["name"]
        done += e["bytes"]
        tag = f"[{done / total:6.1%}]"
        if matches(d, e):
            print(f"{tag} have      {e['name']}")
            continue
        if not s.is_file():
            print(f"{tag} MISSING   {e['name']} is not in {src}")
            failed += 1
            continue
        try:
            print(f"{tag} copying   {e['name']} ({e['bytes'] / 1e6:,.0f} MB)", flush=True)
            copy_verified(s, d, e)
        except (OSError, ValueError) as err:
            print(f"{tag} FAILED    {err}")
            failed += 1
    return failed


def _self_test() -> None:
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        t = Path(tmp)
        (t / "src").mkdir()
        payload = {"a.ser": b"alpha" * 1000, "b.ser": b"bravo"}
        for name, data in payload.items():
            (t / "src" / name).write_bytes(data)
        manifest = {"files": [{"name": n, "bytes": len(d), "sha256": hashlib.sha256(d).hexdigest()}
                              for n, d in payload.items()]}
        assert fetch(t / "src", t / "dst", manifest["files"]) == 0
        assert (t / "dst" / "a.ser").read_bytes() == payload["a.ser"]
        assert check(t / "dst", manifest["files"]) == 0
        # A corrupt source never lands at the destination.
        (t / "src" / "b.ser").write_bytes(b"BRAVO")
        (t / "dst" / "b.ser").unlink()
        assert fetch(t / "src", t / "dst", manifest["files"]) == 1
        assert not (t / "dst" / "b.ser").exists() and not (t / "dst" / "b.ser.part").exists()
        assert check(t / "dst", manifest["files"]) == 1
        assert [e["name"] for e in select(manifest, ["a*"])] == ["a.ser"]
        # A file flagged as rebuilt-in-varying-order is reported, not counted.
        (t / "dst" / "b.ser").write_bytes(b"other bytes")
        manifest["files"][1]["regenerates_with_different_bytes"] = True
        assert check(t / "dst", manifest["files"]) == 0
    # The real manifest is well formed.
    m = load_manifest()
    assert m["files"] and all(len(e["sha256"]) == 64 and e["bytes"] > 0 for e in m["files"])
    assert len({e["name"] for e in m["files"]}) == len(m["files"])
    print("fetch_monker_tables self-test OK")


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--from", dest="src", help="folder holding the tables (default: find the Drive folder)")
    ap.add_argument("--to", dest="dest", default=str(DEFAULT_DEST), help=f"destination (default {DEFAULT_DEST})")
    ap.add_argument("--only", nargs="+", metavar="GLOB", help="only these files, e.g. 'omahaflop*'")
    ap.add_argument("--check", nargs="?", const="", metavar="DIR",
                    help="verify DIR (default: the destination) against the manifest and copy nothing")
    ap.add_argument("--manifest", default=str(MANIFEST))
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args(argv)
    if args.self_test:
        _self_test()
        return
    manifest = load_manifest(Path(args.manifest))
    try:
        entries = select(manifest, args.only)
    except ValueError as e:
        sys.exit(f"error: {e}")
    if args.check is not None:
        folder = Path(os.path.expanduser(args.check or args.dest))
        sys.exit(1 if check(folder, entries) else 0)
    src = Path(os.path.expanduser(args.src)) if args.src else find_source(manifest)
    if src is None or not src.is_dir():
        sys.exit("error: no source folder. Sign Google Drive for desktop in to the account that holds\n"
                 f"  {manifest['source']['google_drive_folder']}\n"
                 f"  ({manifest['source']['url']})\n"
                 "or download that folder and pass --from <folder>, or set MONKER_TABLES_SRC.")
    print(f"from {src}\nto   {args.dest}")
    failed = fetch(src, Path(os.path.expanduser(args.dest)), entries)
    print("done" if not failed else f"{failed} file(s) failed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
