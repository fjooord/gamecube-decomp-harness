"""count.py DIR GAME: how many functions search solved in each class, how long that took, and if every patch fits the game."""
import collections
import json
import pathlib
import subprocess
import sys

folder, game = pathlib.Path(sys.argv[1]), sys.argv[2]
rows = collections.defaultdict(list)
for line in (folder / "list").read_text().splitlines():
    i, _, _, kind = line.split()
    answer = {"status": "wrong call", "patch": None} | json.loads((folder / f"{i}.json").read_text())
    for name in dict.fromkeys((kind, "all")):
        rows[name].append(answer)


def at(values, share):
    return sorted(values)[min(len(values) - 1, int(len(values) * share))] if values else 0


print("| Class | Functions | Solved | Median | 90% | Compiles, median |\n|---|---|---|---|---|---|")
for name, answers in sorted(rows.items(), key=lambda r: r[0] == "all"):
    found = [a for a in answers if a["status"] == "matched"]
    times = [a["ms"] / 1000 for a in found]
    print(f"| {name} | {len(answers)} | {len(found)} ({100 * len(found) / len(answers):.0f}%) | {at(times, 0.5):.1f} s | {at(times, 0.9):.1f} s | {at([a['tries'] for a in found], 0.5)} |")
print(dict(collections.Counter(a["status"] for a in rows["all"])))
bad = [a["function"] for a in rows["all"] if a["patch"] and subprocess.run(["git", "apply", "--check", "-"], input=a["patch"], text=True, cwd=game).returncode]
print(f"{len(bad)} patches do not fit: {bad}" if bad else "every patch fits the game")
