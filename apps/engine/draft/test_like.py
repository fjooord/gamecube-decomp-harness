"""What like.py reads from the game's own rules, and which game it takes. Run: python3 -m unittest."""
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import like

TIPS = """# Tips

## Known accessor verdicts

| Accessor | Verdict |
|---|---|
| `TBoard::getInstance()`, `getBoard()` | Real. Not refuted. |
| `getMap()` | Refuted: 51 worse, 7 better. |
| `TPlace::getPosition()` | Fake. Read the field. |
| `TOuter::TParam::set` | Refuted at all sites. |

## Other

| `getOther()` | Fake |
"""


class Verdicts(unittest.TestCase):
    def test_only_the_fake_and_refuted_ones_of_that_table(self):
        self.assertEqual(like.refuted(TIPS), {("getMap", ""), ("getPosition", "TPlace"), ("set", "TParam")})
        self.assertIn(like.source_name("getPosition__Q26JDrama6TPlaceCFv"), like.refuted(TIPS))
        self.assertEqual(like.refuted("# Tips"), set())


class Revision(unittest.TestCase):
    def test_an_index_only_of_what_people_wrote(self):
        with tempfile.TemporaryDirectory() as folder:
            game = Path(folder)
            git = lambda *a: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *a], cwd=game, capture_output=True, text=True, check=True).stdout.strip()
            git("init", "-q")
            old, people, worker = [(git("commit", "-q", "--allow-empty", "-m", m), git("rev-parse", "HEAD"))[1] for m in ("old", "people", "worker")]
            (game / "gc").write_text(f"#!/bin/sh\necho {people}\n")
            (game / "gc").chmod(0o755)
            with mock.patch.multiple(like, GAME=game, BASE=game, GC=game / "gc"):
                for revision, right in ((old, True), (people, True), (worker, False), ("0" * 40, False)):
                    (game / "revision").write_text(revision + "\n")
                    if right:
                        like.made_by_people()
                    else:
                        self.assertRaisesRegex(SystemExit, "is not in the history of the people's revision", like.made_by_people)


if __name__ == "__main__":
    unittest.main()
