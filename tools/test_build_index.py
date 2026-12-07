# SPDX-License-Identifier: CC0-1.0
"""Tests for build_index.py: python3 -m unittest discover -s tools"""

from __future__ import annotations

import hashlib
import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_index  # noqa: E402


def item(ref: str = "youtube:TESTaaaaaa1", **kw: object) -> dict:
    it = {"ref": ref, "title": "Main Theme", "startMs": 0, "endMs": 0, "gainDb": 0, "status": "uncurated",
          "rating": None}
    it.update(kw)
    return it


def entry(key: str, steam: list[int] | None = None, names: list[str] | None = None, items: list[dict] | None = None,
          **kw: object) -> dict:
    e = {"schema": "uvertura.index-entry/v1", "gameKey": key, "ids": {"steam": steam or []},
         "names": names if names is not None else [key], "items": items if items is not None else [item()]}
    e.update(kw)
    return e


class BuildIndexTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / "packs").mkdir()

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def write(self, key: str, data: object, name: str | None = None) -> None:
        f = self.root / "packs" / (name or f"{key}.json")
        if isinstance(data, bytes):
            f.write_bytes(data)
        else:
            f.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")

    def run_tool(self, *args: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = build_index.main([*args, "--root", str(self.root)])
        return code, out.getvalue(), err.getvalue()

    def test_build(self) -> None:
        self.write("hades", entry("hades", [1145360], ["Hades"], [item(), item("url:https://music.example.org/a.mp3",
                                                                                status="curated")]))
        self.write("cat-quest-ii", entry("cat-quest-ii", names=["Cat Quest II"], ids={"gog": ["1234"]}))
        code, out, err = self.run_tool("build", "--version", "1765000000")
        self.assertEqual(code, 0, err)
        site = self.root / "site"
        idx = json.loads((site / "index.json").read_text())
        self.assertEqual(idx["schema"], "uvertura.index/v1")
        self.assertEqual(idx["version"], 1765000000)
        self.assertEqual(idx["generatedAt"], "2025-12-06T05:46:40Z")
        raw = (self.root / "packs" / "hades.json").read_bytes()
        self.assertEqual(idx["games"]["hades"], {"sha256": hashlib.sha256(raw).hexdigest(), "items": 2,
                                                 "ids": {"steam": [1145360]}, "names": ["Hades"]})
        self.assertEqual(idx["games"]["cat-quest-ii"]["ids"], {"gog": ["1234"]})
        self.assertEqual((site / "packs" / "hades.json").read_bytes(), raw)  # served byte for byte
        self.assertTrue((site / ".nojekyll").exists())

    def test_empty_repo(self) -> None:
        code, _, err = self.run_tool("build", "--version", "1")
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads((self.root / "site" / "index.json").read_text())["games"], {})

    def assert_refused(self, data: object, want: str, name: str = "game.json") -> None:
        self.write("game", data, name)
        code, _, err = self.run_tool("check")
        self.assertEqual(code, 1, f"accepted: {data}")
        self.assertIn(want, err)
        (self.root / "packs" / name).unlink()

    def test_refusals(self) -> None:
        g = lambda **kw: entry("game", [10], **kw)  # noqa: E731
        self.assert_refused(g(items=[item("local:a.mp3@src_01M9834NMKN2ZNYW3FENJN6XWQ")]), "cannot be shared")
        self.assert_refused(g(items=[item("url:http://music.example.org/a.mp3")]), "https")
        self.assert_refused(g(items=[item("youtube:short")]), "11 characters")
        self.assert_refused(g(items=[item("radio:9617a958-0601-11e8-ae97-52543be04c81")]), "cannot be shared")
        self.assert_refused(g(items=[item("soundtrack:abc/a.mp3")]), "soundtrack refs")
        self.assert_refused(g(items=[item("soundtrack:10/../a.mp3")]), "soundtrack refs")
        self.assert_refused(g(items=[item(audio="audio/x.mp3")]), "never audio")
        self.assert_refused(g(items=[item(status="great")]), "status is one of")
        self.assert_refused(g(items=[item(gainDb=20)]), "gainDb")
        self.assert_refused(g(items=[item(startMs=5000, endMs=1000)]), "endMs must be after")
        self.assert_refused(g(items=[item(rating={"n": 3, "mean": 9})]), "a rating is")
        self.assert_refused(g(items=[item(), item()]), "the same ref twice")
        self.assert_refused(g(gameKey="other"), "gameKey must be")
        self.assert_refused(g(schema="uvertura.index-entry/v2"), "schema is")
        self.assert_refused(g(extra=1), "unknown fields")
        self.assert_refused(entry("game", names=[]), "needs a store ID or a name")
        self.assert_refused(g(), "the file name is the game key", name="Game_Name.json")
        self.assert_refused(b"", "only <gameKey>.json", name="theme.mp3")
        (self.root / "packs" / "bad.json").write_text("{", encoding="utf-8")
        code, _, err = self.run_tool("check")
        self.assertEqual(code, 1)
        self.assertIn("not valid UTF-8 JSON", err)

    def test_duplicate_ids_and_names(self) -> None:
        self.write("doom-1993", entry("doom-1993", [2280], ["DOOM"]))
        self.write("doom-2016", entry("doom-2016", [379720], ["DOOM"]))
        code, out, err = self.run_tool("check")
        self.assertEqual(code, 0, err)
        self.assertIn('"doom" is in doom-1993, doom-2016', out)
        self.write("doom-again", entry("doom-again", [2280], ["Doom (1993)"]))
        code, _, err = self.run_tool("check")
        self.assertEqual(code, 1)
        self.assertIn("steam ID 2280 is already used by doom-1993", err)

    def test_normalize(self) -> None:
        self.assertEqual(build_index.normalize("Assassin's Creed® III"), "assassin s creed iii")
        self.assertEqual(build_index.normalize("ＨＡＤＥＳ™"), "hades")


if __name__ == "__main__":
    unittest.main()
