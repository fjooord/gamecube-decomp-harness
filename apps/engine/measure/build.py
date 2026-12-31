"""Run inside the engine sandbox. Only aggregate measurements leave the copy."""
import hashlib
import json
import os
from decimal import Decimal
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

report = Path("build/GMSJ01/report.json")
previous = Path("/tmp/engine-previous.json")


def run(*args, patch=None):
    return subprocess.run(args, input=patch, text=True, capture_output=True)


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def read(path, sizes=None):
    raw = path.read_bytes()
    data = json.loads(raw)
    scores = {}
    for unit in data["units"]:
        for f in unit.get("functions", []):
            key = unit["name"], f["name"]
            score = f.get("fuzzy_match_percent", 0)
            if key in scores or not 0 <= score <= 100:
                raise ValueError("Invalid function")
            scores[key] = score
            if sizes is not None and key in sizes:
                sizes[key] = int(f["size"])
    m = data["measures"]
    matched, total = int(m["matched_code"]), int(m["total_code"])
    exact = sum(v == 100 for v in scores.values())
    if (not scores or exact != m.get("matched_functions", 0) or len(scores) != m["total_functions"]
            or not 0 <= matched <= total or not total):
        raise ValueError("Inconsistent report")
    return scores, dict(exact=exact, total=len(scores), matchedBytes=matched, codeBytes=total,
                        report=hashlib.sha256(raw).hexdigest())


def changed_files(*revisions):
    # With rename detection, --name-only hides the deleted source of a rename.
    raw = subprocess.check_output(["git", "diff", "--no-renames", "--name-only", "-z", *revisions], text=True)
    return set(raw.split("\0")) - {""}


def edits(patch):
    # Include filenames, signs, order, whitespace and missing final newlines.
    # A new parent can move a hunk or change context without changing the edit.
    return [line for line in patch.split("\n") if line.startswith(("+", "-", "\\ "))]


def apply(patch):
    if run("git", "apply", "--3way", "-", patch=patch).returncode:
        return "conflict", set()
    paths = changed_files("--cached")
    if not paths or not all(p.startswith(("src/", "include/", "libs/")) and
                            p.endswith((".h", ".hpp", ".c", ".cpp", ".cp", ".inc")) and
                            Path(p).is_file() and not Path(p).is_symlink() for p in paths):
        return "invalid patch", set()
    merged = subprocess.check_output(["git", "diff", "--cached", "--no-renames"], text=True)
    if edits(merged) != edits(patch):
        return "review changed patch", set()
    return None, paths


def commit(request):
    # Replay uses the same job start time, parent, tree and message. This
    # reproduces even the commit IDs after loss of the entire working copy.
    stamp = f"@{request['started'] // 1000} +0000"
    os.environ.update(GIT_AUTHOR_DATE=stamp, GIT_COMMITTER_DATE=stamp,
                      GIT_AUTHOR_NAME="Engine", GIT_COMMITTER_NAME="Engine",
                      GIT_AUTHOR_EMAIL="engine@example.invalid", GIT_COMMITTER_EMAIL="engine@example.invalid")
    action = ("Audit removal for" if request.get("takeout") else "Code right, stack open for" if request.get("codeRight")
              else "Code gain for" if request.get("codeGain") else "Match")
    git("commit", "-qm", f"{action} {request['symbol']} in {request['unit']}")


def prepare():
    # Same inputs as prepare-game.sh. Never update a published version.
    base = Path("build/gc-base")
    for path in ("src", "libs", "include", "build/GMSJ01/src"):
        shutil.rmtree(base / path)
        subprocess.run(["cp", "-a", "--reflink=always", path, base / path], check=True)
    for path in (Path("objdiff.json"), report):
        shutil.copy2(path, base / path.name)
    revision = git("rev-parse", "HEAD")
    (base / "revision").write_text(revision + "\n")
    # Keep like.pickle and inlines.tsv from the original prepared game.
    # Rebuilding here would let a worker's match become evidence for another.
    # base/people stays too: it holds what people wrote.
    return revision


