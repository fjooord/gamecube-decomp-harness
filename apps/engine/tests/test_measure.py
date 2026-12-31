"""Exercise the report boundary without a game, compiler, or live worker."""
import json
import os
import shutil
import subprocess
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "measure"))
import build


def approved(*args):
    return build.approval_refusal(*args) is None


def report(first, second):
    return json.dumps({
        "measures": {"matched_functions": [first, second].count(100), "total_functions": 2,
                     "matched_code": "50", "total_code": "100"},
        "units": [{"name": unit, "functions": [{"name": "same", "size": 50, "fuzzy_match_percent": score}]}
                  for unit, score in [("a", first), ("b", second)]],
    })


class CombinedBuild(unittest.TestCase):
    def test_clean_comparison_includes_declines_gains_and_missing_functions(self):
        self.assertEqual(build.compare_clean({("a", "f"): 100}, {("a", "f"): 100}), [])
        self.assertEqual(build.compare_clean({("a", "f"): 100, ("b", "f"): 80, ("c", "g"): 100},
                                             {("a", "f"): 80, ("b", "f"): 100, ("d", "g"): 100}), [
            dict(unit="a", symbol="f", before=100, after=80),
            dict(unit="b", symbol="f", before=80, after=100),
            dict(unit="c", symbol="g", before=100, after=None),
            dict(unit="d", symbol="g", before=None, after=100)])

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

    def attempt(self, output=None, exit_code=0, gate=None, **options):
        def ninja(*args):
            if args[0] == "/opt/gc/gc":
                return subprocess.CompletedProcess(args, 0, json.dumps(gate))
            self.assertFalse(self.report.exists())
            if output is not None:
                self.report.write_text(output)
            return build.subprocess.CompletedProcess(args, exit_code)
        with (patch.object(build, "run", ninja), patch.object(build, "commit") as commit,
              patch.object(build, "prepare", return_value="revision"),
              patch.object(build, "apply", return_value=(None, {"src/a.cpp"})),
              patch.object(build, "used_by_build", return_value=True)):
            result = build.measure({"mode": "add", "patch": "example", "unit": "a", "symbol": "same", **options})
            if "reason" in result:
                commit.assert_not_called()
            else:
                commit.assert_called_once()
            return result

    def test_audit_removal_checks_both_scores_and_does_not_waive_other_failures(self):
        row = {"unit": "a", "function": "same", "from": 100, "to": 99}
        fall = dict(row, approved=True, change="frame", bytes=4)
        request = dict(patch="-old", takeout=dict(rows=[row]))
        gate = dict(status="rejected", score_after=99, patch="-old", reasons=["only the stack frame supports this edit"],
                    worse=[], map_errors=[], sizes=[], values=[], falls=[fall], parts_measured=True, frame_parts=[])
        changes = [dict(unit="a", symbol="same", before=100, after=99)]
        self.assertIsNone(build.audit_refusal(request, gate, changes))
        # gc names a shared change in other words. It is the same frame vote.
        shared = ["only the stack frame supports a shared change of this edit: getRadius fails alone"]
        self.assertIsNone(build.audit_refusal(request, dict(gate, reasons=shared), changes))
        self.assertIsNotNone(build.audit_refusal(request, dict(gate, reasons=shared + ["wrong value"]), changes))
        self.assertIsNone(build.audit_refusal(request, dict(gate, status="nothing", reasons=[], falls=[]), []))
        self.assertIsNone(build.audit_refusal(request, dict(gate, parts_measured=False, frame_parts=[]), changes))
        for detail in [dict(worse=[row]),
                       dict(map_errors=["lost symbol"]), dict(sizes=[dict(state="lost")]),
                       dict(values=[dict(state="lost")]), dict(status="nothing", reasons=["lost original name"]),
                       dict(reasons=gate["reasons"] + ["wrong value"]), dict(falls=[]), dict(patch="-other"),
                       dict(falls=[dict(fall, approved=False)]), dict(falls=[dict(fall, change="code")])]:
            self.assertIsNotNone(build.audit_refusal(request, dict(gate, **detail), changes))
        for target in [dict(row, to=98.95), dict(row, to=99.05), dict(row, **{"from": 99.95})]:
            self.assertIsNone(build.audit_losses(dict(rows=[target]), changes, [fall]))
        for target in [dict(row, to=98.949), dict(row, to=99.051), dict(row, **{"from": 99.949}), dict(row, unit="b")]:
            self.assertIsNotNone(build.audit_losses(dict(rows=[target]), changes, [fall]))
        self.assertIsNotNone(build.audit_losses(request["takeout"], changes+[dict(changes[0], unit="b")], [fall]))

    def test_only_changed_edits_request_a_second_review(self):
        gate = dict(status="rejected", patch="+old", reasons=["Fall exceeds the owner's limit."])
        for options, reason in [({"allow": {"rows": []}}, "owner gate failed"),
                                ({"repair": []}, "repair gate failed"), ({"codeRight": True}, "code-right gate failed")]:
            self.assertEqual(self.attempt(report(100, 100), gate=gate, patch="+old", recheck=[], **options),
                             dict(reason=reason, detail=gate["reasons"][0]))
            self.assertEqual(self.attempt(report(100, 100), gate=gate, patch="+new", recheck=[], **options),
                             dict(reason="review changed patch"))

    def test_an_extra_frame_part_on_a_new_parent_needs_its_own_review(self):
        gate = dict(patch="example", status="passed", reasons=[], score_after=100, parts_measured=True,
                    frame_parts=[dict(id="12345678"), dict(id="34567890")])
        result = self.attempt(report(100, 100), gate=gate, recheck=[], reviewedParts=["12345678"])
        self.assertEqual(result, dict(reason="new frame part"))
        result = self.attempt(report(100, 100), gate=gate, recheck=[], reviewedParts=["12345678", "34567890"])
        self.assertNotIn("reason", result)

    def test_frame_rejection_needs_a_completed_measurement_and_answers_on_the_new_parent(self):
        gate = dict(status="rejected", score_after=100, patch="example", frame_parts=[],
                    reasons=["only the stack frame supports this edit: one vote short"])
        for missing in [gate, dict(gate, parts_measured=False), dict(gate, status="passed", reasons=[])]:
            self.assertIn("reason", self.attempt(report(100, 100), gate=missing, recheck=[]))
        measured = dict(gate, parts_measured=True, frame_parts=[dict(id="frame-a")])
        for mode in ("add", "replay"):
            self.assertEqual(self.attempt(report(100, 100), gate=measured, recheck=[], mode=mode),
                             dict(reason="new frame part"))
        self.assertNotIn("reason", self.attempt(report(100, 100), gate=measured, recheck=[], reviewedParts=["frame-a"]))

    def test_old_checker_or_missing_frame_list_cannot_publish(self):
        with patch.object(build, "run", return_value=subprocess.CompletedProcess([], 0, "gc check [--parts]")):
            with self.assertRaisesRegex(RuntimeError, "Update gc"):
                build.measure({"mode": "start"})
        gate = dict(status="passed", score_after=100, reasons=[], patch="example")
        for result in [gate, dict(gate, parts_measured=True), dict(gate, frame_parts=[], parts_measured=False)]:
            self.assertEqual(self.attempt(report(100, 100), gate=result, recheck=[])["reason"],
                             "compiler check failed on the current game")

    def test_recheck_a_moved_ordinary_match_during_correction(self):
        item = dict(unit="a", symbol="same", parent="old-parent", reviewedParts=["frame-a"])
        with (patch.object(build, "git", return_value="new-parent"), patch.object(build, "prepare"),
              patch.object(build, "measure", return_value=dict(reason="new frame part")) as measure):
            self.assertEqual(build.replay([item], []), [dict(reason="new frame part")])
            measure.assert_called_once_with(dict(item, mode="replay", recheck=[]))
            logged = dict(item, support="The original symbol", logArgs=["--log", "/tries/original", "--fact", "helper"])
            build.replay([logged], [])
            measure.assert_called_with(dict(logged, mode="replay", recheck=["--support", logged["support"], *logged["logArgs"]]))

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

    def test_a_new_caller_or_warning_requires_another_source_review(self):
        row = dict(unit="a", function="same")
        impact = dict(warnings=["known getter"], better=[row], falls=[])
        request = dict(patch="+text", reviewedImpact=impact)
        check = dict(patch="+text", status="passed", score_after=100, reasons=[], **impact)
        self.assertIsNone(build.match_refusal(request, check, {}))
        for extra in [dict(warnings=["another getter"]), dict(better=[row, dict(row, unit="b")]),
                      dict(falls=[dict(row, change="frame")])]:
            self.assertEqual(build.match_refusal(request, dict(check, **extra), {}), "review changed patch")

    def test_facts_override_a_prior_frame_decision(self):
        vote = "only the stack frame supports this edit: one vote short"
        request = dict(patch="+text")
        check = dict(request, status="rejected", score_after=100, reasons=[vote], worse=[], map_errors=[], falls=[])
        scores = {("u", "exact"): 100, ("u", "open"): 90}
        wrong = dict(unit="u", function="exact", state="wrong")
        self.assertIsNone(build.match_refusal(request, dict(check, values=[dict(wrong, function="open")]), scores))
        for extra in [dict(reasons=[vote, "other error"]), dict(values=[wrong]),
                      dict(values=[dict(wrong, state="lost", function="open")]), dict(map_errors=["changed"]),
                      dict(score_after=None), dict(worse=[wrong]), dict(falls=[dict(change="code")])]:
            self.assertIsNotNone(build.match_refusal(request, dict(check, **extra), scores))

    def test_owner_frame_limit_at_publish_correction_and_clean_replay(self):
        permit = dict(unit="b", function="same", to=99.8, change="frame")
        gains = [{"unit": "a", "function": name, "from": 90, "to": 95, "change": "code", "code_errors_before": 4, "code_errors_after": 2} for name in "xyz"]
        request = dict(allow=dict(by="Owner", words="Allow this frame", rows=[permit]), repair=gains, patch="edit")
        for modify, ok in [({}, True), (dict(to=99.749), False), (dict(change="code"), False),
                           (dict(approved=False), False), (dict(unit="c"), False),
                           ({"from": 99.9}, True), ({"from": 99.9, "approved": False}, False)]:
            row = {**permit, "from": 100, "to": 99.75, "approved": True, **modify}
            for losses in [[row], [row, dict(row, function="second")]]:
                valid = ok and len(losses) == 1
                changes = [dict(unit=r["unit"], symbol=r["function"], before=r["from"], after=r["to"])
                           for r in gains + losses]
                check = dict(status="passed", patch="edit", better=gains, falls=losses, score_after=95, worse=[])
                self.assertEqual(approved(request, check, changes, ["src/example.cpp"]), valid)
                self.assertFalse(approved(dict(request, repair=None), check, changes, ["a.h"]))
                self.assertEqual(approved(dict(request, mode="replay"), check, changes, ["a.h"]), valid)
                self.assertEqual(not build.unexpected_declines(changes, losses, request["allow"]), valid)
                expected = {(c["unit"], c["symbol"]): c["before"] for c in changes}
                item = dict(request, rechecked=dict(parent="base", better=gains, falls=losses))
                with patch.object(build, "git", return_value="base"):
                    if valid:
                        build.replay_scores(expected.copy(), changes, item)
                        self.assertRaises(ValueError, build.replay_scores, expected, changes, dict(item, allow=None))
                        self.assertRaises(ValueError, build.replay_scores, expected, changes, dict(item, rechecked=None))
                    else:
                        self.assertRaises(ValueError, build.replay_scores, expected, changes, item)

    def test_even_a_partial_decline_is_refused(self):
        self.previous.write_text(report(90, 85))
        self.assertEqual(self.attempt(report(100, 84))["reason"], "made others worse")
        self.assertEqual(self.previous.read_text(), report(90, 85))
        self.assertEqual(self.attempt(report(100, 85))["exact"], 1)
        self.assertEqual(self.previous.read_text(), report(100, 85))

    def test_listed_falls_allow_five_hundredths_of_drift_on_either_bound(self):
        fall = {"unit": "b", "function": "same", "from": 98.3, "to": 98.2, "bytes": 4}
        for start, end, falls in [
            (98.3, 98.2, [dict(fall, unit="a")]),
            (98.3, 98.2, [dict(fall, function="another")]),
            (98.3, 98.2, [fall, fall]),
            (98.3, 98.2, [dict(fall, **{"from": 100})]),
            (98.3, 98.14999999, [fall]),
            (98.25, 98.09999999, [fall]),
            (100, 99.99, [fall]),
        ]:
            with self.subTest(start=start, end=end, falls=falls):
                self.previous.write_text(report(90, start))
                self.assertEqual(self.attempt(report(100, end), falls=falls)["reason"], "made others worse")
                self.assertEqual(self.previous.read_text(), report(90, start))
        for start, end in [(98.3, 98.2), (98.4, 98.29999999), (98.28, 98.19999999),
                           (98.4, 98.15), (98.25, 98.1), (98.2, 98.15)]:
            self.previous.write_text(report(90, start))
            self.assertEqual(self.attempt(report(100, end), falls=[fall])["exact"], 1)

    def test_code_gain_uses_only_integer_errors_outside_the_frame_and_requires_supported_parts(self):
        self.assertEqual(build.code_gain(6, 3, 400), dict(bytes=400, before=6, after=3))
        self.assertEqual(build.code_gain(4, 2, 400), dict(bytes=400, before=4, after=2))
        self.assertEqual(build.code_gain(50, 47, 400), dict(bytes=400, before=50, after=47))
        for start, end in [(6, 4), (5, 3), (50, 48), (1, 1), (0, 0), (5, -1), (6, 2.5), (None, 0), (True, 0)]:
            self.assertIsNone(build.code_gain(start, end, 400))
        request = dict(unit="a", symbol="same", patch="seen", codeGain=True)
        part = dict(file="a.cpp", line=1, effect="code", proves=["same"])
        check = dict(status="passed", patch="seen", worse=[], falls=[], score_before=90, score_after=95, parts=[part],
                     code_errors_before=8, code_errors_after=5, better=[dict(unit="a", function="same", change="code",
                     code_errors_before=8, code_errors_after=5, **{"from": 90, "to": 95})])
        gains = [dict(unit="a", symbol="same", before=90, after=95)]
        self.assertTrue(approved(request, check, gains, set()))
        for changed in (dict(better=[]), dict(code_errors_after=None), dict(code_errors_before=9), dict(map_errors=["lost name"]), dict(better=[dict(check["better"][0], change="frame")]),
                        dict(sizes=[dict(state="lost")]), dict(values=[dict(state="lost")]),
                        dict(parts=[]), dict(parts=[dict(part, effect="none")]), dict(frame_parts=[part]),
                        dict(falls=[dict(change="frame")]), dict(parts=[dict(part, effect="kept")])):
            self.assertFalse(approved(request, dict(check, **changed), gains, set()))

    def test_frame_gain_and_a_siblings_code_gain_cannot_substitute_for_the_target(self):
        # Four stack offsets are fixed. One wrong immediate becomes another wrong immediate.
        self.previous.write_text(report(99.166, 80))
        gate = dict(status="passed", parts_measured=True, frame_parts=[], patch="example", score_before=99.166,
                    score_after=99.833, reasons=[], worse=[], falls=[], code_errors_before=2, code_errors_after=2,
                    better=[dict(unit="a", function="same", change="code", code_errors_before=2, code_errors_after=2,
                                 **{"from": 99.166, "to": 99.833}),
                            dict(unit="b", function="same", change="code", code_errors_before=7, code_errors_after=4,
                                 **{"from": 80, "to": 81})],
                    parts=[dict(file="shared.h", line=1, effect="code", proves=["b same"])])
        result = self.attempt(report(99.833, 81), gate=gate, codeGain=1)
        self.assertEqual(result["reason"], "code-gain gate failed")
        self.assertIn("outside the stack frame", result["detail"])

    def test_code_gain_replay_checks_the_right_target_parent_size_and_remaining_error(self):
        proof = dict(unit="a", symbol="same", bytes=400, parent="right", before=10, after=7)
        item = dict(unit="a", symbol="same", codeGain=1)
        gains = [dict(unit="a", symbol="same", before=90, after=93)]
        def replay(**overrides):
            build.replay_scores({("a", "same"): 90}, gains, dict(item, gainProof=dict(proof, **overrides)))
        with patch.object(build, "git", return_value="right"):
            replay()
            for changed in [dict(after=8), dict(after=6.5), dict(parent="wrong"), dict(bytes=0), dict(symbol="other"), dict(unit="b")]:
                with self.assertRaisesRegex(ValueError, "code gain"):
                    replay(**changed)

    def test_code_right_requires_target_gain_below_100_and_no_loss_even_in_the_frame(self):
        item = dict(unit="a", symbol="same", patch="+seen", codeRight=True)
        part = dict(file="a.cpp", line=7, effect="code", proves=["same"])
        check = dict(status="passed", patch="+seen", worse=[], falls=[], score_before=90, score_after=99, parts=[part])
        gain = dict(unit="a", symbol="same", before=90, after=99)
        other = dict(unit="b", symbol="same", before=90, after=92)
        scores = {("a", "same"): 90, ("b", "same"): 90}
        self.assertTrue(approved(item, check, [gain, other], set()))
        build.replay_scores(scores.copy(), [gain, other], item)
        for changes in ([other], [dict(gain, after=90)], [dict(gain, after=100)], [gain, dict(other, after=89.999)]):
            self.assertFalse(approved(item, check, changes, set()))
            with self.assertRaisesRegex(ValueError, "code-right"):
                build.replay_scores(scores.copy(), changes, item)
        for changed in (dict(patch="+other"), dict(score_after=98), dict(falls=[{"change": "frame"}]),
                        dict(parts=[]), dict(parts=[part, dict(part, effect="frame")]), dict(parts=[dict(part, proves=[])])):
            self.assertFalse(approved(item, dict(check, **changed), [gain], set()))

    def test_shared_repair_recounts_distinct_code_gains_and_refuses_every_loss(self):
        proof = [dict(unit="a", function=str(i), change="code", family=None, code_errors_before=4, code_errors_after=2, **{"from": 90, "to": 95})
                 for i in range(4)]
        changes = [dict(unit="a", symbol=str(i), before=90, after=95) for i in range(4)]
        proof[0]["family"] = proof[1]["family"] = "same"
        self.assertTrue(build.enough_gains(changes, proof))
        self.assertFalse(build.enough_gains(changes[:3], proof))
        self.assertFalse(build.enough_gains(changes, [*proof[:3], dict(proof[-1], change="frame")]))
        scores = {("a", str(i)): 90 for i in range(4)}
        build.replay_scores(scores.copy(), changes, {"repair": proof})
        old = [{k: v for k, v in r.items() if not k.startswith("code_errors_")} for r in proof]
        build.replay_scores(scores.copy(), changes, {"repair": old})
        self.assertFalse(build.enough_gains(changes, old))
        self.assertTrue(build.repair_refusal(dict(mode="replay"), changes, old, []))
        for rows in [old[:-1] + proof[-1:], [dict(r, code_errors_after=4) for r in proof]]:
            with self.assertRaisesRegex(ValueError, "Unverified shared repair"):
                build.replay_scores(scores.copy(), changes, {"repair": rows})
        with self.assertRaisesRegex(ValueError, "Unverified shared repair"):
            build.replay_scores(scores, changes[:3], {"repair": proof})
        with self.assertRaisesRegex(ValueError, "Unapproved decline"):
            build.replay_scores(scores, [*changes, dict(unit="b", symbol="other", before=97, after=96.999)], {"repair": proof})

    def test_moved_repair_needs_the_reviewed_text_gains_and_bounded_falls(self):
        def row(name, end, start=90):
            return {"unit": "u", "function": name, "from": start, "to": end, "change": "code", "code_errors_before": 4, "code_errors_after": 0}
        gains = [row("target", 99), row("a", 100), row("b", 100), row("c", 100)]
        fall = row("loss", 89.5)
        request = dict(patch="reviewed", repair=gains, falls=[fall])

        def fits(better=gains, falls=(fall,), files=("include/a.h",), **overrides):
            check = dict(status="passed", patch="reviewed", score_after=99, worse=[], better=better, falls=list(falls))
            changes = [dict(unit=r["unit"], symbol=r["function"], before=r["from"], after=r["to"])
                       for r in better + list(falls)]
            return approved(request, {**check, **overrides}, changes, files)

        self.assertTrue(fits())
        self.assertTrue(fits(falls=[row("loss", 90, 90.4)]))
        # Another import moved the lines and changed the ones around them. The edits are the same.
        text = "diff --git a/a.h b/a.h\nindex {} 100644\n--- a/a.h\n+++ b/a.h\n@@ -{} @@\n {}\n-old\n+{}\n"
        request["patch"] = text.format("111..222", "8,2 +8,2", "before", "new")
        self.assertTrue(fits(patch=text.format("333..444", "9,2 +9,2", "other", "new")))
        self.assertFalse(fits(patch=text.format("111..222", "8,2 +8,2", "before", "newer")))
        self.assertFalse(fits(patch=request["patch"], formatted=["a.h"]))
        request["patch"] = "reviewed"
        self.assertFalse(fits(status="rejected"))
        self.assertFalse(fits(falls=[row("loss", 99.9, 100)]))
        self.assertFalse(fits(falls=[row("loss", 89.49999)]))
        self.assertFalse(fits(better=[*gains[:-1], row("c", 99)]))
        self.assertFalse(fits(better=[*gains[:2], *[dict(r, family="copy") for r in gains[2:]]]))
        self.assertTrue(fits(files=["src/a.cpp"], falls=[]))
        self.assertFalse(fits(files=["src/a.cpp"], falls=[], better=[*gains, dict(row("d", 95), change="frame")]))
        request["falls"] = [row("loss", 89.9)]
        self.assertFalse(fits(falls=[row("loss", 89.89)]))  # No 0.05 drift on the reviewed loss.
        request["falls"] = [row("loss", 89.4)]
        self.assertFalse(fits(falls=[row("loss", 89.49)]))

    def test_a_repaired_size_needs_no_gain_and_only_frame_falls_beside_it(self):
        def size(name="helper", state="repaired"):
            return dict(unit="u", function=name, map=80, before=88, now=80, state=state, callers=["read"])
        frame = {"unit": "u", "function": "target", "from": 90, "to": 91, "change": "frame"}
        fall = {"unit": "u", "function": "loss", "from": 90, "to": 89.99, "change": "frame"}
        def value(original="1.0", state="repaired"):
            return dict(unit="u", function="helper", original=original, before="2.0", now="1.0", state=state)
        request = dict(patch="reviewed", repair=[], facts=[size(), size("other", "unproved")], falls=[])

        def fits(better=(), falls=(), sizes=(size(),), values=(), files=("src/a.cpp",), **overrides):
            check = dict(status="passed", patch="reviewed", score_after=91, worse=[], better=list(better), falls=list(falls),
                         sizes=list(sizes), values=list(values))
            changes = [dict(unit=r["unit"], symbol=r["function"], before=r["from"], after=r["to"]) for r in [*better, *falls]]
            return approved({**request, **overrides}, check, changes, files)

        self.assertTrue(fits())
        self.assertTrue(fits(better=[frame]))
        self.assertFalse(fits(sizes=[size(state="wrong")]))
        self.assertFalse(fits(sizes=[size("other")]))  # Another size than the reviewed one.
        self.assertTrue(fits(sizes=[size("other")], mode="replay"))
        self.assertFalse(fits(sizes=[]))
        self.assertTrue(fits(sizes=[], values=[value()], facts=[value()]))
        self.assertFalse(fits(sizes=[], values=[value()]))  # The reviewed size is gone.
        self.assertFalse(fits(values=[value("5.0")], facts=[size(), value()]))
        self.assertFalse(fits(falls=[fall], **{"mode": "replay"}))
        # Finished callers may fall by their frame when the owner allowed each of them.
        drop, tug = ({"unit": "u", "function": n, "from": 100, "to": to, "change": "frame", "approved": True} for n, to in (("drop", 99.86), ("tug", 99.91)))
        allow = dict(rows=[dict(unit="u", function=r["function"], to=r["to"], change="frame") for r in (drop, tug)])
        for falls, rows, valid in [
                ([drop, tug], allow["rows"], True),
                ([drop, tug], allow["rows"][:1], False),
                ([drop, tug, fall], allow["rows"], False),  # The review did not see this one.
                ([drop, dict(tug, approved=False)], allow["rows"], False),
                ([drop, dict(tug, change="code")], allow["rows"], False),
                ([drop, dict(tug, to=99.85)], allow["rows"], False)]:
            for mode in ("add", "replay"):
                self.assertEqual(fits(falls=falls, allow=dict(rows=rows), mode=mode), valid, (falls, rows, mode))
        self.assertFalse(fits(falls=[drop, tug], allow=allow, sizes=[size(state="wrong")]))
        # An unfinished caller needs no row, as in gc. The review must have seen it.
        for change, valid in [({}, True), (dict(change="code"), False), ({"from": 100}, False)]:
            seen = {**fall, **change}
            request["falls"] = [seen]
            for falls in ([seen], [drop, tug, seen]):
                self.assertEqual(fits(falls=falls, allow=allow), valid, falls)
        item = dict(repair=[], facts=[size()])
        build.replay_scores({}, [], item)
        for change in (dict(facts=[]), dict(facts=[size(state="unproved")]), dict(falls=[dict(fall, change="code")])):
            with self.assertRaisesRegex(ValueError, "Unverified shared repair"):
                build.replay_scores({}, [], {**item, **change})

    def test_corrected_score_history_checks_the_new_parent_without_rejudging_older_builds(self):
        def row(name, end):
            return {"unit": "u", "function": name, "from": 90, "to": end, "change": "code", "code_errors_before": 4, "code_errors_after": 0}
        gains = [row("target", 99), row("a", 100), row("b", 100), row("c", 100)]
        item = dict(repair=gains, falls=[row("loss", 89.5)])

        def replay(better, end, parent=None):
            falls = [row("loss", end)]
            changes = [dict(unit="u", symbol=r["function"], before=90, after=r["to"]) for r in better + falls]
            scores = {("u", c["symbol"]): 90 for c in changes}
            checked = dict(parent=parent, better=better, falls=falls) if parent else None
            with patch.object(build, "git", return_value="corrected"):
                build.replay_scores(scores, changes, dict(item, rechecked=checked))

        replay(gains[:-1], 89.49)  # An unchanged historical build keeps its original tolerance.
        replay([gains[1], gains[2], row("new", 100)], 89.5, "corrected")
        for better, end, parent in [(gains[:-1], 89.5, "corrected"), (gains, 89.49, "corrected"), (gains, 89.5, "wrong")]:
            with self.assertRaisesRegex(ValueError, "Unverified corrected repair"):
                replay(better, end, parent)

    def test_prepared_results_cannot_hide_a_fall_or_reuse_an_approval(self):
        self.previous.write_text(report(90, 85))
        item = {"unit": "a", "symbol": "same"}
        change = dict(unit="b", symbol="same", before=85, after=84)
        saved = dict(report="digest", revision="rev", changes=[change])
        with self.assertRaisesRegex(ValueError, "Unapproved decline"):
            build.replay([item], [saved])
        item["falls"] = [{"unit": "b", "function": "same", "from": 85, "to": 84, "bytes": 4}]
        saved["changes"].append(dict(change, before=84, after=83))
        with self.assertRaisesRegex(ValueError, "Inconsistent score history"):
            build.replay([item], [saved])
        saved["changes"] = [dict(unit="a", symbol="same", before=90, after=100)]

        def fake_build(request):
            if request["mode"] == "restore":
                return {}
            self.previous.write_text(report(100, 84))
            return saved
        with patch.object(build, "measure", fake_build), patch.object(build, "git", return_value="rev"):
            with self.assertRaisesRegex(ValueError, "did not reproduce"):
                build.replay([item], [saved])


