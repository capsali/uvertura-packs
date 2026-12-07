#!/usr/bin/env python3
# SPDX-License-Identifier: CC0-1.0
"""Check the entry files in packs/ and build the site: index.json plus a copy of every entry file.

    python3 tools/build_index.py check            # validate only (pull requests)
    python3 tools/build_index.py build --out site  # validate, then write site/index.json and site/packs/

The rules match the Uvertura client (core/internal/community): an entry is refused by the client for the same
reasons, so a file that passes here is usable there. Standard library only.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import sys
import time
import unicodedata
from pathlib import Path
from urllib.parse import urlsplit

INDEX_SCHEMA = "uvertura.index/v1"
ENTRY_SCHEMA = "uvertura.index-entry/v1"
MAX_ENTRY = 1 << 20  # bytes, as the client reads them
MAX_INDEX = 8 << 20
MAX_ITEMS = 50  # per game; a theme list, not an album

GAME_KEY = re.compile(r"^[a-z0-9][a-z0-9-]{0,99}$")
YOUTUBE_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")
KH_SLUG = re.compile(r"^[a-z0-9-]+$")
STATUSES = ("curated", "rated", "uncurated")
ENTRY_KEYS = {"schema", "gameKey", "ids", "names", "items", "ratings"}
ITEM_KEYS = {"ref", "title", "durationMs", "startMs", "endMs", "loop", "gainDb", "loudnessLufs", "enabled", "status",
             "rating", "contributors"}
LOOP_KEYS = {"startMs", "endMs", "fadeInMs", "fadeOutMs", "repeat", "crossfade"}


class Problems:
    def __init__(self) -> None:
        self.errors: list[str] = []
        self.warnings: list[str] = []

    def error(self, where: str, msg: str) -> None:
        self.errors.append(f"{where}: {msg}")

    def warn(self, where: str, msg: str) -> None:
        self.warnings.append(f"{where}: {msg}")


def normalize(name: str) -> str:
    """Doc 09 §Names: strip ™®©, NFKC, lowercase, every non-letter/digit → space, collapse."""
    for mark in "™®©":
        name = name.replace(mark, "")
    name = unicodedata.normalize("NFKC", name).lower()
    name = "".join(c if c.isalnum() else " " for c in name)
    return " ".join(name.split())


def is_int(v: object) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def is_num(v: object) -> bool:
    return (isinstance(v, (int, float))) and not isinstance(v, bool)


def rel_path_ok(p: str) -> bool:
    if p.startswith("/") or p.endswith("/") or "\\" in p:
        return False
    return all(seg not in ("", ".", "..") for seg in p.split("/"))


def check_ref(ref: object) -> str | None:
    """Returns why a ref is refused, or None. Only youtube:, soundtrack:, khinsider: and url:https refs (F-39 rule 10),
    in canonical form: no '@', no control characters, no percent-encoding."""
    if not isinstance(ref, str) or ":" not in ref:
        return "not a source reference"
    provider, rid = ref.split(":", 1)
    if provider in ("local", "subsonic", "jellyfin", "plex", "import", "radio"):
        return f"{provider} refs are personal or not songs; they cannot be shared"
    if provider not in ("youtube", "soundtrack", "khinsider", "url"):
        return f"unknown provider {provider!r}"
    if not rid or "@" in rid or "%" in rid or any(ord(c) < 0x20 or ord(c) == 0x7F for c in rid):
        return "the id is empty or has '@', '%' or control characters"
    if unicodedata.normalize("NFC", rid) != rid:
        return "the id is not NFC"
    if provider == "youtube":
        return None if YOUTUBE_ID.match(rid) else "a YouTube id has 11 characters A-Z a-z 0-9 _ -"
    if provider == "soundtrack":
        appid, _, rel = rid.partition("/")
        if not appid.isdigit() or not appid.isascii() or not rel or not rel_path_ok(rel):
            return "soundtrack refs are <appid>/<relative path>"
        return None
    if provider == "khinsider":
        slug, _, file = rid.partition("/")
        if not KH_SLUG.match(slug) or not file or "/" in file:
            return "khinsider refs are <albumSlug>/<file>"
        return None
    if provider == "url":
        u = urlsplit(rid)
        if u.scheme != "https" or not u.hostname or u.fragment or " " in rid:
            return "url refs must be https addresses without a fragment"
        return None
    return f"unknown provider {provider!r}"


def check_rating(where: str, r: object, p: Problems) -> None:
    if not isinstance(r, dict) or set(r) != {"n", "mean"} or not is_int(r["n"]) or r["n"] < 0 or not is_num(r["mean"]) \
            or not 1 <= r["mean"] <= 5:
        p.error(where, "a rating is {n: whole number ≥ 0, mean: 1…5}")


def check_item(where: str, it: object, p: Problems) -> None:
    if not isinstance(it, dict):
        p.error(where, "an item is an object")
        return
    extra = set(it) - ITEM_KEYS
    if "audio" in extra or "sha256" in extra:
        p.error(where, "the index holds references only, never audio")
        extra -= {"audio", "sha256"}
    if extra:
        p.error(where, f"unknown fields {sorted(extra)}")
    for k in ("ref", "title", "startMs", "endMs", "gainDb", "status"):
        if k not in it:
            p.error(where, f"{k} is missing")
    if "ref" in it and (why := check_ref(it["ref"])):
        p.error(where, why)
    if "title" in it and (not isinstance(it["title"], str) or not it["title"].strip()):
        p.error(where, "title is text")
    for k in ("startMs", "endMs", "durationMs"):
        if k in it and (not is_int(it[k]) or it[k] < 0):
            p.error(where, f"{k} is a whole number ≥ 0")
    if is_int(it.get("startMs")) and is_int(it.get("endMs")) and it["endMs"] and it["endMs"] <= it["startMs"]:
        p.error(where, "endMs must be after startMs (0 = to the end)")
    if "gainDb" in it and (not is_num(it["gainDb"]) or not -40 <= it["gainDb"] <= 12):
        p.error(where, "gainDb is in -40…12")
    if "loudnessLufs" in it and not is_num(it["loudnessLufs"]):
        p.error(where, "loudnessLufs is a number")
    if "enabled" in it and not isinstance(it["enabled"], bool):
        p.error(where, "enabled is true or false")
    if "status" in it and it["status"] not in STATUSES:
        p.error(where, f"status is one of {', '.join(STATUSES)}")
    if it.get("rating") is not None:
        check_rating(where + ".rating", it["rating"], p)
    if "contributors" in it and (not isinstance(it["contributors"], list)
                                 or not all(isinstance(c, str) for c in it["contributors"])):
        p.error(where, "contributors is a list of GitHub names")
    loop = it.get("loop")
    if loop is not None:
        if not isinstance(loop, dict) or set(loop) != LOOP_KEYS:
            p.error(where, f"loop has exactly {sorted(LOOP_KEYS)}")
        elif not all(is_int(loop[k]) and loop[k] >= 0 for k in LOOP_KEYS - {"crossfade"}) \
                or not isinstance(loop["crossfade"], bool) or loop["endMs"] <= loop["startMs"]:
            p.error(where, "loop times are whole numbers ≥ 0 and endMs > startMs")


def check_ids(where: str, ids: object, p: Problems) -> None:
    if not isinstance(ids, dict) or set(ids) - {"steam", "gog", "epic"}:
        p.error(where, "ids has only steam, gog and epic")
        return
    steam = ids.get("steam", [])
    if not isinstance(steam, list) or not all(is_int(x) and 1 <= x <= 0xFFFFFFFF for x in steam):
        p.error(where, "ids.steam is a list of Steam app IDs")
    for k in ("gog", "epic"):
        v = ids.get(k, [])
        if not isinstance(v, list) or not all(isinstance(x, str) and x.strip() for x in v):
            p.error(where, f"ids.{k} is a list of text IDs")


def check_entry(path: Path, data: object, p: Problems) -> None:
    where = f"packs/{path.name}"
    key = path.stem
    if not GAME_KEY.match(key):
        p.error(where, "the file name is the game key: a-z, 0-9 and '-', starting with a letter or digit")
    if not isinstance(data, dict):
        p.error(where, "an entry is an object")
        return
    extra = set(data) - ENTRY_KEYS
    if extra:
        p.error(where, f"unknown fields {sorted(extra)}")
    if data.get("schema") != ENTRY_SCHEMA:
        p.error(where, f'schema is "{ENTRY_SCHEMA}"')
    if data.get("gameKey") != key:
        p.error(where, f'gameKey must be "{key}", the file name')
    check_ids(where + ".ids", data.get("ids"), p)
    names = data.get("names")
    if not isinstance(names, list) or not all(isinstance(n, str) and normalize(n) for n in names):
        p.error(where, "names is a list of game names")
    elif not names and not any((data.get("ids") or {}).get(k) for k in ("steam", "gog", "epic")):
        p.error(where, "an entry needs a store ID or a name")
    items = data.get("items")
    if not isinstance(items, list):
        p.error(where, "items is a list (it may be empty)")
        items = []
    if len(items) > MAX_ITEMS:
        p.error(where, f"more than {MAX_ITEMS} items")
    seen: set[str] = set()
    for i, it in enumerate(items):
        check_item(f"{where}.items[{i}]", it, p)
        ref = it.get("ref") if isinstance(it, dict) else None
        if isinstance(ref, str):
            if ref in seen:
                p.error(f"{where}.items[{i}]", "the same ref twice")
            seen.add(ref)
    ratings = data.get("ratings")
    if ratings is not None:
        if not isinstance(ratings, dict):
            p.error(where, "ratings maps refs to ratings")
        else:
            for ref, r in ratings.items():
                check_rating(f"{where}.ratings[{ref}]", r, p)


def load(root: Path, p: Problems) -> dict[str, tuple[bytes, dict]]:
    """Reads packs/*.json. Returns key → (exact bytes, parsed entry)."""
    out: dict[str, tuple[bytes, dict]] = {}
    packs = root / "packs"
    for f in sorted(packs.iterdir()) if packs.is_dir() else []:
        if f.name.startswith(".") or f.name == "README.md":
            continue
        where = f"packs/{f.name}"
        if f.suffix != ".json" or not f.is_file():
            p.error(where, "only <gameKey>.json files belong in packs/ (no audio, no folders)")
            continue
        raw = f.read_bytes()
        if len(raw) > MAX_ENTRY:
            p.error(where, "over 1 MB")
            continue
        try:
            data = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as e:
            p.error(where, f"not valid UTF-8 JSON: {e}")
            continue
        check_entry(f, data, p)
        out[f.stem] = (raw, data)
    return out


def cross_check(entries: dict[str, tuple[bytes, dict]], p: Problems) -> None:
    """ADR-0033: a store ID belongs to one entry (error); a name in two entries is reported (the client then gives
    neither by that name)."""
    owners: dict[tuple[str, object], str] = {}
    names: dict[str, list[str]] = {}
    for key, (_, e) in sorted(entries.items()):
        ids = e.get("ids") if isinstance(e.get("ids"), dict) else {}
        for store in ("steam", "gog", "epic"):
            for v in ids.get(store, []) if isinstance(ids.get(store), list) else []:
                k = (store, str(v).lower())
                if k in owners:
                    p.error(f"packs/{key}.json", f"{store} ID {v} is already used by {owners[k]}")
                else:
                    owners[k] = key
        for n in e.get("names", []) if isinstance(e.get("names"), list) else []:
            if isinstance(n, str) and normalize(n):
                names.setdefault(normalize(n), [])
                if key not in names[normalize(n)]:
                    names[normalize(n)].append(key)
    for n, keys in sorted(names.items()):
        if len(keys) > 1:
            p.warn("names", f'"{n}" is in {", ".join(keys)}: neither is found by that name, only by store ID')


def commit_time(root: Path) -> int:
    try:
        out = subprocess.run(["git", "-C", str(root), "log", "-1", "--format=%ct"], check=True, capture_output=True,
                             text=True).stdout.strip()
        return int(out)
    except (OSError, subprocess.CalledProcessError, ValueError):
        return int(time.time())


def build_index(entries: dict[str, tuple[bytes, dict]], version: int) -> bytes:
    games = {}
    for key, (raw, e) in sorted(entries.items()):
        ids = {k: v for k, v in (e.get("ids") or {}).items() if v}
        games[key] = {"sha256": hashlib.sha256(raw).hexdigest(), "items": len(e.get("items", [])), "ids": ids,
                      "names": e.get("names", [])}
    idx = {"schema": INDEX_SCHEMA, "version": version,
           "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(version)), "games": games}
    body = (json.dumps(idx, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
    if len(body) > MAX_INDEX:
        raise SystemExit("index.json would be over 8 MB")
    return body


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=("check", "build"))
    ap.add_argument("--root", default=Path(__file__).resolve().parent.parent, type=Path)
    ap.add_argument("--out", default="site", type=Path, help="build: output folder (replaced)")
    ap.add_argument("--version", type=int, help="build: index version; default the last commit time")
    args = ap.parse_args(argv)

    p = Problems()
    entries = load(args.root, p)
    cross_check(entries, p)
    for w in p.warnings:
        print(f"warning: {w}")
    for e in p.errors:
        print(f"error: {e}", file=sys.stderr)
    if p.errors:
        print(f"{len(p.errors)} problem(s) in {len(entries)} entries", file=sys.stderr)
        return 1
    print(f"{len(entries)} entries ok")
    if args.command == "check":
        return 0

    out = args.out if args.out.is_absolute() else args.root / args.out
    if out.exists():
        shutil.rmtree(out)
    (out / "packs").mkdir(parents=True)
    for key, (raw, _) in entries.items():
        (out / "packs" / f"{key}.json").write_bytes(raw)
    version = args.version or commit_time(args.root)
    (out / "index.json").write_bytes(build_index(entries, version))
    (out / ".nojekyll").write_bytes(b"")
    print(f"wrote {out / 'index.json'} (version {version})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