def compare_clean(expected, actual):
    return [dict(unit=key[0], symbol=key[1], before=expected.get(key), after=actual.get(key))
            for key in sorted(expected.keys() | actual.keys()) if expected.get(key) != actual.get(key)]


def listed(row, allow):
    return next((r for r in (allow or {}).get("rows", [])
                 if r["unit"] == row["unit"] and r["function"] == row["function"]), None)


def owner_fall(row, allow):
    # The score cannot identify a frame change. Require both the signed
    # import and gc's proof for this exact function on the current parent.
    permit = listed(row, allow)
    return (permit is not None and row.get("approved") is True and 0 <= row["to"] < row["from"] <= 100
            and row.get("change") == permit["change"] == "frame"
            and Decimal(str(row["to"])) >= Decimal(str(permit["to"])) - Decimal("0.05"))


def frame_fall(row, allow):
    # As in gc: beside a proof an unfinished function may fall by its frame alone.
    # A row that the owner names must keep to its limit.
    if row.get("approved") or listed(row, allow):
        return owner_fall(row, allow)
    return row.get("change") == "frame" and 0 <= row["to"] < row["from"] < 100


def audit_losses(audit, changes, falls):
    # No permitted interval for a removal. Both rounded endpoints must match.
    limits = {(r["unit"], r["function"]): r for r in audit["rows"]}
    losses = {(c["unit"], c["symbol"]): c for c in changes if c["after"] < c["before"]}
    if len(losses) != len(falls):
        return "The frame losses differ from the linked game."
    for fall in falls:
        key = fall["unit"], fall["function"]
        row, change = limits.get(key), losses.pop(key, None)
        if (not row or not change or fall.get("approved") is not True or fall.get("change") != "frame"
                or (change["before"], change["after"]) != (fall["from"], fall["to"])
                or any(abs(Decimal(str(fall[k])) - Decimal(str(row[k]))) > Decimal("0.05") for k in ("from", "to"))):
            return "Unapproved audit loss in " + fall["function"] + "."
    return None


def audit_refusal(request, check, changes):
    # A removal can undo a frame vote. No other rejection is waived.
    if check.get("status") not in ("passed", "nothing", "rejected") or check.get("score_after") is None:
        return "The compiler could not check the audit removal."
    if check.get("formatted") or edits(check.get("patch", "")) != edits(request["patch"]):
        return "The patch differs from the audit import."
    reasons = check["reasons"]
    frame = len(reasons) == 1 and reasons[0].startswith("only the stack frame supports ")
    if (check["status"] == "rejected" and not frame) or (reasons and not frame):
        return " ".join(reasons) or "The compiler refused the audit removal."
    if check["worse"] or check["map_errors"] or any(r["state"] == "lost" for r in check["sizes"] + check["values"]):
        return "The removal loses code, a map size, a value or a name."
    # Removing a reviewed edit needs no new vote on its individual parts.
    return audit_losses(request["takeout"], changes, check["falls"])


def unexpected_declines(changes, falls, allow=None):
    # A concurrent change can move either endpoint. The fresh check permits
    # 0.05 points of drift on the new score or on the size of the loss.
    drift = Decimal("0.05")
    limits = {}
    approved = set()
    for f in falls:
        key = f["unit"], f["function"]
        start, end = f["from"], f["to"]
        if key in limits:
            approved.discard(key)
            limits[key] = None
        elif owner_fall(f, allow):
            approved.add(key)
            limits[key] = (start, end)
        elif f.get("approved") or listed(f, allow) or not 0 <= end < start < 100:
            limits[key] = None
        else:
            limits[key] = Decimal(str(end)) - drift, Decimal(str(start)) - Decimal(str(end)) + drift
    refused = []
    for c in changes:
        start, end = c["before"], c["after"]
        if end >= start:
            continue
        key = c["unit"], c["symbol"]
        limit = limits.get(key)
        if key in approved:
            if limit != (start, end):
                refused.append(c)
            continue
        if start == 100 or not limit or (Decimal(str(end)) < limit[0] and Decimal(str(start)) - Decimal(str(end)) > limit[1]):
            refused.append(c)
    return refused


