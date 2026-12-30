#!/usr/bin/env python3
"""Small deterministic scorer for the engine integration tests only."""
import json
import pathlib
import subprocess
import sys

args = sys.argv
op = args[1]
source = "value.txt"
value = pathlib.Path(source)
if op == "diff":
    result = dict(function=args[args.index("--function") + 1], unit="demo", source=source,
                  score=90, stack_only=False, rows=[], more=0)
elif op == "test":
    def score(variant):
        good = "+right" in variant["patch"]
        return dict(id=variant["id"], score=100 if good else 80, delta=10 if good else -10,
                    stack_only=False, decided_by="real" if good else "blood", rows=[], more=0,
                    worse=[], error=None, ms=1)
    result = dict(results=sorted(map(score, json.load(open(args[-1]))["variants"]),
                                 key=lambda item: -item["score"]))
elif op == "keep":
    subprocess.run(["git", "apply", args[-1]], check=True)
    result = dict(kept=True, files=[source])
elif op == "check":
    status, after = {"base": ("nothing", 90), "wrong": ("rejected", 80), "right": ("passed", 100)}[value.read_text().strip()]
    result = dict(status=status, score_before=90, score_after=after, better=[], worse=[], map_errors=[],
                  reasons=["The score fell."] if after < 90 else [], files=[source],
                  patch=subprocess.check_output(["git", "diff"], text=True))
else:
    print(json.dumps({"error": "unknown command"}))
    sys.exit(2)
print(json.dumps(result))
