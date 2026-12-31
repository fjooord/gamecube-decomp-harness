"""Proof 1 of the contract: `gc test` gives the score of objdiff-cli on real MWCC output, for 200 random functions and 50 real edits.

The edits are commits of the game's own history, taken back from today's code one file at a time.
Runs in a sandbox: python3 scores.py GC functions|edits
"""
import collections, concurrent.futures, itertools, os, random, subprocess, sys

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
    first = open(source, encoding="utf-8", newline="").readline()
    patch = f"--- a/{source}\n+++ b/{source}\n@@ -1 +1,2 @@\n+// a comment\n {first}"
    got = gc_test(tool, unit, function, [patch])[0]
    return job, got, scores(unit, UNITS[unit]["base_path"])[function]


def take_back(change):
    """The patch that takes one commit back from one file, when it still fits today's code."""
    commit, name = change
    if b"\r\n" in open(name, "rb").read():
        return None  # eight files with Windows line ends, which text mode would lose
    patch = git("diff", commit, f"{commit}~1", "--", name)
    fits = subprocess.run(["git", "apply", "--check", "--whitespace=nowarn", "-"], input=patch, text=True, errors="surrogateescape", capture_output=True)
    if "\n@@" not in patch or fits.returncode:
        return None
    if name in sources:
        return sources[name], name, patch
    users = git("grep", "-l", name.split("/", 1)[1].split("include/")[-1], "--", "src", "libs").split()
    units = [sources[s] for s in users if s in sources]
    return (random.Random(name).choice(units), name, patch) if units else None


def changes():
    """(commit, file), newest first, each file once."""
    seen, commit = set(), ""
    for line in git("log", "--no-merges", "--format=commit %H", "--name-only", "-n", "3000", "--", "src", "include", "libs").splitlines():
        if line.startswith("commit "):
            commit = line[7:]
        elif line and line not in seen and os.path.exists(line) and (line in sources or line.endswith((".h", ".hpp"))):
            seen.add(line)
            yield commit, line


def effect(job):
    unit, name, patch = job
    real = score_edit(unit, patch)
    header = ", header" if name.endswith((".h", ".hpp")) else ""
    return job, real, "does not compile" if real is None else ("moves a score" if real != REPORT[unit] else "same scores") + header


def as_edits(name, patch):
    """The same change as texts to replace: one for each hunk, with its context."""
    out = []
    for hunk in patch.split("\n@@ ")[1:]:
        lines = hunk.rstrip("\n").split("\n")[1:]
        out.append({"path": name, "old": "".join(l[1:] + "\n" for l in lines if l[0] in " -"), "new": "".join(l[1:] + "\n" for l in lines if l[0] in " +")})
    return out


def changed_lines(patch):
    return [l for l in patch.split("\n@@ ", 1)[1].split("\n") if l[:1] in ("+", "-")]


def same_file(got):
    """Without the functions of other files, which the header edits name. Which ones it finds first can change from call to call."""
    return {**got, "worse": [w for w in got["worse"] if "unit" not in w]}


def same_as_text(unit, function, name, patch, got):
    """The change as plain text must give the same answer, and both must give the diff back."""
    edits = as_edits(name, patch)
    text = same_file(gc_test(tool, unit, function, [{"edits": edits}])[0])
    if text["error_kind"] == "edit":
        content = open(name, encoding="utf-8").read()
        if any(content.count(e["old"]) != 1 for e in edits):
            return "not unique"
    keys = ("score", "delta", "worse", "rows", "stack_only", "error", "error_kind", "patch")
    return all(text[k] == got[k] for k in keys) and changed_lines(got["patch"]) == changed_lines(patch)


def one_edit(edit):
    (unit, name, patch), real, kind = edit
    job, now = edit[0], REPORT[unit]
    if real is None:
        got = same_file(gc_test(tool, unit, next(iter(now)), [patch])[0])
        return job, kind, got["error_kind"] == "compile" and got["score"] is None, got, same_as_text(unit, next(iter(now)), name, patch, got)
    # Ask for the function that the edit moves most.
    function = max(now, key=lambda f: abs(real[f] - now[f]))
    got = same_file(gc_test(tool, unit, function, [patch])[0])
    worse = sorted((f, now[f], real[f]) for f in now if f != function and real[f] < now[f])
    good = got["score"] == real[function] and worse == sorted((w["function"], w["from"], w["to"]) for w in got["worse"]) and abs(got["delta"] - (real[function] - now[function])) < 1e-5
    return job, kind, good, got, same_as_text(unit, function, name, patch, got)


with concurrent.futures.ThreadPoolExecutor(16) as pool:
    if sys.argv[2] == "functions":
        answers = list(pool.map(one_function, draw.sample(functions, 200)))
        bad = [a for a in answers if a[1]["score"] != a[2]]
        print("200 random functions:", 200 - len(bad), "equal, decided by", dict(collections.Counter(g["decided_by"] for _, g, _ in answers)))
    else:
        # Mostly edits that move a score, because the others prove little.
        room = {"moves a score": 32, "moves a score, header": 8, "same scores": 3, "same scores, header": 3, "does not compile": 4}
        picked, source = [], changes()
        while sum(room.values()) and (some := list(itertools.islice(source, 48))):
            for edit in pool.map(effect, [t for t in pool.map(take_back, some) if t]):
                if room[edit[2]]:
                    room[edit[2]] -= 1
                    picked.append(edit)
        answers = list(pool.map(one_edit, picked))
        bad = [a for a in answers if not a[2] or not a[4]]
        print(len(answers), "real edits:", len(answers) - len(bad), "equal, with the same neighbors that lose:", dict(collections.Counter(a[1] for a in answers)))
        print("the same edits as plain text:", sum(a[4] is True for a in answers), "equal, and the diff comes back the same.", sum(a[4] == "not unique" for a in answers), "refused, because a text is there more than once")
same = before == git("status", "--porcelain") + git("diff")
print("/work is the same afterwards:", same)
for a in bad[:5]:
    print("BAD", str(a)[:900])
sys.exit(bool(bad) or not same)
