from contextlib import contextmanager, ExitStack
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

from matrix_score import HELD, evaluate, paired_bootstrap, preflight
from score import read, read_run
from test_quality_score import save


def fixture(root):
    cases = read(HELD)
    raw = {"accept": "natural", "review": "unsure", "reject": "nudge"}
    opus, astra, sol = "claude-opus-5-6", "gpt-6.3-astra", "gpt-6.1-sol"
    arms = {"held-preflight": ("high", "high"), "held-quality": ("high", "high"),
            "matrix/low": ("low", "low"), "matrix/medium": ("medium", "medium"),
            "matrix/xhigh": ("xhigh", "xhigh"), "matrix/sol-low": ("low", "medium"),
            "matrix/sol-high": ("high", "xhigh")}
    for arm, efforts in arms.items():
        folder = root / arm
        offline = arm == "held-preflight"
        mode = "preflight" if offline else "inference"
        names = (sol, sol) if "sol-" in arm else (opus, astra)
        models = [dict(model=m, effort=e) for m, e in zip(names, efforts, strict=True)]
        versions = ["v3", "v3"] if names == (sol, sol) else ["v1", "v2"]
        prompt = "old" if offline else "new"
        sources = {"quality.ts": prompt, "inputs.ts": "fixed", "cli.ts": "old", "replay.ts": "old"}
        if arm.startswith("matrix/"):
            sources.update({"cli.ts": "changed", "replay.ts": "changed", "matrix.ts": "added"})
        repeat = 1 if offline else 3
        save(folder / "manifest.json", dict(mode=mode, rubric="quality", models=models, repeat=repeat,
             parallel=4 if arm == "held-quality" else 8, image="image", bun="bun", started="today",
             selected=cases, casesHash=sha256(HELD.read_bytes()).hexdigest(), sources=sources,
             promptHash=sha256(prompt.encode()).hexdigest()))
        save(folder / "prompt.json", prompt)
        save(folder / "runtime.json", dict(versions=versions, archiveHash=save(folder / "archive.json", [])))
        results = []
        for i, case in enumerate(cases, 1):
            base = folder / f"case-{i}"
            key = dict(id=case["id"], job=case["job"])
            save(base / "identity.json", dict(**key, parent="p", patchHash="h", factsHash="f", tree="t",
                                              factsRevision="r"))
            for n in range(1, repeat + 1):
                attempt = base / f"repeat-{n}"
                digest = save(attempt / "input.json", dict(patch=f"--- a/{i}.cpp\n+++ b/{i}.cpp"))
                save(attempt / "schema.json", dict(id=i))
                result = dict(**key, repeat=n, mode=mode, inputHash=digest,
                              status="preflight" if offline else "complete")
                if offline:
                    save(attempt / "probes.json", "read grep glob diff draft why impact".split())
                else:
                    goal = raw[case["quality"]["decision"]]
                    first, second = "unsure", "natural"
                    if arm == "matrix/low":
                        first = ["natural", "nudge", "unsure"][n - 1]
                    if arm == "matrix/sol-low":
                        second = goal
                    if arm == "matrix/sol-high":
                        first = goal if i > 1 or n > 1 else "unsure"
                    result.update(first=first, second=second, combined="held")
                    save(attempt / "decision.json", dict(
                        verdict="held", ms=9999,
                        first=dict(**models[0], version=versions[0], verdict=first, ms=i, why="reject"),
                        second=dict(**models[1], version=versions[1], verdict=second, ms=100+i, why="review")))
                save(attempt / "result.json", result)
                results.append(result)
        save(folder / "results.json", results)


