#!/usr/bin/env python3
"""Small deterministic scorer for engine integration tests only."""
import difflib
import json
import pathlib
import subprocess
import sys

args = sys.argv
if "--help" in args:
    print(json.dumps({"usage": "gc check [--parts] parts_measured"}))
    sys.exit()
op = args[1]
header = pathlib.Path("include/repair.h")
source = "src/value.c" if header.exists() else "value.txt"
value = pathlib.Path(source)
if op != "keep":
    unit = args[args.index("--unit") + 1]
    assert unit == "demo"
    symbol = args[args.index("--function") + 1]
scores = {"base": 90, "wrong": 80, "right": 100, "forced": 100, "near": 97, "gain": 96, "further": 98, "slight": 94, "lower": 95, "stack": 99, "lost": 100,
          "frame-retry": 100, "dependent": 100, "unlisted": 100}
if op == "diff":
    rows = [dict(i=0, kind="delete", target="stwu r1, -0x30(r1)", ours=None)] if value.read_text().strip() == "base" else []
    result = dict(function=symbol, unit=unit, source=source,
                  score=scores[value.read_text().strip()], stack_only=value.read_text().strip() == "stack", rows=rows, more=0)
    if header.exists() and value.read_text().strip() == "near" and pathlib.Path(args[0]).parent == pathlib.Path("/opt/gc"):
        result["stack_only"] = True  # the optional compiler disagrees with stock
elif op == "why":
    result = dict(function=symbol, source=source, state="registers", differ=2, choice="register", value="the variable `x`",
                  original_needs="a higher number than the variable `y`", proved=True, edit="Declare the first one before the second one.")
elif op == "test":
    def score(variant):
        old = changed = value.read_text()
        for edit in variant["edits"]:
            if edit["path"] != source or changed.count(edit["old"]) != 1:
                return dict(id=variant["id"], score=None, error_kind="edit", decided_by=None,
                            error="Expected a unique match.", patch=None, ms=1)
            changed = changed.replace(edit["old"], edit["new"])
        patch = "".join(difflib.unified_diff(old.splitlines(True), changed.splitlines(True), "a/value.txt", "b/value.txt"))
        n = scores.get(changed.strip())
        return dict(id=variant["id"], score=n, delta=n-90 if n else None, stack_only=False,
                    decided_by="real" if n == 100 else "blood", rows=[], more=0, patch=patch, inside="1 value in a wrong register, 2 before.",
                    worse=[], error=None if n else "Syntax error", error_kind=None if n else "compile", ms=1)
    result = dict(results=sorted(map(score, json.load(open(args[-1]))["variants"]),
                                 key=lambda item: -(item["score"] or 0)))
elif op == "keep":
    assert args[-2] == "--edits"
    for edit in json.load(open(args[-1]))["edits"]:
        assert edit["path"] == source and value.read_text().count(edit["old"]) == 1
        value.write_text(value.read_text().replace(edit["old"], edit["new"]))
    result = dict(kept=True, files=[source])