def code_vote(row, legacy=False):
    old, new = row.get("code_errors_before"), row.get("code_errors_after")
    return (row.get("change") == "code" and row["to"] > row["from"]
            and (legacy or type(old) is int and type(new) is int and 0 <= new < old))


def enough_gains(changes, proof, recorded=False):
    # Old publications had no counts. Only an unchanged historical proof can use those votes.
    legacy = recorded and all("code_errors_before" not in r and "code_errors_after" not in r for r in proof)
    # Recount on this parent. A concurrent patch may have removed a gain
    # that the isolated scorer saw, or finished a copy of a template.
    nearer = {(c["unit"], c["symbol"]) for c in changes if c["after"] > c["before"]}
    families = set()
    for row in proof:
        key = row["unit"], row["function"]
        if code_vote(row, legacy) and key in nearer:
            nearer.remove(key)
            families.add(row.get("family") or key)
    return len(families) >= 3


def facts_of(check):
    # What gc proves outside of the scores: a function that the linker took out has the
    # size of the map only since this patch, or a function uses the original's value.
    return [*(check.get("sizes") or []), *(check.get("values") or [])]


def repaired(facts):
    return {(f["unit"], f["function"], f.get("original")) for f in facts or [] if f["state"] == "repaired"}


def proved(changes, proof, facts, falls, allow=None, *, recorded=False):
    # Beside a repaired size, value or name only frame falls may stand.
    return enough_gains(changes, proof, recorded) or bool(repaired(facts)) and all(frame_fall(r, allow) for r in falls or [])


def stock_diff(request):
    # gc finds the optional Blood compiler next to its own executable. In
    # this private directory it can only use the game's stock MWCC via wibo.
    with tempfile.TemporaryDirectory() as path:
        gc = shutil.copy2("/opt/gc/gc", path)
        raw = subprocess.check_output([gc, "diff", "--function", request["symbol"],
                                       "--unit", request["unit"], "--rows", "1"])
    diff = json.loads(raw)
    if diff.get("error") or diff["unit"] != request["unit"] or diff["function"] != request["symbol"]:
        raise ValueError("Cannot confirm the target with stock MWCC")
    if request.get("gain"):
        key = request["unit"], request["symbol"]
        sizes = {key: None}
        scores, _ = read(Path("build/gc-base/report.json"), sizes)
        diff["gain"] = code_gain(request.get("code_errors_before"), request.get("code_errors_after"), sizes[key])
        diff["before"] = scores[key]
    return diff


# The score includes stack movement. Only gc can count errors outside the frame.
def code_gain(before, after, size):
    if (type(size) is not int or size <= 0 or type(before) is not int or type(after) is not int
            or not 0 <= after < before or before - after < 3 and 2 * after > before):
        return None
    return dict(bytes=size, before=before, after=after)


def partial(item):
    return item.get("codeRight") or item.get("codeGain")


def code_right_scores(item, changes):
    return (all(c["after"] > c["before"] for c in changes)
            and any(c["unit"] == item["unit"] and c["symbol"] == item["symbol"] and c["after"] < 100
                    for c in changes))