class Matrix(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.root = Path(temp.name)
        fixture(cls.root)

    def change(self, relative, **fields):
        return self.replace(relative, {**read(self.root / relative), **fields})

    @contextmanager
    def replace(self, relative, value):
        path = self.root / relative
        original = path.read_bytes()
        try:
            yield save(path, value)
        finally:
            path.write_bytes(original)

    def test_cli_ranks_readers_and_preserves_three_way_results(self):
        output = subprocess.check_output([sys.executable, "-B", Path(__file__).with_name("matrix_score.py"),
                                          self.root], text=True)
        report = json.loads(output)
        self.assertEqual(report, evaluate(self.root))
        ranking = report["ranking"]
        self.assertEqual(len({r["id"] for r in ranking}), 12)
        self.assertEqual([(r["id"], r["all"]["correct"]) for r in ranking[:2]],
                         [("gpt-6.1-sol/medium", 108), ("gpt-6.1-sol/high", 107)])
        self.assertEqual(ranking[0]["medianMs"], 118.5)
        self.assertEqual(ranking[0]["blind"]["correct"], 26 * 3)
        self.assertEqual(ranking[0]["contrasts"], {"correct": 21, "total": 21})
        self.assertEqual(set(report["opusAstra"]), {"low", "medium", "high", "xhigh"})
        self.assertEqual(report["opusAstra"]["low"]["byClass"]["review"]["correct"], 36)
        self.assertEqual(ranking[1]["medianMs"], 18.5)
        self.assertEqual(ranking[0]["all"]["varied"], 0)
        self.assertEqual(ranking[1]["all"]["varied"], 1)
        self.assertEqual(ranking[1]["all"]["majorityCorrect"], 36)
        self.assertEqual(report["pairedBootstrap"]["difference"], 1 / 108)
        self.assertTrue(report["pairedBootstrap"]["exploratory"])
        low = next(r for r in ranking if r["id"] == "claude-opus-5-6/low")
        self.assertEqual(low["all"], dict(cases=36, total=108, correct=36, correctByRepeat=[12, 12, 12],
                                          exactRate=1/3, majorityCorrect=12, varied=36))
        self.assertEqual(low["byClass"]["reject"]["correctByRepeat"], [0, 12, 0])
        self.assertEqual(low["byClass"]["review"]["majorityCorrect"], 12)
        self.assertEqual(low["falseAcceptOnReject"], 12)
        self.assertEqual(low["falseRejectOnAccept"], 12)
        self.assertEqual(low["predictions"][read(HELD)[0]["id"]],
                         dict(repeats=["accept", "reject", "review"], majority="review"))

    def test_bootstrap_keeps_all_repeats_of_each_pair_together(self):
        # Each case has one extra hit for A, on different repetitions. Every
        # paired resample must give the same difference despite that variation.
        labels = {"x": "accept", "y": "reject"}
        a = dict(id="a", predictions={"x": dict(repeats=["accept", "accept", "accept"]),
                                      "y": dict(repeats=["review", "reject", "review"])})
        b = dict(id="b", predictions={"x": dict(repeats=["review", "accept", "accept"]),
                                      "y": dict(repeats=["review", "review", "review"])})
        self.assertEqual(paired_bootstrap(labels, a, b)["ci95"], [1/3, 1/3])
        b["predictions"]["x"]["repeats"] = ["accept"] * 3
        b["predictions"]["y"]["repeats"] = ["reject"] * 3
        self.assertEqual(paired_bootstrap(labels, b, a)["ci95"], [0, 2/3])

    def test_single_cli_preflight_requires_the_same_prompt_and_sources(self):
        sources = read(self.root / "matrix/low/manifest.json")["sources"]
        with self.replace("held-preflight/prompt.json", "new"), self.change(
            "held-preflight/manifest.json", sources=sources, promptHash=sha256(b"new").hexdigest()
        ), self.change("held-quality/manifest.json", sources=sources):
            report = evaluate(self.root)
            self.assertEqual(report["config"]["matrixOverrides"], {})
            self.assertEqual(report["ranking"][0]["agreed"]["cases"], 26)
            with self.change("matrix/xhigh/manifest.json", sources={**sources, "inputs.ts": "drift"}):
                with self.assertRaisesRegex(ValueError, "source"):
                    evaluate(self.root)

    def test_rejects_changes_even_when_the_run_agrees_with_itself(self):
        for arm, field, value, error in [
            ("held-quality", "image", "other", "environment"),
            ("held-quality", "bun", "other", "environment"),
            ("held-quality", "rubric", "evidence", "rubric"),
            ("matrix/low", "casesHash", "other", "environment"),
            ("matrix/low", "sources", {"inputs.ts": "other"}, "source"),
            ("matrix/medium", "sources", {"cli.ts": "another"}, "source"),
            ("matrix/low", "sources", {"extra.ts": "added"}, "source"),
            ("held-quality", "sources", {"cli.ts": "other"}, "prompt"),
        ]:
            path = arm + "/manifest.json"
            if field == "sources":
                value = read(self.root / path)["sources"] | value
            with self.subTest(arm=arm, field=field), self.change(path, **{field: value}):
                with self.assertRaisesRegex(ValueError, error):
                    evaluate(self.root)
        arm = "matrix/low/"
        with self.change(arm + "manifest.json", promptHash=sha256(b"stale").hexdigest()):
            with self.assertRaisesRegex(ValueError, "different prompt"):
                with self.replace(arm + "prompt.json", "stale"):
                    evaluate(self.root)
        with self.replace(arm + "archive.json", ["changed"]) as digest:
            with self.change(arm + "runtime.json", archiveHash=digest):
                with self.assertRaisesRegex(ValueError, "environment"):
                    evaluate(self.root)

    def test_rejects_wrong_reader_timing_and_case_evidence(self):
        base = "held-quality/case-1/"
        path = base + "repeat-1/decision.json"
        first = read(self.root / path)["first"]
        for change, error in [({"model": "other"}, "reader"), ({"effort": "low"}, "reader"),
                              ({"version": "v9"}, "reader"), ({"ms": -1}, "latency"), ({"ms": True}, "latency")]:
            with self.subTest(change=change), self.change(path, first=first | change):
                with self.assertRaisesRegex(ValueError, error):
                    evaluate(self.root)
        with self.change(base + "identity.json", factsRevision="other"):
            with self.assertRaisesRegex(ValueError, "identity"):
                evaluate(self.root)
        with self.change(base + "repeat-2/schema.json", id=99):
            with self.assertRaisesRegex(ValueError, "schema"):
                evaluate(self.root)
        with self.change(base + "repeat-2/input.json", patch="other"):
            with self.assertRaisesRegex(ValueError, "input changed"):
                evaluate(self.root)
        with self.replace("held-quality/results.json", []):
            with self.assertRaisesRegex(ValueError, "result count"):
                evaluate(self.root)

    def test_matching_attempt_hashes_must_still_match_preflight(self):
        results = read(self.root / "held-quality/results.json")
        with ExitStack() as stack:
            for n in range(1, 4):
                base = f"held-quality/case-1/repeat-{n}/"
                digest = stack.enter_context(self.change(base + "input.json", patch="other"))
                results[n-1]["inputHash"] = digest
                stack.enter_context(self.replace(base + "result.json", results[n-1]))
            stack.enter_context(self.replace("held-quality/results.json", results))
            with self.assertRaisesRegex(ValueError, "different identity or input"):
                evaluate(self.root)

    def test_rejects_swapped_sol_efforts_even_with_matching_decisions(self):
        low = self.root / "matrix/sol-low"
        high = self.root / "matrix/sol-high"
        saved = low.rename(self.root / "saved")
        try:
            high.rename(low)
            with self.assertRaisesRegex(ValueError, "wrong models or effort"):
                evaluate(self.root)
        finally:
            low.rename(high)
            saved.rename(low)

    def test_requires_the_whole_held_split(self):
        with self.assertRaisesRegex(ValueError, "12 held"):
            preflight(self.root, read(HELD)[:-1])

    def test_rerun_only_replaces_an_entire_failed_case(self):
        cases = read(HELD)
        folder = self.root / "matrix/xhigh"
        key = cases[0]["id"]
        retry = folder.with_name("xhigh-" + key)
        retry.mkdir()
        for name in ("archive.json", "runtime.json", "prompt.json", "case-1"):
            (retry / name).symlink_to(folder / name)
        manifest = read(folder / "manifest.json")
        save(retry / "manifest.json", {**manifest, "selected": cases[:1], "parallel": 1})
        results = read(folder / "results.json")
        save(retry / "results.json", results[:3])
        with self.assertRaisesRegex(ValueError, "complete case"):
            read_run(folder, cases, reruns={key: retry})
        failed = {**results[0], "status": "error"}
        # Give the failing case its own result files, detached from the rerun.
        with TemporaryDirectory() as tmp:
            from shutil import copytree
            (retry / "case-1").unlink()
            copied = copytree(folder / "case-1", Path(tmp) / "copy")
            (retry / "case-1").symlink_to(copied)
            with self.replace("matrix/xhigh/results.json", [failed, *results[1:]]), self.replace(
                "matrix/xhigh/case-1/repeat-1/result.json", failed
            ):
                with self.assertRaisesRegex(ValueError, "incomplete"):
                    evaluate(self.root)
                report = evaluate(self.root, use_reruns=True)
                self.assertEqual(report["failedAttemptsReplacedByCase"], {"matrix/xhigh": {key: [1]}})
                with self.change(retry / "manifest.json", image="other"):
                    with self.assertRaisesRegex(ValueError, "rerun environment"):
                        evaluate(self.root, use_reruns=True)
