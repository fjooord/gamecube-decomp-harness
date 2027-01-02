"""Exercise the CLI evidence contract with an in-memory replay tree."""
import contextlib
import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

import binary_score as scorer


class BinaryScoreTests(unittest.TestCase):
    def setUp(self):
        self.root = Path("/private/replays")
        self.files = {}
        self.dirs = set()
        self.data = self.root / "cases"
        self.labels = self.data / "labels.json"
        self.arm = self.root / "tune-v1"
        self.pre = self.root / "tune-preflight"
        self.first = self.arm / "case-1/repeat-1"
        self.target = dict(decision="reject", verified=False, form="alias",
                           council=dict(fable="accept", astra="reject", neon="reject"))
        self.save(self.labels, {"01": self.target})
        self.fixture("tune")
        files, dirs = self.files, self.dirs

        def load(path):
            if path not in files:
                raise FileNotFoundError(str(path))
            return files[path]

        def glob(path, pattern):
            return (p for p in dirs | files.keys() if p.parent == path and p.match(pattern))

        for mock in (patch.object(scorer, "DATA", self.data), patch.object(Path, "read_bytes", load),
                     patch.object(Path, "glob", glob), patch.object(Path, "exists", lambda p: p in dirs or p in files)):
            mock.start()
            self.addCleanup(mock.stop)

    def save(self, path, obj):
        self.dirs.update(path.parents)
        self.files[path] = (json.dumps(obj) + "\n").encode()
        return scorer.digest(self.files[path])

    def update(self, path, **changes):
        self.save(path, scorer.read(path) | changes)

    def fixture(self, split, *, source=None, **overrides):
        source = source or f"private/{split}.cpp"
        case = dict(id="01" if split == "tune" else "02", job=split, unit=split, symbol="hidden",
                    split=overrides.pop("split_name", split), checked=True, verified=False, label=2) | overrides
        cases_hash = self.save(self.data / f"{split}.json", [case])
        for arm in (("preflight", "v1") if split == "tune" else ("preflight",)):
            pre = arm == "preflight"
            folder = self.root / f"{split}-{arm}"
            mode = "preflight" if pre else "inference"
            prompt = "private prompt " + arm
            self.save(folder / "prompt.json", prompt)
            sources = dict.fromkeys(scorer.SOURCES, "1" * 64)
            if not pre:
                sources["binary.ts"] = "2" * 64
            self.save(folder / "manifest.json", dict(selected=[case], casesHash=cases_hash, mode=mode,
                      rubric="binary-base" if pre else "binary", models=[scorer.MODEL], started="2027-01-01T00:00:00Z",
                      promptHash=scorer.digest(prompt.encode()), image="a" * 64, parallel=2, repeat=1 if pre else 3,
                      sources=sources, bun="1.3"))
            diff = f"--- a/{source}\n+++ b/{source}\n@@ -1 +1 @@\n-old\n+new"
            job = dict(job=case["job"], unit=case["unit"], symbol=case["symbol"], source=source,
                       check=dict(patch=diff, commit="c" * 40, score_before=90),
                       report=dict(revision="d" * 40, lineOrigins=[[5, "people"]]),
                       events={"check": 3}, patchHash=scorer.digest(diff.encode()))
            archive = self.save(folder / "archive.json", {"jobs": {job["job"]: job}})
            self.save(folder / "runtime.json", dict(versions=["1.2"], archiveHash=archive))
            staged = {"source": source, "function": case["symbol"], "unit": case["unit"]}
            self.save(folder / "case-1/identity.json", dict(id=case["id"], job=job["job"], events=job["events"],
                      patchHash=job["patchHash"], parent="c" * 40, parentReport="report", factsRevision="d" * 40,
                      factsHash="e" * 64, tree="f" * 40, first=dict(staged, score=90), after=dict(staged, score=100)))
            results = []
            for n in range(1, 2 if pre else 4):
                d = folder / f"case-1/repeat-{n}"
                start = dict(id=case["id"], job=job["job"], mode=mode, repeat=n, start=100)
                self.save(d / "started.json", start)
                self.save(d / "schema.json", scorer.SCHEMA)
                self.save(d / "input.json", dict(staged, patch=diff + "  [people's own line]"))
                h = scorer.digest(self.files[d / "input.json"][:-1])
                self.save(d / "0001-started.json", dict(scorer.MODEL, inputHash=h, at=101))
                result = dict(start, inputHash=h, status="preflight" if pre else "complete", ms=100)
                if pre:
                    self.save(d / "probes.json", dict.fromkeys(scorer.PROBES, "3" * 64))
                else:
                    result["accept"] = n == 1
                    answer = dict(accept=n == 1, why="private reason")
                    response = dict(scorer.MODEL, text=json.dumps(answer), version="1.2", calls=1, inspections=[],
                                    usage=dict(input=1, output=1, cacheRead=0, cacheWrite=0))
                    self.save(d / "0002-response.json", response)
                    self.save(d / "decision.json", response | answer)
                self.save(d / "result.json", result)
                results.append(result)
            self.save(folder / "results.json", results)

    def score(self):
        return scorer.evaluate(self.root, "tune", "v1", self.labels)

    def test_cli(self):
        args = ["binary_score.py", str(self.root), "--split", "tune", "--arm", "v1"]
        output = io.StringIO()
        with patch.object(sys, "argv", args), contextlib.redirect_stdout(output):
            scorer.main()
        self.assertNotIn("private", output.getvalue())
        self.assertNotIn("hidden", output.getvalue())
        report = json.loads(output.getvalue())
        self.assertEqual(report["cases"]["01"]["votes"], ["accept", "reject", "reject"])
        s = report["summary"]
        self.assertEqual([m["correct"] for m in s["perRepeat"]], [0, 1, 1])
        self.assertEqual(s["accuracy"], 2 / 3)
        self.assertEqual((s["falseAccepts"], s["falseRejects"], s["disagreements"]), (1, 0, 1))
        self.assertEqual(s["majority"]["correct"], 1)
        self.assertEqual((s["misses"], s["allMisses"]), (["01"], []))
        self.assertEqual(report["council"], report["byForm"]["alias"])
        self.assertEqual(report["verified"]["cases"], 0)
        self.assertFalse(report["splitOverlapChecked"])

    def test_base_and_custom_labels(self):
        base = self.root / "tune-base"
        for path in list(self.files):
            if path.is_relative_to(self.arm):
                self.save(base / path.relative_to(self.arm), scorer.read(path))
        self.update(base / "manifest.json", rubric="binary-base")
        labels = self.root / "other.json"
        self.save(labels, {"01": dict(decision="accept", verified=True, form="loop")})
        with patch.object(sys, "argv", ["binary_score.py", str(self.root), "--split", "tune",
                                        "--arm", "base", "--labels", str(labels)]), contextlib.redirect_stdout(io.StringIO()) as out:
            scorer.main()
        report = json.loads(out.getvalue())
        self.assertEqual(report["verified"]["falseRejects"], 2)
        self.assertEqual(report["council"]["cases"], 0)

    def test_cli_failure_is_private(self):
        self.files[self.first / "decision.json"] = b"private reason"
        with patch.object(sys, "argv", ["binary_score.py", str(self.root), "--split", "tune",
                                        "--arm", "v1"]), contextlib.redirect_stdout(io.StringIO()) as out:
            with self.assertRaises(SystemExit) as failure:
                scorer.main()
        self.assertNotIn("private", str(failure.exception))
        self.assertEqual(out.getvalue(), "")

    def test_all_misses(self):
        s = scorer.summary({"a": dict(decision="accept", votes=["reject"] * 3)})
        self.assertEqual(s["allMisses"], ["a"])
        self.assertEqual(s["falseRejects"], 3)

    def test_split_overlap(self):
        self.fixture("held")
        self.assertTrue(self.score()["splitOverlapChecked"])
        for key, value in (("id", "01"), ("job", "tune"), ("unit", "tune"), ("source", "private/tune.cpp")):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "overlapping"):
                self.fixture("held", **{key: value})
                self.score()

    def test_confirmation_is_held_and_disjoint_from_both_sets(self):
        self.fixture("held")
        self.fixture("confirm", id="03", split_name="held")
        self.assertTrue(self.score()["splitOverlapChecked"])
        self.fixture("confirm", id="03", split_name="held", source="private/held.cpp")
        with self.assertRaisesRegex(ValueError, "overlapping changed files"):
            self.score()

    def test_journal_start_is_not_a_second_reader(self):
        self.save(self.first / "0003-review-started.json", dict(model="gpt-6.3-astra", waitMs=1))
        self.score()
        self.save(self.first / "0004-started.json", scorer.read(self.first / "0001-started.json"))
        with self.assertRaisesRegex(ValueError, "ambiguous"):
            self.score()

    def test_only_owner_can_override_majority(self):
        self.save(self.labels, {"01": dict(self.target, decision="accept")})
        with self.assertRaisesRegex(ValueError, "majority"):
            self.score()
        self.save(self.labels, {"01": dict(self.target, decision="accept", verified=True)})
        self.assertEqual(self.score()["verified"]["falseRejects"], 2)

    def test_required_evidence(self):
        for path in list(self.files):
            with self.subTest(path=path), self.assertRaises((FileNotFoundError, scorer.InvalidReplay)):
                saved = self.files.pop(path)
                try:
                    self.score()
                finally:
                    self.files[path] = saved

    def test_evidence_drift(self):
        manifest = self.arm / "manifest.json"
        sources = scorer.read(manifest)["sources"]
        for path, change in [
            (manifest, dict(image="b" * 64)), (manifest, dict(repeat=1)), (manifest, dict(rubric="quality")),
            (manifest, dict(models=[dict(scorer.MODEL, effort="high")])), (manifest, dict(casesHash="f" * 64)),
            (manifest, dict(sources=sources | {"cli.ts": "b" * 64})),
            (self.arm / "runtime.json", dict(versions=["2"])),
            (self.arm / "case-1/identity.json", dict(tree="0" * 40)),
            (self.first / "input.json", dict(claim="extra")), (self.first / "schema.json", dict(type="array")),
            (self.first / "decision.json", dict(why="changed")), (self.first / "result.json", dict(accept=1)),
            (self.first / "0002-response.json", dict(effort="high")),
            (self.pre / "case-1/repeat-1/probes.json", dict(read="bad")),
            (self.labels, {"01": dict(self.target, verified=1)}),
            (self.labels, {"01": dict(self.target, council={"astra": "reject"})}),
        ]:
            with self.subTest(path=path, change=change), self.assertRaises(ValueError):
                saved = self.files[path]
                self.update(path, **change)
                try:
                    self.score()
                finally:
                    self.files[path] = saved

    def test_invalid_raw_answers_even_when_copied_to_decision(self):
        for text in ('{"accept":true,"why":" "}', '{"accept":1,"why":"private reason"}',
                     '{"accept":true,"accept":true,"why":"private reason"}', 'bad',
                     '{"accept":false,"why":"private reason"}', '{"accept":true,"why":"private reason","x":0}'):
            with self.subTest(text=text), self.assertRaises(ValueError):
                for name in ("decision", "0002-response"):
                    self.update(self.first / (name + ".json"), text=text)
                self.score()

    def test_result_cannot_override_vote(self):
        results = scorer.read(self.arm / "results.json")
        results[0]["accept"] = False
        self.save(self.arm / "results.json", results)
        self.save(self.first / "result.json", results[0])
        with self.assertRaises(ValueError):
            self.score()

    def test_unsafe_arm(self):
        for arm in ("../base", "preflight", "", "v/1"):
            with self.assertRaises(ValueError):
                scorer.evaluate(self.root, "tune", arm, self.labels)


if __name__ == "__main__":
    unittest.main()
