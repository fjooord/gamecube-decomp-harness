import unittest

from quality_score import summarize, votes


class Recommendations(unittest.TestCase):
    def test_agreement_cannot_bypass_holds(self):
        raw = {"first": ["natural", "nudge", "natural", "nudge", "unsure"],
               "second": ["natural", "natural", "natural", "nudge", "unsure"],
               "combined": ["held", "nudge", "natural", "nudge", "held"]}
        self.assertEqual(votes(raw)["combined"], ["review", "review", "accept", "reject", "review"])

    def test_review_is_a_distinct_target(self):
        rows = [{"quality_label": {"decision": "review"}, "quality": {"combined": ["review", "reject", "accept"]}},
                {"quality_label": {"decision": "reject"}, "quality": {"combined": ["reject", "reject", "reject"]}}]
        s = summarize(rows, "quality", "combined")
        self.assertEqual(s["correct"], [2, 1, 1])
        self.assertEqual(s["varied"], 1)
        self.assertEqual(s["predicted"], {"review": 1, "reject": 4, "accept": 1})
