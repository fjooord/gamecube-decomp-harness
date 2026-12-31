"""What like.py reads from the game's own rules. Run: python3 -m unittest."""
import unittest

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


if __name__ == "__main__":
    unittest.main()
