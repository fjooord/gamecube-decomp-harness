"""Run inside the engine sandbox. Only aggregate measurements leave the copy."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys

report = Path("build/GMSJ01/report.json")
previous = Path("/tmp/engine-previous.json")


def run(*args, patch=None):
    return subprocess.run(args, input=patch, text=True, capture_output=True)


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def read(path):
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


def apply(patch):
    if run("git", "apply", "--3way", "-", patch=patch).returncode:
        return "conflict", set()
    paths = changed_files("--cached")
    if not paths or not all(p.startswith(("src/", "include/", "libs/")) and
                            p.endswith((".h", ".hpp", ".c", ".cpp", ".cp", ".inc")) and
                            Path(p).is_file() and not Path(p).is_symlink() for p in paths):
        return "invalid patch", set()
    return None, paths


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
    if mode == "start":
        git("update-index", "-q", "--refresh")
        revision = git("rev-parse", "HEAD")
        if revision != Path("build/gc-base/revision").read_text().strip() or git("status", "--porcelain"):
            raise RuntimeError("Use a clean prepared game")
        previous.write_bytes(Path("build/gc-base/report.json").read_bytes())
    elif mode in ("add", "restore"):
        reason, paths = apply(request["patch"])
        if reason:
            return dict(reason=reason)
        if mode == "restore":
            git("commit", "-qm", "Restore measured patch")
            return {}
    before, base = read(previous)
    # Never accept a report left by a failed or skipped build.
    report.unlink(missing_ok=True)
    if run("ninja", "-j", "4").returncode:
        return dict(reason="build failed")
    # Restore replays the accepted commits first, then rebuilds the whole set once.
    if mode == "verify":
        paths = changed_files(Path("build/gc-base/revision").read_text().strip(), "HEAD")
    if mode in ("add", "verify") and not used_by_build(paths):
        return dict(reason="unused file")
    try:
        after, result = read(report)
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
            result["targets"] = sum(t["score"] < 100 and not t.get("stack_only")
                                    and t.get("cls") != "stack_only" for t in targets)
    result["changes"] = [dict(unit=u, symbol=f, before=v, after=after[u, f])
                         for (u, f), v in before.items() if v != after[u, f]]
    if mode == "add":
        declines = [c for c in result["changes"] if c["after"] < c["before"]]
        if declines:
            return dict(reason="made others worse", declines=declines)
        if after.get((request["unit"], request["symbol"])) != 100:
            return dict(reason="target missed")
        git("commit", "-qm", "Measure natural match")
    previous.write_bytes(report.read_bytes())
    return result


if __name__ == "__main__":
    if Path.cwd() != Path("/work") or not Path("build/gc-base/revision").is_file():
        sys.exit("Only run via engine measure in a disposable engine sandbox")
    body = json.load(sys.stdin)
    answer = measure(body)
    if "reason" in answer and body["mode"] in ("add", "restore"):
        git("reset", "--hard", "-q", "HEAD")
    print(json.dumps(answer))
