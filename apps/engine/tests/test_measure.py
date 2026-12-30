"""Exercise the report boundary without a game, compiler, or live worker."""
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "measure"))
import build


def report(first, second):
    return json.dumps({
        "measures": {"matched_functions": [first, second].count(100), "total_functions": 2,
                     "matched_code": "50", "total_code": "100"},
        "units": [{"name": unit, "functions": [{"name": "same", "fuzzy_match_percent": score}]}
                  for unit, score in [("a", first), ("b", second)]],
    })


class CombinedBuild(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.previous = Path(tmp.name) / "previous.json"
        self.report = Path(tmp.name) / "new.json"
        self.previous.write_text(report(90, 100))
        self.report.write_text(report(100, 100))  # a stale successful report
        for name, value in [("previous", self.previous), ("report", self.report)]:
            mock = patch.object(build, name, value)
            mock.start()
            self.addCleanup(mock.stop)

    def attempt(self, output=None, exit_code=0):
        def ninja(*args):
            self.assertFalse(self.report.exists())
            if output is not None:
                self.report.write_text(output)
            return build.subprocess.CompletedProcess(args, exit_code)
        with patch.object(build, "run", ninja), patch.object(build, "git") as git, patch.object(build, "apply", return_value=None):
            result = build.measure({"mode": "add", "patch": "example", "unit": "a", "symbol": "same"})
            if "reason" in result:
                git.assert_not_called()
            else:
                git.assert_called_once_with("commit", "-qm", "Measure natural match")
            return result

    def test_refusals_never_advance_the_baseline(self):
        self.assertEqual(self.attempt(report(100, 100), 1)["reason"], "build failed")
        self.assertEqual(self.attempt()["reason"], "invalid report")
        self.assertEqual(self.attempt("broken")["reason"], "invalid report")
        self.assertEqual(self.attempt(report(90, 100))["reason"], "target missed")
        self.assertEqual(self.attempt(report(100, 90).replace('"b"', '"c"'))["reason"], "incomparable report")
        self.assertEqual(self.previous.read_text(), report(90, 100))

    def test_even_a_flat_total_can_hide_a_lost_match(self):
        result = self.attempt(report(100, 85))
        self.assertEqual(result, {"reason": "made others worse", "declines": [
            {"unit": "b", "symbol": "same", "before": 100, "after": 85}]})
        self.assertEqual(self.previous.read_text(), report(90, 100))

    def test_even_a_partial_decline_is_refused(self):
        self.previous.write_text(report(90, 85))
        self.assertEqual(self.attempt(report(100, 84))["reason"], "made others worse")
        self.assertEqual(self.previous.read_text(), report(90, 85))
        self.assertEqual(self.attempt(report(100, 85))["exact"], 1)
        self.assertEqual(self.previous.read_text(), report(100, 85))


if __name__ == "__main__":
    unittest.main()
