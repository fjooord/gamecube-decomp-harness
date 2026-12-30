"""Every open function: does `gc diff` (Blood MWCC) give the score of the build's report (real MWCC), and the same class as meaning.py?

Runs in a sandbox: python3 open.py GC FOLDER_OF_STACK_COMPARE [OUT]. OUT gets the list of all open functions with their class.
"""
import collections, concurrent.futures, json, os, subprocess, sys

gc, tools = sys.argv[1:3]
sys.path.insert(0, tools)
import meaning, stack_compare  # noqa: E402

meaning.sc = stack_compare
os.chdir("/work")
report = json.load(open("build/gc-base/report.json"))
objdiff = {u["name"]: u for u in json.load(open("objdiff.json"))["units"]}
todo = [(u["name"], f["name"], f.get("fuzzy_match_percent", 0), int(f["size"])) for u in report["units"] for f in u.get("functions", []) if f.get("fuzzy_match_percent", 0) < 100]


def classes(unit):
    """`only_b` is in the game only, `same` has equal code and only its constants stand at other places."""
    u = objdiff[unit]
    ours, theirs = (stack_compare.ElfObject.from_path(u[k]) for k in ("base_path", "target_path"))
    have, out = ours.keyed_functions(), {}
    for name, g in theirs.keyed_functions().items():
        kinds = {d[3] for d in meaning.differences(ours, have[name], theirs, g)} if name in have else {"only_b"}
        out[name] = "only_b" if "only_b" in kinds else "code" if "code" in kinds else "stack_only" if kinds else "same"
    return unit, out


def ask(job):
    run = subprocess.run([gc, "diff", "--unit", job[0], "--function", job[1], "--rows", "1"], capture_output=True, text=True)
    return json.loads(run.stdout)


with concurrent.futures.ProcessPoolExecutor(24) as pool:
    expected = dict(pool.map(classes, sorted({j[0] for j in todo})))
with concurrent.futures.ThreadPoolExecutor(24) as pool:
    answers = list(pool.map(ask, todo))
score_bad = [(j, a) for j, a in zip(todo, answers) if a.get("score") != j[2]]
cls = [expected[j[0]][j[1]] for j in todo]
class_bad = [(j, a.get("stack_only"), c) for j, a, c in zip(todo, answers, cls) if a.get("stack_only") != (c in ("stack_only", "same"))]
print("open functions", len(todo), dict(collections.Counter(cls)))
print("score differs from the report:", len(score_bad), score_bad[:3])
print("stack_only differs from the second opinion:", len(class_bad), class_bad[:5])
if any(sys.argv[3:]):
    json.dump([dict(unit=u, symbol=f, score=s, size=n, cls=c, stack_only=a["stack_only"]) for (u, f, s, n), a, c in zip(todo, answers, cls)], open(sys.argv[3], "w"))
sys.exit(bool(score_bad or class_bad))
