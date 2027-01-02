from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from quality_score import evaluate, summarize, votes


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


def save(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(data).encode()
    path.write_bytes(raw)
    return sha256(raw).hexdigest()


class PairedRuns(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.cases = {
            split: [dict(id=i + offset, job=f"{split}-{i}", unit=split, split=split,
                         label=2, checked=True, quality=dict(decision=goal, form="loop"))
                    for i, goal in enumerate(("accept", "review", "reject"))]
            for split, offset in (("tune", 0), ("held", 3))
        }
        self.patches = {split: f"--- a/{split}.cpp\n+++ b/{split}.cpp" for split in self.cases}

    def prepare(self, compare=True):
        for split, cases in self.cases.items():
            digest = save(self.root / f"{split}.json", cases)
            for arm in ("preflight", "evidence", "quality"):
                folder = self.root / f"{split}-{arm}"
                preflight = arm == "preflight"
                mode = "preflight" if preflight else "inference"
                new = arm == "quality"
                prompt = "new" if new else "original"
                save(folder / "prompt.json", prompt)
                save(folder / "runtime.json", dict(archiveHash=save(folder / "archive.json", []),
                                                   versions=["v1", "v2"]))
                models = [dict(model=side, effort="high") for side in ("first", "second")]
                code = {"quality.ts": "new" if compare and new else "old", "inputs.ts": "same"}
                save(folder / "manifest.json", dict(
                    mode=mode, rubric="quality" if new or (compare and not preflight) else "evidence",
                    selected=cases, casesHash=digest, started="today", repeat=1, parallel=1,
                    models=models, image="image", bun="bun", sources=code,
                    promptHash=sha256(prompt.encode()).hexdigest()))
                results = []
                for index, case in enumerate(cases, 1):
                    base = folder / f"case-{index}"
                    identity = dict(id=case["id"], job=case["job"])
                    save(base / "identity.json", dict(**identity, parent="p", patchHash="h",
                                                       factsHash="f", tree="t"))
                    attempt = base / "repeat-1"
                    result = dict(**identity, mode=mode, repeat=1, status="preflight" if preflight else "complete",
                                  inputHash=save(attempt / "input.json", dict(patch=self.patches[split])))
                    if preflight:
                        save(attempt / "probes.json", "read grep glob diff draft why impact".split())
                    else:
                        result.update(first="nudge", second="natural", combined="held" if new else "nudge")
                        save(attempt / "decision.json", dict(
                            first=dict(**models[0], version="v1", verdict=result["first"]),
                            second=dict(**models[1], version="v2", verdict=result["second"]),
                            verdict=result["combined"]))
                    save(attempt / "result.json", result)
                    results.append(result)
                save(folder / "results.json", results)

    def test_distinct_engine_verdicts_survive_advisory_agreement_rule(self):
        self.prepare()
        report = evaluate(self.root, self.root, compare_quality=True)
        for row in report["cases"].values():
            self.assertEqual(row["evidence"]["engineCombined"], ["nudge"])
            self.assertEqual(row["quality"]["engineCombined"], ["held"])
            for arm in ("evidence", "quality"):
                self.assertEqual(row[arm]["combined"], ["review"])
        with self.assertRaisesRegex(ValueError, "Run or case mismatch"):
            evaluate(self.root, self.root)

    def test_default_contract(self):
        self.prepare(compare=False)
        report = evaluate(self.root, self.root)
        self.assertEqual(set(report["cases"][0]["quality"]), {"first", "second", "combined"})
        self.assertEqual(report["config"]["sources"]["quality.ts"], "old")
        with self.assertRaisesRegex(ValueError, "Run or case mismatch"):
            evaluate(self.root, self.root, compare_quality=True)

    def test_regression_scheduling_must_be_explicit_and_consistent(self):
        self.prepare()
        for split in self.cases:
            path = self.root / (split + "-quality") / "manifest.json"
            save(path, {**json.loads(path.read_bytes()), "parallel": 3})
        with self.assertRaisesRegex(ValueError, "Different runs"):
            evaluate(self.root, self.root, True)
        caps = {"evidence": 1, "quality": 3}
        report = evaluate(self.root, self.root, True, regression_parallel=caps)
        self.assertEqual(report["config"]["parallel"], caps)
        with self.assertRaisesRegex(ValueError, "Unexpected regression"):
            evaluate(self.root, self.root, True, regression_parallel={**caps, "quality": 2})

    def test_reject_source_drift(self):
        for arm, source, compare in (("tune-quality", "inputs.ts", True),
                                     ("held-quality", "quality.ts", True),
                                     ("tune-quality", "quality.ts", False)):
            with self.subTest(arm=arm, source=source, compare=compare):
                self.prepare(compare)
                path = self.root / arm / "manifest.json"
                manifest = json.loads(path.read_bytes())
                manifest["sources"][source] = "changed"
                save(path, manifest)
                with self.assertRaisesRegex(ValueError, "code changed|Source changed"):
                    evaluate(self.root, self.root, compare_quality=compare)

    def test_reject_duplicate_case_or_job(self):
        for field, value in (("id", 0), ("id", "0"), ("job", "tune-0")):
            with self.subTest(field=field, value=value):
                case = self.cases["held"][0]
                original = case[field]
                case[field] = value
                self.prepare()
                with self.assertRaisesRegex(ValueError, "Repeated id or job"):
                    evaluate(self.root, self.root, compare_quality=True)
                case[field] = original

    def test_reject_shared_unit_or_file(self):
        self.cases["held"][0]["unit"] = "tune"
        self.prepare(compare=False)
        with self.assertRaisesRegex(ValueError, "Split overlap: tune$"):
            evaluate(self.root, self.root)
        self.cases["held"][0]["unit"] = "held"
        for patch in ("--- a/other.cpp\n+++ b/tune.cpp", "rename from tune.cpp\nrename to other.cpp",
                      r'--- "a/tu\156e.cpp"'):
            with self.subTest(patch=patch):
                self.patches["held"] = patch
                self.prepare()
                with self.assertRaisesRegex(ValueError, "Split overlap: tune.cpp"):
                    evaluate(self.root, self.root, compare_quality=True)
