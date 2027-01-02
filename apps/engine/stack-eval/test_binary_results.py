"""The committed public evidence must reproduce the scores without the private game."""
from pathlib import Path
import unittest

from binary_score import DATA, EXTENDED_SPLITS, MODEL, SPLITS, VOTES, digest, read, summary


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

        counts = {"tune": 36, "held": 48, "confirm": 34, "practice": 28, "reserve": 55}
        ids, jobs, units = set(), set(), {}
        for split in EXTENDED_SPLITS:
            cases = read(DATA / f"{split}.json")
            self.assertEqual(len(cases), counts[split])
            for case in cases:
                self.assertIn(case["id"], labels)
                self.assertNotIn("quality", case)
                self.assertNotIn(case["id"], ids)
                self.assertNotIn(case["job"], jobs)
                ids.add(case["id"])
                jobs.add(case["job"])
            units[split] = {c["unit"] for c in cases}
            if split in SPLITS:
                self.assertEqual(len(units[split]), counts[split])
        self.assertTrue(units.pop("practice") <= units["tune"])
        self.assertEqual(len(units["reserve"]), 12)
        self.assertEqual(len(set.union(*units.values())), sum(map(len, units.values())))

    def test_published_scores(self):
        labels = read(DATA / "labels.json")
        scores = read(DATA / "scores.json")
        names = {f"{s}-{arm}" for s in SPLITS for arm in ("base", "v2", "v3")}
        self.assertEqual(set(scores), names | {"tune-v1"})
        extra = read(DATA / "followup.json")
        development = {f"{s}-{a}" for s in ("tune", "practice") for a in ("v4", "v5")}
        comparison = {f"{s}-{a}" for s in EXTENDED_SPLITS for a in ("v6", "v6m")}
        self.assertEqual(set(extra), development | comparison | {"practice-v2", "reserve-v2"})
        self.assertTrue(scores.keys().isdisjoint(extra))
        scores.update(extra)
        prompts, inputs, sources, settings = {}, {}, {}, {}
        baseline = scores["tune-v2"]["config"]
        for name, report in scores.items():
            s, arm = name.split("-")
            with self.subTest(name=name):
                cases = DATA / f"{s}.json"
                config = report["config"]
                model = dict(MODEL, effort="medium") if arm == "v6m" else MODEL
                self.assertEqual(config["models"], [model])
                self.assertEqual(config["repeat"], 3)
                self.assertEqual(config["image"], baseline["image"])
                self.assertEqual(config["archiveHash"], baseline["archiveHash"])
                self.assertEqual(config["parallel"], settings.setdefault(s, config["parallel"]))
                self.assertEqual(config["sourcesHash"], sources.setdefault(arm, config["sourcesHash"]))
                self.assertEqual(config["casesHash"], digest(cases.read_bytes()))
                self.assertEqual(config["promptHash"], prompts.setdefault(arm, config["promptHash"]))
                self.assertTrue(report["splitOverlapChecked"])
                self.assertEqual((report["split"], report["arm"]), (s, arm))
                source = DATA / f"{arm}.ts.txt"
                self.assertEqual(config["binaryHash"], digest(source.read_bytes()))
                rows = report["cases"]
                self.assertEqual(set(rows), {c["id"] for c in read(cases)})
                for k, r in rows.items():
                    self.assertEqual({f: r[f] for f in labels[k]}, labels[k])
                    self.assertEqual(len(r["votes"]), 3)
                    self.assertTrue(set(r["votes"]) <= set(VOTES))
                    identity = {field: value for field, value in r.items() if field != "votes"}
                    self.assertEqual(inputs.setdefault(k, identity), identity)
                self.assertEqual(report["summary"], summary(rows))
                for field, flag in (("verified", True), ("provisional", False)):
                    subset = {k: r for k, r in rows.items() if r["verified"] == flag}
                    self.assertEqual(report[field], summary(subset))
                council = {k: r for k, r in rows.items() if "council" in r}
                self.assertEqual(report["council"], summary(council))
                groups = {r["form"] for r in rows.values()}
                self.assertEqual(set(report["byForm"]), groups)
                for form in groups:
                    subset = {k: r for k, r in rows.items() if r["form"] == form}
                    self.assertEqual(report["byForm"][form], summary(subset))
        self.assertEqual(prompts.pop("v6m"), prompts["v6"])
        self.assertEqual(len(set(prompts.values())), len(prompts))
        self.assertEqual(Path(__file__).with_name("binary.ts").read_bytes(), (DATA / "v2.ts.txt").read_bytes())
        low = (DATA / "v6.ts.txt").read_bytes()
        self.assertEqual((DATA / "v6m.ts.txt").read_bytes(), low.replace(b'effort = "low"', b'effort = "medium"'))
