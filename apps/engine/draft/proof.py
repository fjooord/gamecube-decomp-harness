#!/usr/bin/env python3
"""proof.py OPEN.json [COUNT]: runs draft on every open function and on COUNT functions that already match.

For a function that matches, any change it reports is a false alarm. Run it in a sandbox of the worker image:
  podman run --rm --network none --cpus 16 -v JOB:/work -v $PWD/apps/engine/draft/proof.py:/proof.py:ro -v OPEN.json:/open.json:ro gc-worker python3 /proof.py /open.json
"""
import json
import random
import sys
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from importlib.machinery import SourceFileLoader

sys.dont_write_bytecode = True
tool = SourceFileLoader("draft", "/opt/gc/draft").load_module()


def one(job):
    start = time.time()
    try:
        answer = tool.draft(job["unit"], job["symbol"])
    except Exception as error:  # A crash is a result here.
        answer = {"error": repr(error)}
    changes = answer.get("changes")
    if "error" in answer:
        kind = "error"
    elif changes is None:
        kind = "not in our object" if answer["draft"] else "unreadable"
    elif changes:
        kind = "changes"
    else:
        kind = "names only" if answer["names_only"] else "same text"
    return {**job, "kind": kind, "lines": sum(len(c["ours"]) + len(c["original"]) for c in changes or []), "seconds": time.time() - start}


def group(score):
    return "0" if score == 0 else "below 80" if score < 80 else "80 to 95" if score < 95 else "95 to 99" if score < 99 else "99 to 100" if score < 100 else "match"


def main():
    jobs = json.load(open(sys.argv[1]))
    report = json.loads((tool.GAME / f"build/{tool.VERSION}/report.json").read_text())
    same = [{"unit": u["name"], "symbol": f["name"], "score": 100.0} for u in report["units"] for f in u.get("functions", [])
            if f.get("fuzzy_match_percent") == 100 and int(f["size"]) >= 64]
    jobs += random.Random(11).sample(same, int(sys.argv[2]) if len(sys.argv) > 2 else 600)
    with ThreadPoolExecutor(16) as pool:
        results = list(pool.map(one, jobs))
    for name in ("0", "below 80", "80 to 95", "95 to 99", "99 to 100", "match"):
        part = [r for r in results if group(r["score"]) == name]
        lines = sorted(r["lines"] for r in part if r["kind"] == "changes")
        print(f"{name:>10} {len(part):5}  {dict(Counter(r['kind'] for r in part))}  lines, median: {lines[len(lines) // 2] if lines else '-'}")
    seconds = sorted(r["seconds"] for r in results)
    print(f"seconds, median {seconds[len(seconds) // 2]:.2f}, longest {seconds[-1]:.2f}, 16 at a time")


if __name__ == "__main__":
    main()
