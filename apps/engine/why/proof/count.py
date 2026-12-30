"""count.py DIR...: what why said about each function, how long a call took and how long the answers are."""
import collections
import json
import pathlib
import sys

files = [d / line.split()[0] for d in map(pathlib.Path, sys.argv[1:]) for line in (d / "list").read_text().splitlines()]
answers = [json.loads(f.with_suffix(".json").read_text()) for f in files]
times = [int(f.with_suffix(".ms").read_text()) for f in files]


def says(a):
    if a.get("proved"):
        return "the cause, proved"
    if a.get("choice") == "value":
        return "the wrong number or name"
    if a.get("choice") in ("optimizer step", "order of instructions", "register") and a.get("value"):
        return "a cause, not proved in full"
    if a.get("choice") == "inline":
        return "a call that one side lacks"
    return "only a hint" if a.get("edit") else "nothing"


count = collections.Counter((a.get("state") or "error: " + a["error"], says(a)) for a in answers)
print(len(answers), "functions")
for (state, what), n in sorted(count.items(), key=lambda x: (x[0][0], -x[1])):
    print(f"{n:5}  {state:14} {what}")
for state in sorted({s for s, _ in count}):
    x = sorted(t for t, a in zip(times, answers) if a.get("state") == state)
    if x:
        print(f"ms per call, {state}: median {x[len(x) // 2]}, 90% {x[len(x) * 9 // 10]}, most {x[-1]}")
x = sorted(len(json.dumps(a).split()) for a in answers)
print(f"words per answer: median {x[len(x) // 2]}, 90% {x[len(x) * 9 // 10]}, most {x[-1]}")