def match_refusal(request, check, scores):
    # gc reports some hidden operand differences only in reasons. The only
    # rejection waived here is the frame vote already judged on this patch.
    refused = "compiler check failed on the current game"
    if not check or check.get("score_after") is None:
        return refused
    if check.get("formatted") or edits(check.get("patch", "")) != edits(request["patch"]):
        return "review changed patch"
    reasons = check["reasons"]
    if check.get("map_errors"):
        return "symbol map error on the current game"
    if (any(" is at 100%, but " in r for r in reasons) or
            any(v["state"] == "lost" or (v["state"] == "wrong" and scores.get((v["unit"], v["function"])) == 100)
                for v in check.get("values", []))):
        return "wrong value or name on the current game"
    if check.get("worse"):
        return "made others worse"
    if any(f.get("change") == "code" for f in check.get("falls", [])):
        return "code fall on the current game"
    if check["score_after"] != 100:
        return "target missed"
    # A concurrent integration can change a caller or introduce a new
    # source warning even when the patch text and frame IDs stay the same.
    if impact := request.get("reviewedImpact"):
        if set(check.get("warnings", [])) - set(impact["warnings"]):
            return "review changed patch"
        for section in ("better", "falls"):
            seen = {(r["unit"], r["function"]) for r in impact[section]}
            if any((r["unit"], r["function"]) not in seen for r in check.get(section, [])):
                return "review changed patch"
    if check["status"] == "passed" and not reasons:
        return None
    if check["status"] == "rejected" and len(reasons) == 1 and reasons[0].startswith("only the stack frame supports "):
        return None
    return refused


def approval_refusal(request, check, changes, paths):
    # Only gc can distinguish a change to instructions from a frame movement.
    # The report from the full link must agree with its measurement.
    if not check:
        return "The compiler check did not run."
    if check.get("status") != "passed":
        return " ".join(check.get("reasons", [])) or "The compiler check did not pass."
    if check.get("formatted") or edits(check.get("patch", "")) != edits(request["patch"]):
        return "The checked patch differs from the reviewed patch."
    if check.get("worse") != []:
        return "Other functions got worse."
    if request.get("repair") is None and not partial(request):
        if check["score_after"] != 100 or not request.get("allow"):
            return "The approved import no longer matches its target."
        if unexpected_declines(changes, check["falls"], request["allow"]):
            return "The losses exceed the approved frame limits."
        return None
    if check["score_after"] == 100:
        return "The target now needs an exact review."
    if partial(request):
        if request.get("codeGain"):
            if check.get("frame_parts") or any(f.get("state") == "lost" for f in facts_of(check)) or check.get("map_errors"):
                return "A code gain cannot include frame-only edits or lose a size, value or name."
            old, new = check.get("code_errors_before"), check.get("code_errors_after")
            if not any(code_vote(row) and row["unit"] == request["unit"] and row["function"] == request["symbol"]
                       and (row["from"], row["to"]) == (check["score_before"], check["score_after"])
                       and (row["code_errors_before"], row["code_errors_after"]) == (old, new)
                       for row in check.get("better", [])):
                return "The target needs fewer code errors outside the stack frame."
        if not check.get("parts"):
            return "Missing compiler measurements for the individual parts."
        for part in check["parts"]:
            if part["effect"] != "code" or not part["proves"]:
                return f"No code benefit from {part['file']}:{part['line']} ({part['effect']})."
        if check["falls"] or not code_right_scores(request, changes):
            return "A partial result needs a gain below 100% and no losses."
        if not any(c["unit"] == request["unit"] and c["symbol"] == request["symbol"]
                   and (c["before"], c["after"]) == (check["score_before"], check["score_after"]) for c in changes):
            return "The target scores differ from the linked build."
        return None
    better, falls, facts = check["better"], check["falls"], repaired(facts_of(check))
    failure = repair_refusal(request, changes, better, falls, facts_of(check))
    if failure:
        return failure
    # The reviewed facts are a proof of their own when all of them are still repaired here.
    reviewed = repaired(request.get("facts"))
    if facts and all(frame_fall(r, request.get("allow")) for r in falls) and (request.get("mode") == "replay" or reviewed and reviewed <= facts):
        return None
    if not enough_gains(changes, better):
        return "Too few distinct functions gained by code."
    gains = {(r["unit"], r["function"]) for r in better if code_vote(r)}
    if all(p.endswith(".cpp") for p in paths) and (
            any(not owner_fall(r, request.get("allow")) for r in falls) or len(gains) != len(better)):
        return "A source-only repair needs code gains and no unapproved losses."
    # A correction can remove the patch that made one of the original gains possible.
    if request.get("mode") != "replay":
        for row in request["repair"]:
            if (row["unit"], row["function"]) not in gains:
                return "Lost the reviewed code gain in " + row["function"] + "."
    return None


