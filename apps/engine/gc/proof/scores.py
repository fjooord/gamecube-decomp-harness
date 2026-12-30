"""Proof 1 of the contract: `gc test` gives the score of objdiff-cli on real MWCC output, for 200 random functions and 50 real edits.

The edits are commits of the game's own history, taken back from today's code one file at a time. Runs in a sandbox: python3 scores.py GC
"""
import collections, concurrent.futures, random, subprocess, sys

from real import REPORT, UNITS, gc_test, is_c, score_edit, scores

tool = sys.argv[1]
draw = random.Random(20261230)
git = lambda *a: subprocess.run(["git", *a], capture_output=True, text=True, errors="surrogateescape").stdout
sources = {u["metadata"]["source_path"]: n for n, u in UNITS.items() if u.get("metadata", {}).get("source_path") and is_c(n)}
before = git("status", "--porcelain") + git("diff")

# 200 functions. The patch adds a comment, so the score must be the one of the real object of the build.
functions = [(u, f) for u in sources.values() for f in REPORT[u]]


def one_function(job):
    unit, function = job
    source = UNITS[unit]["metadata"]["source_path"]
    first = open(source, encoding="utf-8-sig", newline="").readline()
    patch = f"--- a/{source}\n+++ b/{source}\n@@ -1 +1,2 @@\n {first}+// a comment\n"
    if open(source, "rb").read(3) == b"\xef\xbb\xbf":
        patch = patch.replace("\n ", "\n \ufeff", 1)
    got = gc_test(tool, unit, function, [patch])[0]
    return job, got, scores(unit, UNITS[unit]["base_path"])[function]


# Real edits: the newest commits whose change to one source or header can still be taken back.
def edits():
    for commit in git("log", "--no-merges", "--format=%H", "-n", "4000", "--", "src", "include", "libs").split():
        names = [n for n in git("diff", "--name-only", f"{commit}~1", commit, "--", "src", "include", "libs").split()]
        for n in names[:2]:
            patch = git("diff", commit, f"{commit}~1", "--", n)
            fits = subprocess.run(["git", "apply", "--check", "--whitespace=nowarn", "-"], input=patch, text=True, errors="surrogateescape", capture_output=True)
            if "\n@@" not in patch or fits.returncode:
                continue
            if n in sources:
                yield sources[n], n, patch
            elif n.endswith((".h", ".hpp")):
                users = git("grep", "-l", n.split("/", 1)[1].split("include/")[-1], "--", "src", "libs").split()
                units = [sources[s] for s in users if s in sources]
                if units:
                    yield draw.choice(units), n, patch


def one_edit(job):
    unit, name, patch = job
    real = score_edit(unit, patch)
    now = REPORT[unit]
    if real is None:
        got = gc_test(tool, unit, next(iter(now)), [patch])[0]
        return job, "does not compile", bool(got["error"]) and got["score"] is None, got
    # Ask for the function that the edit moves most.
    function = max(now, key=lambda f: abs(real[f] - now[f]))
    got = gc_test(tool, unit, function, [patch])[0]
    worse = sorted((f, now[f], real[f]) for f in now if f != function and real[f] < now[f])
    good = got["score"] == real[function] and worse == sorted((w["function"], w["from"], w["to"]) for w in got["worse"]) and abs(got["delta"] - (real[function] - now[function])) < 1e-5
    kind = "changes the score" if any(real[f] != now[f] for f in now) else "same score"
    return job, kind + (", header" if name.endswith((".h", ".hpp")) else ""), good, got


picked, source = [], edits()
while len(picked) < 50:
    picked.append(next(source))
with concurrent.futures.ThreadPoolExecutor(12) as pool:
    first = list(pool.map(one_function, draw.sample(functions, 200)))
    second = list(pool.map(one_edit, picked))
bad = [(j, g, w) for j, g, w in first if g["score"] != w]
print("200 random functions:", 200 - len(bad), "equal", dict(collections.Counter(g["decided_by"] for _, g, _ in first)), "at 100:", sum(w == 100 for _, _, w in first))
print("50 real edits:", sum(ok for _, _, ok, _ in second), "equal, with the same neighbors that lose", dict(collections.Counter(k for _, k, _, _ in second)))
same = before == git("status", "--porcelain") + git("diff")
print("/work is the same afterwards:", same)
for j, g, w in bad[:3]:
    print("BAD", j, g, w)
for j, k, ok, g in second:
    if not ok:
        print("BAD", j[:2], k, str(g)[:600])
sys.exit(bool(bad) or not same or not all(ok for _, _, ok, _ in second))
