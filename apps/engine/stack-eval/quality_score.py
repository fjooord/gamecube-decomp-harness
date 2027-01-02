"""Compare the original and advisory prompts on matched, isolated frame replays."""
import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path

from score import read, read_run, require

DECISIONS = ("accept", "review", "reject")
SIDES = ("first", "second", "combined")
RUBRICS = ("evidence", "quality")


def recommendation(vote):
    return {"natural": "accept", "unsure": "review", "held": "review", "nudge": "reject"}[vote]


def votes(row):
    output = {side: list(map(recommendation, row[side])) for side in SIDES}
    # The engine may nudge on a first-reader objection. Advisory rejection
    # requires agreement. An evidence hold can never become an acceptance.
    for i, (a, b) in enumerate(zip(output["first"], output["second"], strict=True)):
        if a != b or output["combined"][i] != a:
            output["combined"][i] = "review"
    return output


def summarize(rows, rubric, side):
    expected = [row["quality_label"]["decision"] for row in rows]
    predictions = [row[rubric][side] for row in rows]
    correct = [sum(a == b for a, b in zip(expected, values, strict=True))
               for values in zip(*predictions, strict=True)]
    return dict(cases=len(rows), correct=correct, varied=sum(len(set(p)) > 1 for p in predictions),
                predicted=dict(Counter(p for values in predictions for p in values)))


def evaluate(root, case_dir):
    rows, sources, hashes, splits, jobs = {}, {}, {}, {}, set()
    config = None
    for split in ("tune", "held"):
        path = case_dir / (split + ".json")
        cases = read(path)
        digest = sha256(path.read_bytes()).hexdigest()
        manifest, runtime, reference = read_run(root / (split + "-preflight"), cases, True)
        require(manifest["casesHash"] == digest, "Preflight case file changed")
        for i, case in enumerate(cases, 1):
            key = case["id"]
            require(key not in rows and case["job"] not in jobs, "Repeated id or job")
            jobs.add(case["job"])
            require(case["label"] == 2 and case["checked"] and case["split"] == split and
                    case["quality"]["decision"] in DECISIONS, "Expected checked rewrites with quality labels")
            data = read(root / (split + "-preflight") / f"case-{i}/repeat-1/input.json")
            require(not ({"quality", "label", "verified", "decision", "split", "verdict"} & data.keys()),
                    "Evaluation metadata reached a reader")
            touched = [line[6:] for line in data["patch"].splitlines() if line.startswith(("--- a/", "+++ b/"))]
            for item in [case["unit"], *touched]:
                require(splits.setdefault(item, split) == split, f"Split overlap: {item}")
            # The replay identity carries a historical `quality` placeholder.
            # Keep the checked case rubric when combining it with provenance.
            rows[key] = {**reference[key], **case, "quality_label": case["quality"]}
        for rubric in RUBRICS:
            directory = root / (split + "-" + rubric)
            m, env, results = read_run(directory, cases)
            require(m["rubric"] == rubric and m["casesHash"] == digest, "Run or case mismatch")
            require(hashes.setdefault(rubric, m["promptHash"]) == m["promptHash"], "Prompt changed between splits")
            require(env == runtime and m["sources"] == manifest["sources"], "Archive, CLI or code changed")
            require(all(m[k] == manifest[k] for k in ("models", "image", "bun")), "Preflight environment changed")
            this = {k: m[k] for k in ("repeat", "parallel", "models", "image", "bun", "sources")}
            this.update(env)
            if config is None:
                config = this
            require(config == this, "Different runs cannot be compared")
            sources[directory.name] = {"casesHash": digest, "started": m["started"]}
            for key, row in results.items():
                require(all(row[k] == v for k, v in reference[key].items()), f"Different evidence for {key}")
                rows[key][rubric] = votes(row)
    require(hashes["evidence"] != hashes["quality"], "Expected two different prompts")
    scores = []
    for split in ("tune", "held"):
        for goal in (*DECISIONS, "all"):
            selected = [r for r in rows.values() if r["split"] == split and
                        (goal == "all" or goal == r["quality_label"]["decision"])]
            require(selected, f"No {goal} cases in {split}")
            for side in SIDES:
                scores.append({"split": split, "goal": goal, "reader": side,
                               **{k: summarize(selected, k, side) for k in RUBRICS}})
    return dict(config=config, runs=sources, promptHashes=hashes, cases=rows, scores=scores)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run_dir", type=Path)
    parser.add_argument("--cases", type=Path, default=Path(__file__).parent / "quality")
    args = parser.parse_args()
    print(json.dumps(evaluate(args.run_dir, args.cases), indent=2))