def repair_refusal(request, changes, better, falls, facts=None, *, recorded=False):
    if any(r["to"] <= r["from"] for r in better) or any(r["to"] >= r["from"] for r in falls):
        return "The compiler reported an invalid score change."
    if {(r["unit"], r["function"], r["from"], r["to"]) for r in better + falls} != {
            (c["unit"], c["symbol"], c["before"], c["after"]) for c in changes}:
        return "The compiler changes differ from the linked build."
    if not proved(changes, better, facts, falls, request.get("allow"), recorded=recorded):
        return "The repair no longer proves enough gains or corrected facts."
    approved = {(r["unit"], r["function"]): r for r in request.get("falls", [])}
    matches = {r.get("family") or (r["unit"], r["function"]) for r in better if r["from"] < r["to"] == 100}
    for row in falls:
        if row.get("approved") or listed(row, request.get("allow")):
            if not owner_fall(row, request.get("allow")):
                return "The loss exceeds the approved frame limit for " + row["function"] + "."
            continue
        old = approved.get((row["unit"], row["function"]))
        if not old or old.get("approved") or row["from"] >= 100 or row["change"] != old.get("change"):
            return "New or changed loss in " + row["function"] + "."
        drop = Decimal(str(row["from"])) - Decimal(str(row["to"]))
        if drop > Decimal(str(old["from"])) - Decimal(str(old["to"])):
            return "The loss grew in " + row["function"] + "."
        if row["change"] == "code" and (drop > Decimal("0.5") or len(matches) < 3):
            return "The code loss in " + row["function"] + " exceeds the repair limit."
    return None


def replay_scores(expected, changes, item):
    repair = item.get("repair")
    if partial(item) and (repair is not None or not code_right_scores(item, changes)):
        raise ValueError("Unverified code gain" if item.get("codeGain") else "Unverified code-right result")
    if item.get("codeGain"):
        proof = item.get("gainProof")
        if (not proof or item.get("codeRight") or proof["parent"] != git("rev-parse", "HEAD")
                or (proof["unit"], proof["symbol"]) != (item["unit"], item["symbol"])
                or not code_gain(proof.get("before"), proof.get("after"), proof.get("bytes"))):
            raise ValueError("Unverified code gain")
    measured = item.get("rechecked")
    allow = item.get("allow")
    if allow and not measured:
        raise ValueError("Missing frame check")
    falls = measured["falls"] if allow else item.get("falls", [])
    audit = item.get("takeout")
    if audit:
        proof = item.get("auditProof")
        if (allow or repair is not None or partial(item) or not proof
                or proof["parent"] != git("rev-parse", "HEAD") or audit_losses(audit, changes, proof["falls"])):
            raise ValueError("Unverified audit removal")
    elif unexpected_declines(changes, falls, allow):
        raise ValueError("Unapproved decline in score history")
    if measured:
        if (measured["parent"] != git("rev-parse", "HEAD") or (repair is None and not allow)
                or (repair is not None and repair_refusal(item, changes, measured["better"], measured["falls"], measured.get("facts"), recorded=True))):
            raise ValueError("Unverified corrected repair")
    elif repair is not None and not proved(changes, repair, item.get("facts"), item.get("falls"), recorded=True):
        raise ValueError("Unverified shared repair")
    seen = set()
    for change in changes:
        key = change["unit"], change["symbol"]
        if key in seen or expected[key] != change["before"]:
            raise ValueError("Inconsistent score history")
        seen.add(key)
        expected[key] = change["after"]