elif op == "check":
    if "--support" in args and args[args.index("--support") + 1] == "Check the named fact.":
        assert args[args.index("--fact") + 1] == "include/repair.h:1"
        log = pathlib.Path(args[args.index("--log") + 1])
        assert log.read_bytes() == b'{"body":"original"}\n'
        try:
            log.open("ab").close()
            raise AssertionError("The log must be read only.")
        except OSError:
            pass
    fail = pathlib.Path("/tmp/fail-check-once")
    if fail.exists():
        fail.unlink()
        sys.exit("git add -A: fatal: unable to create threaded lstat: Resource temporarily unavailable")
    after = scores[value.read_text().strip()]
    if symbol == "other" and not header.exists():
        after = 100 if pathlib.Path("src/other.c").read_text().strip() == "right" else 90
    if symbol == "concurrent":
        after = 100
    status = "nothing" if after == 90 else "passed" if after > 90 else "rejected"
    result = dict(status=status, score_before=90, score_after=after, better=[], worse=[], map_errors=[], frame_parts=[], parts_measured=True,
                  reasons=["The score fell."] if after < 90 else [], files=[source],
                  patch=subprocess.check_output(["git", "diff", "HEAD"], text=True))
    if "--no-parts" in args:
        assert "--allow" in args and "--parts" not in args
        result["parts_measured"] = False
    if "--allow" in args and value.read_text().strip() == "stack":
        assert "--no-parts" in args
        allowed = json.loads(pathlib.Path(args[args.index("--allow") + 1]).read_text())
        assert allowed == [{"unit": "demo", "function": "demo", "to": 99, "change": "frame"}]
        result.update(status="rejected", score_before=100, reasons=["only the stack frame supports this edit"],
                      sizes=[], values=[], falls=[{"unit": unit, "function": symbol, "from": 100, "to": 99,
                                                 "bytes": 4, "change": "frame", "approved": True}])
        print(json.dumps(result))
        sys.exit(0)
    if "--allow" in args and value.read_text().strip() == "base":
        result.update(sizes=[], values=[], falls=[])
    if value.read_text().strip() == "frame-retry" and pathlib.Path("src/other.c").read_text().strip() == "base":
        result.update(status="rejected", reasons=["only the stack frame supports this edit"], falls=[],
                      frame_parts=[dict(id="frame-a", file="src/value.c", line=1, hunk="+frame-retry",
                                        exact=["demo"], moves=1, same_edit_proved_in=["gameLoop"])])
    if value.read_text().strip() == "lost":
        row = {"unit": "demo", "function": "exact", "to": 99.99, "change": "frame"}
        assert json.loads(pathlib.Path(args[args.index("--allow") + 1]).read_text()) == [row]
        result.update(falls=[dict(row, **{"from": 100}, bytes=4, approved=True),
                             dict(row, **{"from": 98.3}, function="frame", to=98.2, bytes=4)])
    if header.exists() and header.read_text().strip() == "unmoved":
        sys.exit("unexpected second check")
    if header.exists() and after == 100 and header.read_text().strip() in ("wrong-value", "fewer-votes"):
        assert args[-4:] == ["--tries", "20", "--support", "Verify the caller."]
        reason = ("demo in demo is at 100%, but uses a different name" if header.read_text().strip() == "wrong-value"
                  else "only the stack frame supports this edit: one vote short")
        result.update(status="rejected", reasons=[reason], values=[], falls=[])
    if header.exists() and after in (94, 96, 98):
        old = 96 if pathlib.Path("build/gc-base/src/value.c").read_text().strip() == "gain" else 90
        result.update(score_before=old, falls=[], better=[{"unit":unit, "function":symbol, "from":old, "to":after, "change":"code"}])
        if "--parts" in args:
            result["parts"] = [dict(id="adc01234", file=source, line=1, hunk="+gain", effect="code", proves=[symbol])]
    if header.exists() and after == 99:
        result.update(falls=[], warnings=["Wrong value in an unfinished function."], better=[{"unit":"demo", "function":"demo", "from":90, "to":99, "change":"code"}])
        if "--parts" in args:
            result["parts"] = [dict(id="ae9804ca", file=source, line=1, hunk="+stack", effect="code", proves=[symbol])]
            if pathlib.Path("src/other.c").read_text().strip() == "extra":
                result["parts"].append(dict(id="8edd4f20", file="src/other.c", line=1, hunk="+extra", effect="frame", proves=[]))
    if header.exists() and header.read_text().strip() == "shared" and "+++ b/include/repair.h" in result["patch"]:
        result.update(status="passed", score_after=95, falls=[], better=[
            {"unit": "demo", "function": name, "from": 90, "to": 95, "change": "code", "family": None}
            for name in ("demo", "other", "third")])
        other = pathlib.Path("src/other.c").read_text().strip()
        if other == "supported":
            assert args[-2:] == ["--support", "Compare the four callers."]
            for i in range(4):
                result["better"].append({"unit": "demo", "function": "match" + str(i), "from": 90, "to": 100, "change": "code"})
            result["falls"] = [{"unit": "demo", "function": "fall" + str(i), "from": 90,
                                "to": 89.91, "change": "code", "bytes": 0} for i in range(3)]
            concurrent = pathlib.Path("src/concurrent.cpp").read_text().strip()
            assert pathlib.Path("build/gc-base/revision").read_text().strip() == subprocess.check_output(
                ["git", "rev-parse", "HEAD"], text=True).strip()
            if concurrent == "void":
                result["better"].pop()
            if concurrent == "two":
                del result["better"][-2:]
            if concurrent == "deep":
                result["falls"][0]["to"] = 89.49
            if concurrent == "fall":
                result["falls"].append(dict(result["falls"][0], function="fourth"))
            if concurrent == "frame":
                result["better"][1]["change"] = "frame"
        elif other != "caller":
            result.update(status="rejected", worse=[{"function": "fourth"}])
    # The size of a helper in the linker map gets right, and a reader gets the number of the game. No score moves.
    if header.exists() and pathlib.Path("src/other.c").read_text().strip() in ("sized", "size-only") and "+++ b/src/other.c" in result["patch"]:
        lost = pathlib.Path("src/concurrent.cpp").read_text().strip() == "lost" and after == 90
        result.update(status="nothing" if lost and after == 90 else "passed", falls=[], sizes=[
            dict(unit="demo", function="helper", map=80, before=88, now=84 if lost else 80,
                 state="wrong" if lost else "repaired", callers=[] if lost else ["other"])], values=[
            dict(unit="demo", function="reader", original="1.0", before="2.0", now="3.0" if lost else "1.0",
                 state="wrong" if lost else "repaired")])
        if pathlib.Path("src/other.c").read_text().strip() == "size-only":
            result.update(values=[], evidence=["helper now matches its 80-byte map size."],
                          warnings=["An unfinished function uses another variable."])
    # Integer code errors need not track the whole-function score.
    errors = {90: 7, 94: 6, 95: 5, 96: 4, 98: 2, 99: 0, 100: 0}
    result.update(code_errors_before=errors.get(result["score_before"]), code_errors_after=errors.get(result["score_after"]))
    for row in result["better"]:
        row.update(code_errors_before=errors[row["from"]], code_errors_after=errors[row["to"]])
else:
    print(json.dumps({"error": "unknown command"}))
    sys.exit(2)
print(json.dumps(result))
