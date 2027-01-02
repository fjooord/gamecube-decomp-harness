import unittest
from quality_score import votes
from rule_score import outcomes


class TestOutcomes(unittest.TestCase):
    def test_actual_referrals_include_both_wrong_directions(self):
        scores = outcomes({"a": "accept", "b": "review", "c": "reject"}, {
            "a": ["accept", "review", "reject"],
            "b": ["review", "review", "accept"],
            "c": ["accept", "reject", "review"],
        })
        self.assertEqual(scores["actual"], {"accept": 3, "review": 4, "reject": 2})
        self.assertEqual(scores["matrix"]["review"]["review"], 2)
        self.assertEqual(scores["unexpectedPassRepeats"], {"b": [3], "c": [1]})
        self.assertEqual(scores["acceptedReview"], 1)
        self.assertEqual(scores["acceptedReject"], 1)
        self.assertEqual(scores["rejectedAccept"], 1)
        self.assertEqual(scores["correctByRepeat"], [2, 2, 0])

    def test_disagreement_or_hold_cannot_pass(self):
        result = votes(dict(first=["natural", "nudge", "natural"],
                            second=["natural", "natural", "natural"],
                            combined=["held", "nudge", "natural"]))
        self.assertEqual(result["combined"], ["review", "review", "accept"])

    def test_partial_series_cannot_score(self):
        for bad in [{}, {"a": ["reject"]}, {"a": ["review", "review", "held"]}]:
            with self.assertRaises(ValueError):
                outcomes({"a": "review"}, bad)
