"""Every open function: does `gc diff` (Blood MWCC) give the score of the build's report (real MWCC), and the class of stack_compare.py?

Runs in a sandbox: python3 open.py GC FOLDER_OF_STACK_COMPARE
"""
import collections, concurrent.futures, json, os, subprocess, sys

gc, tools = sys.argv[1:3]
sys.path.insert(0, tools)
import stack_compare  # noqa: E402

os.chdir("/work")
report = json.load(open("build/gc-base/report.json"))
objdiff = {u["name"]: u for u in json.load(open("objdiff.json"))["units"]}
todo = [(u["name"], f["name"], f.get("fuzzy_match_percent", 0)) for u in report["units"] for f in u.get("functions", []) if f.get("fuzzy_match_percent", 0) < 100]


def classes(unit):
    u = objdiff[unit]
    ours, target = (stack_compare.ElfObject.from_path(u[k]) for k in ("base_path", "target_path"))
    return unit, {f.name: f.cls for f in stack_compare.compare_objects(ours, target).functions}


def ask(job):
    run = subprocess.run([gc, "diff", "--unit", job[0], "--function", job[1], "--rows", "1"], capture_output=True, text=True)
    return json.loads(run.stdout)


with concurrent.futures.ProcessPoolExecutor(24) as pool:
    expected = dict(pool.map(classes, sorted({u for u, _, _ in todo})))
with concurrent.futures.ThreadPoolExecutor(24) as pool:
    answers = list(pool.map(ask, todo))
score_bad = [(j, a) for j, a in zip(todo, answers) if a.get("score") != j[2]]
class_bad = [(j, a.get("stack_only"), expected[j[0]].get(j[1])) for j, a in zip(todo, answers) if a.get("stack_only") != (expected[j[0]].get(j[1]) == "stack_only")]
print("open functions", len(todo), dict(collections.Counter(expected[u].get(f) for u, f, _ in todo)))
print("score differs from the report:", len(score_bad), score_bad[:3])
print("stack_only differs from stack_compare.py:", len(class_bad), class_bad[:5])
sys.exit(bool(score_bad or class_bad))
