"""Rule 4 of the README, on real changes of shared texts: what does `gc check` say to each?
Runs in a sandbox on a game prepared at 103286f4, as checks.py does: python3 whole_game.py GC [NAME...]

whole_game.jsonl has one text on each line. `edit` is its body and another one, and `log` the bodies that a tool tried for it, with their
counts over a later game. The first eleven are the hardest of the 441 wrong texts that were measured: each makes at least 3 families exact.
isState stands there twice. On this game it has 10 families, and with its 45 bodies the chance is just over the limit. With only the last 40
lines of its log it passes. This shows that the bodies count, and says nothing about the text.
"""
import json, os, re, subprocess, sys, time

from real import gc

tool, names, bad = sys.argv[1], sys.argv[2:], 0
for line in open(os.path.join(os.path.dirname(__file__), "whole_game.jsonl"), encoding="utf-8"):
    row = json.loads(line)
    if names and row["name"] not in names:
        continue
    subprocess.run(["git", "checkout", "-q", "HEAD", "--", "."], cwd="/work", check=True)
    file, edit = f"/work/{row['path']}", row["edit"]
    text = open(file, encoding="utf-8").read()
    assert text.count(edit["old"]) == 1, row["name"]
    open(file, "w", encoding="utf-8").write(text.replace(edit["old"], edit["new"]))
    with open("/tmp/log.jsonl", "w", encoding="utf-8") as f:
        f.writelines(json.dumps(dict(path=row["path"], name=row["name"], **b)) + "\n" for b in row["log"][-row.get("tries", 0) :])
    # The same once more beside a named fact, which stands in the linker map and has nothing to do with the wrong texts.
    for more, right in (([], row["right"]), (["--support", "a fact", "--fact", "setBckFromIndex__6MActorFi"], row["right_beside_fact"])):
        start = time.time()
        answer = gc(tool, "check", "--function", row["function"], "--unit", row["unit"], "--tries", "20", "--log", "/tmp/log.jsonl", *more)
        said = " ".join(answer.get("reasons", []) + answer.get("evidence", []))
        counts = re.search(r"by the whole game[^:]*: (\d.*?)\. After", said)
        lacks = re.search(r"No proof by the whole game.*?Missing: (.*?)(?:\.|$| [a-zA-Z]+ of )", said)
        proved = "is proved by the whole game" in said or "is supported by the whole game" in said
        # A wrong text can also break another rule first.
        good = proved == right and (proved or lacks is not None or answer["status"] == "rejected")
        bad += not good
        print("ok " if good else "BAD", f"{time.time() - start:5.1f} s", f"{row['class']}::{row['name']}", "beside a fact:" if more else "alone:", "proved" if proved else "no proof", "|", counts[1] if counts else said[:300], "|", lacks[1] if lacks else "", flush=True)
subprocess.run(["git", "checkout", "-q", "HEAD", "--", "."], cwd="/work", check=True)
sys.exit(bool(bad))
