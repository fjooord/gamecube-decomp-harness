"""Run only inside the private offline sandbox, after fetching the checked parent."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys


def require(ok, message):
    if not ok:
        sys.exit(message)


def build():
    result = subprocess.run(["ninja", "-j4"], capture_output=True)
    require(result.returncode == 0, "ninja failed: " + result.stdout[-800:].decode(errors="replace"))


def main():
    request = json.load(sys.stdin)
    require(Path.cwd() == Path("/work"), "expected sandbox")
    # Reuse the engine's preparation of build/gc-base, including the people's tree.
    engine = {"__name__": "build"}
    exec(request["builder"], engine)
    git = engine["git"]
    parent = request["parent"]
    require(git("rev-parse", "HEAD") == request["base"] and not git("status", "--porcelain"),
            "not a clean original game")
    require(Path("build/gc-base/people/revision").read_text().strip() == request["base"], "wrong people's tree")
    git("checkout", "-q", "--detach", parent)
    require(git("rev-parse", "HEAD") == parent and not git("status", "--porcelain"), "wrong parent")
    build()
    report = Path("build/GMSJ01/report.json")
    require(hashlib.sha256(report.read_bytes()).hexdigest() == request["report"], "parent build hash mismatch")
    engine["prepare"]()
    first = json.loads(git_diff(request))
    subprocess.run(["git", "apply", "--index", "-"], input=request["patch"].encode(), check=True)
    tree = git("write-tree")
    # facts.ts creates a temporary "Review candidate" commit. It is not part
    # of the archive. Reproduce its id from its tree, parent and event window.
    lo, hi = request["checkedAt"] // 1000, request["measuredAt"] // 1000
    require(0 <= hi - lo <= 900, "invalid facts time window")
    for stamp in range(lo, hi + 1):
        who = f"worker <worker@localhost> {stamp} +0000"
        body = f"tree {tree}\nparent {parent}\nauthor {who}\ncommitter {who}\n\nReview candidate\n".encode()
        if hashlib.sha1(f"commit {len(body)}\0".encode() + body).hexdigest() == request["revision"]:
            break
    else:
        sys.exit("facts revision does not match patch tree and parent")
    git("reset", "-q")
    build()
    print(json.dumps(dict(first=first, after=json.loads(git_diff(request)), tree=tree)))


def git_diff(request):
    return subprocess.check_output(["/opt/gc/gc", "diff", "--function", request["symbol"], "--unit", request["unit"]])


if __name__ == "__main__":
    main()