def clean(request):
    # Reconstruct the pinned source tree independently of the running engine.
    # Read expected scores from the baseline and the recorded deltas, never
    # from a second incremental build which could hide the same error.
    expected, _ = read(Path("build/gc-base/report.json"))
    if git("rev-parse", "HEAD") != request["baseline"] or git("status", "--porcelain"):
        raise ValueError("Wrong prepared game")
    for item in request["patches"]:
        replay_scores(expected, item["changes"], item)
        if hashlib.sha256(item["patch"].encode()).hexdigest() != item["hash"] or apply(item["patch"])[0]:
            raise ValueError("Cannot restore the measured patch set")
        commit(item)
    revision = git("rev-parse", "HEAD")
    if request.get("revision") and revision != request["revision"]:
        raise ValueError("Unexpected commit after replay")
    shutil.rmtree("build/GMSJ01")
    if run("ninja", "-j", "6").returncode:
        return dict(revision=revision, equal=False, error="clean build failed", differences=[])
    try:
        actual, totals = read(report)
    except (OSError, KeyError, ValueError, TypeError):
        return dict(revision=revision, equal=False, error="invalid clean report", differences=[])
    differences = compare_clean(expected, actual)
    same = all(totals[k] == request["totals"][k] for k in ("exact", "total", "matchedBytes", "codeBytes"))
    return dict(revision=revision, equal=same and not differences, differences=differences, totals=totals)


def used_by_build(paths):
    # Ask Ninja after compiling so newly included headers can qualify. Usually
    # every changed source is already an explicit input of the default target.
    root = str(Path.cwd()) + "/"
    inputs = run("ninja", "-t", "inputs")
    if inputs.returncode:
        return False
    remaining = paths.difference(line.removeprefix(root) for line in inputs.stdout.splitlines())
    if not remaining:
        return True
    deps = run("ninja", "-t", "deps")
    if deps.returncode:
        return False
    valid = False
    for line in deps.stdout.splitlines():
        if not line.startswith("    "):
            valid = line.endswith(" (VALID)")
        elif valid:
            remaining.discard(line[4:].removeprefix(root))
    return not remaining


