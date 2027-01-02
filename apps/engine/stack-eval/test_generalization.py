import unittest
from generalization import DATA, blind_check, contrast, introduced, majority, read, stats


class Transfer(unittest.TestCase):
    def test_distinct_material(self):
        regression = read(DATA / "tune.json") + read(DATA / "held.json")
        new = DATA / "expansion"
        held = read(new / "held.json")
        tune = read(new / "tune.json")
        for field in ("id", "unit", "job"):
            seen = {r[field] for r in regression}
            values = {r[field] for r in tune + held}
            self.assertFalse(values & seen)
            self.assertEqual(len(values), 48)
        for cases, size in [(tune, 4), (held, 12)]:
            for goal in ("accept", "review", "reject"):
                self.assertEqual(sum(r["quality"]["decision"] == goal for r in cases), size)
        targets = {r["id"]: r["quality"]["decision"] for r in held + regression}
        for pair in read(new / "contrasts.json"):
            self.assertEqual(len({targets[key] for key in pair["ids"]}), 2)

    def test_tie_refers_and_direct_flips_stay_visible(self):
        values = ["accept", "review", "reject"]
        self.assertEqual(majority(values), "review")
        s = stats([{"quality_label": {"decision": "accept"}, "quality": {"combined": values}}],
                  "quality", "combined")
        self.assertEqual(s["correctByRepeat"], [1, 0, 0])
        self.assertEqual(s["directReversals"], 1)
        self.assertEqual(s["majorityCorrect"], 0)
        self.assertEqual(s["varied"], 1)

    def test_pair_requires_the_same_repetition(self):
        def row(goal, votes):
            return dict(split="held", quality_label={"decision": goal},
                        quality={"combined": votes}, evidence={"combined": votes})
        rows = {"a": row("accept", ["accept", "review", "accept"]),
                "b": row("reject", ["review", "reject", "reject"])}
        result = contrast({"ids": ["a", "b"]}, rows)
        self.assertEqual(result["quality"], [False, False, True])

    def test_secondary_subset_does_not_change_the_target(self):
        cases = {"a": dict(split="held", quality_label=dict(decision="accept"))}
        report = blind_check(cases, {"a": "review"})
        self.assertEqual(report["held"]["disagreements"], ["a"])
        self.assertEqual(report["held"]["matrix"]["accept"], {"review": 1})
        self.assertEqual(cases["a"]["quality_label"]["decision"], "accept")
        with self.assertRaisesRegex(ValueError, "blind"):
            blind_check(cases, {})

    def test_scan_only_new_tokens(self):
        self.assertEqual(introduced("--- a/foo.cpp\n+++ b/foo.cpp\n-return value;\n+int quantity = value;"),
                         {"quantity"})
