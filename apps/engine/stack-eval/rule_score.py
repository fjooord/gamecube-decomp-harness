"""Score general source rules. Count referrals and passes even in minority repeats."""
import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import re

from generalization import DATA, blind_check, introduced
from matrix_score import REPEATS, paired_bootstrap, summary
from quality_score import DECISIONS, RUBRICS, SIDES, evaluate, touched_files
from score import read, read_run, require

RULES = DATA / "rules"


def outcomes(labels, predictions):
    require(labels and labels.keys() == predictions.keys(), "Missing decisions")
    matrix = {y: dict.fromkeys(DECISIONS, 0) for y in DECISIONS}
    passes = {}
    for key, series in predictions.items():
        y = labels[key]
        require(len(series) == REPEATS and set(series) <= set(DECISIONS) and y in DECISIONS,
                f"Incomplete or invalid series for {key}")
        for n, vote in enumerate(series, 1):
            matrix[y][vote] += 1
            if vote == "accept" and y != vote:
                passes.setdefault(key, []).append(n)
    actual = {p: sum(row[p] for row in matrix.values()) for p in DECISIONS}
    return dict(**summary(predictions, labels), actual=actual, matrix=matrix,
                acceptedReview=matrix["review"]["accept"], acceptedReject=matrix["reject"]["accept"],
                rejectedAccept=matrix["accept"]["reject"], unexpectedPassRepeats=passes)


def check_holdout(root, previous):
    seen, tokens = set(), set()
    require(read(RULES / "tune.json") == read(DATA / "expansion/tune.json"), "Tuning selection changed")
    labels = Counter(c["quality"]["decision"] for c in read(RULES / "held.json"))
    require(labels == dict.fromkeys(DECISIONS, 12), "Expected 12 new cases per decision")
    for folder, data, split in [(previous / "regression", DATA, "tune"),
                                (previous / "regression", DATA, "held"),
                                (previous, DATA / "expansion", "tune"),
                                (previous, DATA / "expansion", "held"),
                                (root, RULES, "held")]:
        pre = folder / (split + "-preflight")
        cases = read(data / (split + ".json"))
        manifest, _, _ = read_run(pre, cases, True)
        digest = sha256((data / (split + ".json")).read_bytes()).hexdigest()
        require(manifest["casesHash"] == digest, "Preflight selection changed")
        for i, case in enumerate(cases, 1):
            patch = read(pre / f"case-{i}/repeat-1/input.json")["patch"]
            paths = set(touched_files(patch))
            require(paths, "Expected a source diff")
            keys = {case["id"], case["job"], case["unit"], *paths}
            if data == RULES:
                require(not seen & keys, f"Repeated held material in {case['id']}")
                tokens.update(introduced(patch))
            seen.update(keys)
    return tokens


def historical():
    grid = read(DATA / "expansion/matrix.json")
    return {s["id"]: outcomes(grid["labels"], {k: v["repeats"] for k, v in s["predictions"].items()})
            for s in grid["ranking"]}


def compare(root, previous):
    tokens = check_holdout(root, previous)
    run = evaluate(root, RULES, True)
    config = run["config"]
    require(config["repeat"] == REPEATS and config["models"] == [
        {"model": name, "effort": "high"} for name in ("claude-opus-5-6", "gpt-6.3-astra")
    ], "Expected three paired high-effort readings")
    old, new = (config["sourcesByArm"][k] for k in RUBRICS)
    grid = read(DATA / "expansion/matrix.json")
    require(run["promptHashes"]["evidence"] == grid["config"]["promptHash"], "Wrong baseline prompt")
    require(new["quality.ts"] == sha256((RULES / "quality.ts.txt").read_bytes()).hexdigest()
            and old["quality.ts"] != new["quality.ts"], "Candidate source differs")
    for split in ("tune", "held"):
        for i, case in enumerate(read(RULES / (split + ".json")), 1):
            pre = root / (split + "-preflight") / f"case-{i}"
            schema = read(pre / "repeat-1/schema.json")
            for arm in RUBRICS:
                folder = root / (split + "-" + arm) / f"case-{i}"
                require(read(folder / "identity.json") == read(pre / "identity.json") and
                        all(read(folder / f"repeat-{n}/schema.json") == schema for n in range(1, REPEATS + 1)),
                        f"Identity or reply schema changed for {case['id']}")
    prompt = read(root / "held-quality/prompt.json")
    overlap = tokens & set(re.findall(r"\b[A-Za-z_]\w*\b", prompt))
    rows = run["cases"]
    held = {k: r for k, r in rows.items() if r["split"] == "held"}
    blind = blind_check(held, read(RULES / "blind.json"))["held"]
    groups = {"tune": rows.keys() - held.keys(), "held": held.keys(),
              "agreed": held.keys() - set(blind["disagreements"])}
    scores = {}
    for name, keys in groups.items():
        labels = {k: rows[k]["quality_label"]["decision"] for k in sorted(keys)}
        scores[name] = {arm: {side: outcomes(labels, {k: rows[k][arm][side] for k in labels})
                              for side in SIDES} for arm in RUBRICS}
    targets = {k: r["quality_label"]["decision"] for k, r in held.items()}
    pair = [{"id": arm, "predictions": {k: {"repeats": r[arm]["combined"]} for k, r in held.items()}}
            for arm in ("quality", "evidence")]
    del run["scores"]
    return dict(run=run, scores=scores, blind=blind, introducedTokensInPrompt=sorted(overlap),
                heldJointInterval=paired_bootstrap(targets, *pair), previousPanel=historical())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run_dir", type=Path)
    parser.add_argument("previous_dir", type=Path, help="Previous expansion with regression preflights")
    args = parser.parse_args()
    print(json.dumps(compare(args.run_dir, args.previous_dir), indent=2))
