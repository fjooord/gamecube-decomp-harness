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

    def fixture(self, split, *, source=None, extra=(), **overrides):
        source = source or f"private/{split}.cpp"
        case = dict(id="01" if split == "tune" else "02", job=split, unit=split, symbol="hidden",
                    split=overrides.pop("split_name", split), checked=True, verified=False, label=2) | overrides
        cases = [case] + [case | changes for changes in extra]
        cases_hash = self.save(self.data / f"{split}.json", cases)
        for arm in (("preflight", "v1") if split in ("tune", "practice", "reserve") else ("preflight",)):
            pre = arm == "preflight"
            folder = self.root / f"{split}-{arm}"
            mode = "preflight" if pre else "inference"
            prompt = "private prompt " + arm
            self.save(folder / "prompt.json", prompt)
            sources = dict.fromkeys(scorer.SOURCES, "1" * 64)
            if not pre:
                sources["binary.ts"] = "2" * 64
            self.save(folder / "manifest.json", dict(selected=cases, casesHash=cases_hash, mode=mode,
                      rubric="binary-base" if pre else "binary", models=[scorer.MODEL], started="2027-01-01T00:00:00Z",
                      promptHash=scorer.digest(prompt.encode()), image="a" * 64, parallel=2, repeat=1 if pre else 3,
                      sources=sources, bun="1.3"))
            jobs, results = {}, []
            for index, case in enumerate(cases, 1):
                self.case_fixture(folder / f"case-{index}", case, source, mode, jobs, results)
            archive = self.save(folder / "archive.json", {"jobs": jobs})
            self.save(folder / "runtime.json", dict(versions=["1.2"], archiveHash=archive))
            self.save(folder / "results.json", results)

    def case_fixture(self, directory, case, source, mode, jobs, results):
        pre = mode == "preflight"
        diff = f"--- a/{source}\n+++ b/{source}\n@@ -1 +1 @@\n-old\n+new"
        job = dict(job=case["job"], unit=case["unit"], symbol=case["symbol"], source=source,
                   check=dict(patch=diff, commit="c" * 40, score_before=90),
                   report=dict(revision="d" * 40, lineOrigins=[[5, "people"]]),
                   events={"check": 3}, patchHash=scorer.digest(diff.encode()))
        staged = {"source": source, "function": case["symbol"], "unit": case["unit"]}
        self.save(directory / "identity.json", dict(id=case["id"], job=job["job"], events=job["events"],
                  patchHash=job["patchHash"], parent="c" * 40, parentReport="report", factsRevision="d" * 40,
                  factsHash="e" * 64, tree="f" * 40, first=dict(staged, score=90), after=dict(staged, score=100)))
        jobs[job["job"]] = job
        for n in range(1, 2 if pre else 4):
            d = directory / f"repeat-{n}"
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

    def score(self):
        return scorer.evaluate(self.root, "tune", "v1", self.labels)

    def test_medium_requires_exact_effort_change_and_matching_events(self):
        def medium():
            return scorer.evaluate(self.root, "tune", "v1", self.labels, effort="medium")

        with self.assertRaises(scorer.InvalidReplay):
            medium()
        pre = scorer.read(self.pre / "manifest.json")["sources"]
        actual = scorer.read(self.arm / "manifest.json")["sources"]
        for name in ("cli.ts", "replay.ts"):
            source = b'const reader = { effort: "low" }'
            self.files[Path(scorer.__file__).with_name(name)] = source
            pre[name] = scorer.digest(source)
            actual[name] = scorer.digest(b'const reader = { effort: "medium" }')
        self.update(self.pre / "manifest.json", sources=pre)
        model = dict(scorer.MODEL, effort="medium")
        self.update(self.arm / "manifest.json", sources=actual, models=[model])
        for n in range(1, 4):
            for name in ("0001-started.json", "0002-response.json", "decision.json"):
                self.update(self.arm / f"case-1/repeat-{n}" / name, **model)
        self.assertEqual(medium()["config"]["models"], [model])
        with self.assertRaises(scorer.InvalidReplay):
            self.score()
        for name in ("cli.ts", "replay.ts", "../review.ts"):
            self.update(self.arm / "manifest.json", sources=actual | {name: "9" * 64})
            with self.subTest(name=name), self.assertRaises(scorer.InvalidReplay):
                medium()
        self.update(self.arm / "manifest.json", sources=actual)
        for name in ("0001-started.json", "0002-response.json", "decision.json"):
            self.update(self.first / name, effort="low")
            with self.subTest(name=name), self.assertRaises(scorer.InvalidReplay):
                medium()
            self.update(self.first / name, effort="medium")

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

    def extended_fixture(self):
        self.fixture("held")
        self.fixture("confirm", id="03", split_name="held")
        self.fixture("practice", id="04", split_name="tune", unit="tune", source="private/tune.cpp")
        self.fixture("reserve", id="05", split_name="held", extra=[dict(id="06", job="second")])

    def test_extended_cli_and_shared_units(self):
        self.extended_fixture()
        labels = self.root / "custom.json"
        self.save(labels, {key: self.target for key in ("04", "05", "06")})
        for split, ids in (("practice", {"04"}), ("reserve", {"05", "06"})):
            args = ["binary_score.py", str(self.root), "--split", split, "--arm", "v1", "--labels", str(labels)]
            with self.subTest(split=split), self.assertRaisesRegex(ValueError, "invalid split"):
                scorer.evaluate(self.root, split, "v1", labels)
            with patch.object(sys, "argv", args + ["--extended"]), contextlib.redirect_stdout(io.StringIO()) as out:
                scorer.main()
            report = json.loads(out.getvalue())
            self.assertEqual(report["split"], split)
            self.assertEqual(set(report["cases"]), ids)
            self.assertTrue(report["splitOverlapChecked"])
            self.assertEqual(report["summary"]["total"], 3 * len(ids))

    def test_extended_requires_every_preflight(self):
        self.extended_fixture()
        self.assertEqual(self.score(), scorer.evaluate(self.root, "tune", "v1", self.labels, extended=True))
        for name in ("tune", "held", "confirm", "practice", "reserve"):
            path = self.root / f"{name}-preflight/case-1/repeat-1/probes.json"
            saved = self.files.pop(path)
            try:
                with self.subTest(name=name), self.assertRaises(FileNotFoundError):
                    scorer.evaluate(self.root, "tune", "v1", self.labels, extended=True)
                if name in ("practice", "reserve"):
                    self.score()
            finally:
                self.files[path] = saved

    def test_extended_checks_second_reserve_job(self):
        self.extended_fixture()
        self.save(self.labels, {"05": self.target, "06": self.target})
        folder = self.root / "reserve-v1/case-2"
        last = folder / "repeat-3"
        for path, change in [
            (folder / "identity.json", dict(tree="0" * 40)),
            (last / "input.json", dict(claim="extra")),
            (last / "0002-response.json", dict(effort="high")),
            (last / "decision.json", dict(why="changed")),
        ]:
            saved = self.files[path]
            self.update(path, **change)
            try:
                with self.subTest(path=path), self.assertRaises(scorer.InvalidReplay):
                    scorer.evaluate(self.root, "reserve", "v1", self.labels, extended=True)
            finally:
                self.files[path] = saved

    def test_extended_boundaries(self):
        self.extended_fixture()
        for changes in (dict(id="01"), dict(job="tune"), dict(unit="held"), dict(source="private/confirm.cpp"),
                        dict(unit="reserve"), dict(source="private/reserve.cpp"), dict(split_name="practice")):
            self.fixture("practice", **(dict(id="04", split_name="tune") | changes))
            with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, "overlapping|invalid case"):
                scorer.evaluate(self.root, "tune", "v1", self.labels, extended=True)
        self.fixture("practice", id="04", split_name="tune")
        for changes in (dict(id="04"), dict(job="practice"), dict(unit="confirm"), dict(source="private/held.cpp"),
                        dict(unit="tune"), dict(source="private/tune.cpp"), dict(split_name="tune")):
            self.fixture("reserve", extra=[dict(id="06", job="second")], **(dict(id="05", split_name="held") | changes))
            with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, "overlapping|invalid case"):
                scorer.evaluate(self.root, "tune", "v1", self.labels, extended=True)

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