def measure(request):
    mode = request["mode"]
    if mode == "stock-diff":
        return stock_diff(request)
    if mode == "clean":
        return clean(request)
    if mode == "start":
        usage = run("/opt/gc/gc", "check", "--help")
        if usage.returncode or "--parts" not in usage.stdout or "parts_measured" not in usage.stdout:
            raise RuntimeError("Update gc. This builder cannot measure frame parts.")
        git("update-index", "-q", "--refresh")
        revision = git("rev-parse", "HEAD")
        if revision != Path("build/gc-base/revision").read_text().strip() or git("status", "--porcelain"):
            raise RuntimeError("Use a clean prepared game")
        previous.write_bytes(Path("build/gc-base/report.json").read_bytes())
    elif mode in ("add", "restore", "replay", "stage"):
        reason, paths = apply(request["patch"])
        if reason:
            return dict(reason=reason)
        if mode == "stage":
            git("reset", "-q")
            return {}
        if mode == "restore":
            commit(request)
            return {}
    before, base = read(previous)
    # Never accept a report left by a failed or skipped build.
    report.unlink(missing_ok=True)
    if run("ninja", "-j", "4").returncode:
        return dict(reason="build failed")
    # Restore replays the accepted commits first, then rebuilds the whole set once.
    if mode == "verify":
        paths = changed_files(request.get("baseline") or Path("build/gc-base/revision").read_text().strip(), "HEAD")
    if mode in ("add", "verify", "replay") and not used_by_build(paths):
        return dict(reason="unused file")
    try:
        sizes = {(request["unit"], request["symbol"]): None} if partial(request) else None
        after, result = read(report, sizes)
    except (OSError, KeyError, ValueError, TypeError):
        return dict(reason="invalid report")
    if before.keys() != after.keys() or base["codeBytes"] != result["codeBytes"]:
        return dict(reason="incomparable report")
    if mode == "start":
        if before != after or base["matchedBytes"] != result["matchedBytes"]:
            return dict(reason="base mismatch")
        result["revision"] = revision
        # The selector input can be a subset. Never derive an open count from
        # the strict total or subtract later gains from this historical list.
        if "targets" in request:
            targets = request["targets"]
            keys = {(t["unit"], t["symbol"]) for t in targets}
            if len(keys) != len(targets) or any(
                    before.get((t["unit"], t["symbol"])) != t["score"] for t in targets):
                raise ValueError("Target list does not match the prepared report")
            result["targets"] = sum(t["score"] < 100 for t in targets)
    result["changes"] = [dict(unit=u, symbol=f, before=v, after=after[u, f])
                         for (u, f), v in before.items() if v != after[u, f]]
    if mode in ("add", "replay"):
        repair, facts = request.get("repair"), request.get("facts")
        audit = request.get("takeout")
        if "recheck" in request or request.get("allow") or audit or request.get("codeGain"):
            # The normal build already made the objects and report. Reuse them
            # in this private copy without releasing the writer between checks.
            with tempfile.TemporaryDirectory() as temp:
                args = list(request.get("recheck", []))
                if partial(request):
                    args.append("--parts")
                if audit:
                    args.append("--no-parts")
                if request.get("allow") or audit:
                    permit = Path(temp) / "allow.json"
                    allowed = [dict(unit=r["unit"], function=r["function"], to=r["to"], change="frame")
                               for r in audit["rows"]] if audit else request["allow"]["rows"]
                    permit.write_text(json.dumps(allowed))
                    args.extend(["--allow", str(permit)])
                gate = run("/opt/gc/gc", "check", "--function", request["symbol"], "--unit", request["unit"], *args)
            if gate.returncode and mode == "replay":
                raise ValueError("Could not run the compiler gate during correction")
            check = json.loads(gate.stdout) if not gate.returncode else {}
            if audit:
                failure = audit_refusal(request, check, result["changes"])
                if failure:
                    return dict(reason="audit removal refused", detail=failure)
                result["auditProof"] = dict(parent=git("rev-parse", "HEAD"), falls=check["falls"],
                                            before=check["score_before"], after=check["score_after"])
                commit(request)
                result["revision"] = prepare() if mode == "add" else git("rev-parse", "HEAD")
                previous.write_bytes(report.read_bytes())
                return result
            if repair is None and not partial(request) and not request.get("allow"):
                reason = match_refusal(request, check, after)
                if reason:
                    return dict(reason=reason)
            elif failure := approval_refusal(request, check, result["changes"], paths):
                if mode == "add" and (check.get("formatted") or (
                        check.get("patch") and edits(check["patch"]) != edits(request["patch"]))):
                    return dict(reason="review changed patch")
                reason = "code-gain gate failed" if request.get("codeGain") else "code-right gate failed" if request.get("codeRight") else (
                    "repair gate failed" if repair is not None else "owner gate failed")
                return dict(reason=reason, detail=failure)
            if check.get("parts_measured") is not True or not isinstance(check.get("frame_parts"), list):
                return dict(reason="compiler check failed on the current game", detail="Missing frame measurements.")
            if any(part["id"] not in request.get("reviewedParts", []) for part in check["frame_parts"]):
                return dict(reason="new frame part")
            if request.get("allow") or repair is not None:
                if repair is not None:
                    repair, facts = check["better"], facts_of(check)
                result["rechecked"] = dict(parent=git("rev-parse", "HEAD"), better=check["better"], falls=check["falls"],
                                           **({"facts": facts} if facts else {}))
        falls = check["falls"] if request.get("allow") else request.get("falls", [])
        declines = unexpected_declines(result["changes"], falls, request.get("allow"))
        if declines:
            return dict(reason="made others worse", declines=declines)
        score = after.get((request["unit"], request["symbol"]))
        if request.get("codeGain"):
            key = request["unit"], request["symbol"]
            gain = code_gain(check.get("code_errors_before"), check.get("code_errors_after"), sizes[key])
            if not gain or request.get("codeRight") or repair is not None or request.get("allow") or stock_diff(request)["score"] != score:
                return dict(reason="code-gain gate failed", detail="Stock MWCC did not confirm enough improvement.")
            result["codeGain"] = dict(unit=key[0], symbol=key[1], **gain, parent=git("rev-parse", "HEAD"))
        elif request.get("codeRight"):
            if repair is not None or not code_right_scores(request, result["changes"]):
                return dict(reason="code-right gate failed")
            diff = stock_diff(request)
            if diff["score"] != score or diff["stack_only"] is not True:
                return dict(reason="code-right gate failed")
            result["codeRight"] = dict(unit=request["unit"], symbol=request["symbol"],
                                       bytes=sizes[request["unit"], request["symbol"]], parent=git("rev-parse", "HEAD"))
        elif repair is not None:
            recorded = mode == "replay" and "recheck" not in request and request.get("parent") == git("rev-parse", "HEAD")
            if score is None or score >= 100 or not proved(
                    result["changes"], repair, facts, falls, request.get("allow"), recorded=recorded):
                return dict(reason="insufficient code gains")
            result["repair"] = True
        elif score != 100:
            return dict(reason="target missed")
        commit(request)
        if mode == "replay":
            result["revision"] = git("rev-parse", "HEAD")
    if mode in ("add", "verify"):
        result["revision"] = prepare()
    previous.write_bytes(report.read_bytes())
    return result


