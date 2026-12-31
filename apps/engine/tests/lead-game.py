"""Generate a synthetic report and deterministic gc for the scripted queue test."""
import json
from pathlib import Path
import sys

root = Path(sys.argv[1])
root.mkdir(parents=True, exist_ok=False)
game = root / "game"
base = game / "build/gc-base"
base.mkdir(parents=True)
units, project = [], []
for i in range(300):
    unit = f"unit{i}"
    source = f"{unit}.cpp"
    (game / source).write_text("base\n")
    functions = [dict(name=f"demo{i}", size="8", fuzzy_match_percent=90)]
    if i == 0:
        functions.extend(dict(name=f"sibling{n}", size="12", fuzzy_match_percent=88) for n in range(10))
    units.append(dict(name=unit, functions=functions))
    project.append(dict(name=unit, metadata=dict(source_path=source)))
report = dict(measures=dict(total_functions=310, matched_code="0", total_code="2520"), units=units)
(base / "report.json").write_text(json.dumps(report))
(game / "objdiff.json").write_text(json.dumps(dict(units=project)))
(root / "Containerfile").write_text("FROM localhost/gc-engine-test\nCOPY --chmod=755 scorer.py /opt/gc/gc\n")
(root / "scorer.py").write_text('''#!/usr/bin/env python3
import json, pathlib, sys
op = sys.argv[1]
unit = sys.argv[sys.argv.index("--unit")+1]
name = sys.argv[sys.argv.index("--function")+1]
source = unit + ".cpp"
assert pathlib.Path(source).read_text().strip() == "base"
score = 88 if name.startswith("sibling") else 90
if op == "diff":
    print(json.dumps(dict(function=name, unit=unit, source=source, score=score, rows=[])))
elif op == "check":
    print(json.dumps(dict(status="nothing", score_before=score, score_after=score, patch="", reasons=[])))
else:
    sys.exit(1)
''')