class PatchBoundary(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(tmp.name)
        build.git("init", "-q")
        for directory in ("src", "libs", "include", "tools"):
            Path(directory).mkdir()
        Path("tools/validate.py").write_text("example\n")
        Path("src/a.c").write_text("original\n")
        Path("libs/unused.c").write_text("original\n")
        Path("base.json").write_text(report(50, 100))
        Path("updated.json").write_text(report(100, 100))
        # A real Ninja edge and compiler-style dependency file, including an
        # absolute header path. The other source exists but is never compiled.
        Path("build.ninja").write_text(
            "rule compile\n"
            "  command = cp updated.json $out && echo '$out: $in " + str(Path.cwd()) +
            "/include/new.h' > $out.d\n"
            "  deps = gcc\n"
            "  depfile = $out.d\n"
            "build report.json: compile src/a.c\n"
            "default report.json\n")
        build.git("add", ".")
        build.git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base")
        for name, value in [("previous", Path("base.json")), ("report", Path("report.json"))]:
            mock = patch.object(build, name, value)
            mock.start()
            self.addCleanup(mock.stop)

    def candidate(self):
        build.git("add", "-A", "--", "src", "libs", "tools", "include")
        diff = subprocess.check_output(["git", "diff", "--cached", "--find-renames"], text=True)
        build.git("reset", "--hard", "-q", "HEAD")
        return diff

    def test_rename_cannot_hide_removal_of_a_tool(self):
        Path("tools/validate.py").rename("src/validation.c")
        diff = self.candidate()
        self.assertIn("rename from tools/validate.py", diff)
        self.assertEqual(build.apply(diff)[0], "invalid patch")
        self.assertIn("tools/validate.py", build.changed_files("--cached"))

    def test_shared_versions_keep_only_the_original_examples(self):
        base = Path("build/gc-base")
        for path in ("src", "libs", "include", "build/GMSJ01/src"):
            (base / path).mkdir(parents=True)
        Path("objdiff.json").write_text("{}")
        build.report.write_text(report(100, 100))
        for name in ("like.pickle", "inlines.tsv"):
            (base / name).write_text("original")
            os.utime(base / name, (1, 1))
        with patch.object(build.shutil, "rmtree"), patch.object(build, "git", return_value="next"), \
                patch.object(build.subprocess, "run") as command:
            build.prepare()
            self.assertEqual([call.args[0][0] for call in command.call_args_list], ["cp"] * 4)
        for name in ("like.pickle", "inlines.tsv"):
            self.assertEqual((base / name).read_text(), "original")

    @unittest.skipUnless(shutil.which("ninja"), "needs Ninja")
    def test_every_file_must_be_used_even_if_the_target_matches(self):
        for path in ("src/extra.cpp", "libs/unused.c"):
            with self.subTest(path=path):
                Path("src/a.c").write_text("changed\n")
                Path(path).write_text("uncompiled\n")
                diff = self.candidate()
                result = build.measure({"mode": "add", "unit": "a", "symbol": "same", "patch": diff})
                self.assertEqual(result, {"reason": "unused file"})
                self.assertEqual(build.previous.read_text(), report(50, 100))
                self.assertEqual(build.git("rev-list", "--count", "HEAD"), "1")
                build.git("reset", "--hard", "-q", "HEAD")

    @unittest.skipUnless(shutil.which("ninja"), "needs Ninja")
    def test_accepts_an_explicit_input_and_a_new_compiler_dependency(self):
        Path("src/a.c").write_text("changed\n")
        Path("include/new.h").write_text("header\n")
        diff = self.candidate()
        with patch.dict(os.environ), patch.object(build, "prepare", return_value="revision"):
            result = build.measure({"mode": "add", "unit": "a", "symbol": "same", "patch": diff, "started": 1700000000000})
        self.assertEqual(result["exact"], 2)
        self.assertEqual(build.git("rev-list", "--count", "HEAD"), "2")


if __name__ == "__main__":
    unittest.main()
