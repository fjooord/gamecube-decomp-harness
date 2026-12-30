"""count.py DIR: what why said about each function, how long a call took and how long the answers are."""
import collections
import json
import pathlib
import sys

folder = pathlib.Path(sys.argv[1])
rows = [line.split() for line in (folder / "list").read_text().splitlines()]
answers = [json.loads((folder / f"{i}.json").read_text()) for i, _, _ in rows]
times = sorted(int((folder / f"{i}.ms").read_text()) for i, _, _ in rows)
words = sorted(len(json.dumps(a).split()) for a in answers)
count = collections.Counter()
for a in answers:
    proof = {True: "proved", False: "not proved"}.get(a.get("proved"), "")
    help = "says an edit" if a.get("edit") else "says no edit"
    count[a.get("state") or "error: " + a["error"], proof, help] += 1
print(len(answers), "functions")
for (state, proof, help), n in sorted(count.items(), key=lambda x: (x[0][0], -x[1])):
    print(f"{n:5}  {state:14} {proof:11} {help}")
for name, x in (("ms per call", times), ("words per answer", words)):
    print(f"{name}: median {x[len(x) // 2]}, 90% {x[len(x) * 9 // 10]}, most {x[-1]}")
