"""The committed public evidence must reproduce the scores without the private game."""
from pathlib import Path
import unittest

from binary_score import DATA, MODEL, SPLITS, VOTES, digest, read, summary


class PublishedResults(unittest.TestCase):
    def test_targets_and_manifests(self):
        labels = read(DATA / "labels.json")
        self.assertEqual(len(labels), 747)
        self.assertEqual(sum("council" in t for t in labels.values()), 256)
        for t in labels.values():
            self.assertIn(t["decision"], VOTES)
            if "council" in t:
                panel = t["council"]
                self.assertEqual(set(panel), {"astra", "fable", "neon"})
                self.assertTrue(set(panel.values()) <= set(VOTES))
                if not t["verified"]:
                    self.assertGreaterEqual(list(panel.values()).count(t["decision"]), 2)

        counts = {"tune": 36, "held": 48, "confirm": 34}
        for field in ("id", "job", "unit"):
            seen = set()
            for split in SPLITS:
                cases = read(DATA / f"{split}.json")
                values = {c[field] for c in cases}
                self.assertEqual(len(cases), counts[split])
                self.assertEqual(len(values), counts[split])
                self.assertTrue(seen.isdisjoint(values))
                seen.update(values)
                self.assertTrue(all(c["id"] in labels and "quality" not in c for c in cases))

    def test_published_scores(self):
        labels = read(DATA / "labels.json")
        scores = read(DATA / "scores.json")
        names = {f"{s}-{arm}" for s in SPLITS for arm in ("base", "v2", "v3")}
        self.assertEqual(set(scores), names | {"tune-v1"})
        prompts, inputs = {}, {}
        for name, report in scores.items():
            s, arm = name.split("-")
            with self.subTest(name=name):
                cases = DATA / f"{s}.json"
                config = report["config"]
                self.assertEqual(config["models"], [MODEL])
                self.assertEqual(config["casesHash"], digest(cases.read_bytes()))
                self.assertEqual(config["promptHash"], prompts.setdefault(arm, config["promptHash"]))
                self.assertTrue(report["splitOverlapChecked"])
                source = Path(__file__).with_name("binary.ts") if arm == "v2" else DATA / f"{arm}.ts.txt"
                self.assertEqual(config["binaryHash"], digest(source.read_bytes()))
                rows = report["cases"]
                self.assertEqual(set(rows), {c["id"] for c in read(cases)})
                for k, r in rows.items():
                    self.assertEqual({f: r[f] for f in labels[k]}, labels[k])
                    self.assertEqual(len(r["votes"]), 3)
                    self.assertTrue(set(r["votes"]) <= set(VOTES))
                    self.assertEqual(inputs.setdefault(k, r["inputHash"]), r["inputHash"])
                self.assertEqual(report["summary"], summary(rows))
        self.assertEqual(len(set(prompts.values())), 4)