def replay(patches, prefix):
    # A change in parent can expose a frame-only edit even at the same score.
    results = []
    seen = set()
    last = None
    def remember(item, result):
        if item.get("repair") is None and not partial(item) and not item.get("takeout"):
            seen.add((item["unit"], item["symbol"]))
        for c in result["changes"]:
            if c["before"] == 100 and c["after"] < 100:
                seen.discard((c["unit"], c["symbol"]))

    if prefix:
        expected, _ = read(previous)
    for item, result in zip(patches, prefix):
        if "report" in result:
            # Older plans could accept moved repairs without running the gate.
            # Rebuild from the first such entry instead of trusting its scores.
            if item.get("repair") is not None and not result.get("rechecked") and item.get("parent") != git("rev-parse", "HEAD"):
                break
            if item.get("codeRight") and result.get("codeRight", {}).get("parent") != git("rev-parse", "HEAD"):
                break
            if item.get("codeGain") and result.get("codeGain", {}).get("parent") != git("rev-parse", "HEAD"):
                break
            replay_scores(expected, result["changes"], dict(item, rechecked=result.get("rechecked"),
                         gainProof=result.get("codeGain"), auditProof=result.get("auditProof")))
            if measure(dict(item, mode="restore")):
                raise ValueError("Cannot restore the prepared matches")
            remember(item, result)
            last = result
        results.append(result)
    if last:
        rebuilt = measure(dict(mode="prefix"))
        if (rebuilt.get("report") != last["report"] or git("rev-parse", "HEAD") != last["revision"]
                or read(previous)[0] != expected):
            raise ValueError("Prepared matches did not reproduce their measured game")
    for item in patches[len(results):]:
        target = item["unit"], item["symbol"]
        if item.get("takeout") or item.get("allow") or item.get("codeGain") or item.get("parent") != git("rev-parse", "HEAD"):
            # A refused predecessor may have left its objects behind. Restore
            # the parent before gc compares code and frames with those objects.
            if results and "reason" in results[-1]:
                digest = hashlib.sha256(previous.read_bytes()).hexdigest()
                if measure(dict(mode="prefix")).get("report") != digest:
                    raise ValueError("Cannot reproduce the repair parent")
            prepare()
            support = ["--support", item["support"]] if item.get("support") else []
            item = dict(item, recheck=support + item.get("logArgs", []))
        result = dict(reason="duplicate") if target in seen and not item.get("takeout") else measure(dict(item, mode="replay"))
        if "reason" in result:
            git("reset", "--hard", "-q", "HEAD")
        else:
            remember(item, result)
        results.append(result)
    return results


if __name__ == "__main__":
    if Path.cwd() != Path("/work") or not Path("build/gc-base/revision").is_file():
        sys.exit("Only run in a disposable engine builder")
    body = json.load(sys.stdin)
    if body["mode"] == "add":
        previous.write_bytes(Path("build/gc-base/report.json").read_bytes())
    answer = replay(body["patches"], body["prefix"]) if body["mode"] == "switch" else measure(body)
    print(json.dumps(answer))
