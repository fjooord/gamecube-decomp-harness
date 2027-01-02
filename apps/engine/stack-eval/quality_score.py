"""Compare the original and advisory prompts on matched, isolated frame replays."""
import argparse
import codecs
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


def touched_files(patch):
    # Git can omit ---/+++ for a pure rename or copy.
    for line in patch.splitlines():
        if line.startswith(("--- ", "+++ ")):
            name = line[4:].rstrip("\t")
            prefix = "a/" if line.startswith("--- ") else "b/"
        elif line.startswith(("rename from ", "rename to ", "copy from ", "copy to ")):
            name = line.split(" ", 2)[2]
            prefix = ""
        else:
            continue
        if name.startswith('"' + prefix) and name.endswith('"'):
            # Git quotes unusual path bytes with C escapes.
            raw, _ = codecs.escape_decode(name[1:-1].encode())
            name = raw.decode("utf-8", "surrogateescape")
        if name.startswith(prefix):
            yield name[len(prefix):]


def evaluate(root, case_dir, compare_quality=False, *, regression_parallel=None):
    ids = set()
    arm_sources = {}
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
            require(str(key) not in ids and case["job"] not in jobs, "Repeated id or job")
            ids.add(str(key))
            jobs.add(case["job"])
            require(case["label"] == 2 and case["checked"] and case["split"] == split and
                    case["quality"]["decision"] in DECISIONS, "Expected checked rewrites with quality labels")
            data = read(root / (split + "-preflight") / f"case-{i}/repeat-1/input.json")
            require(not ({"quality", "label", "verified", "decision", "split", "verdict"} & data.keys()),
                    "Evaluation metadata reached a reader")
            for item in [case["unit"], *touched_files(data["patch"])]:
                require(splits.setdefault(item, split) == split, f"Split overlap: {item}")
            rows[key] = {**reference[key], **case, "quality_label": case["quality"]}
        for rubric in RUBRICS:
            directory = root / (split + "-" + rubric)
            m, env, results = read_run(directory, cases)
            expected = "quality" if compare_quality else rubric
            require(m["rubric"] == expected and m["casesHash"] == digest, "Run or case mismatch")
            require(hashes.setdefault(rubric, m["promptHash"]) == m["promptHash"], "Prompt changed between splits")
            code = m["sources"]
            require(arm_sources.setdefault(rubric, code) == code, "Source changed between splits")
            preflight_code = manifest["sources"]
            if compare_quality:
                require(code.get("quality.ts") and preflight_code.get("quality.ts"), "Missing quality.ts hash")
                preflight_code = {**preflight_code, "quality.ts": code["quality.ts"]}
            require(env == runtime and code == preflight_code, "Archive, CLI or code changed")
            require(all(m[k] == manifest[k] for k in ("models", "image", "bun")), "Preflight environment changed")
            this = {k: m[k] for k in ("repeat", "parallel", "models", "image", "bun", "sources")}
            if compare_quality:
                this.pop("sources")
            # The historical regression baseline used a higher scheduling cap.
            # Keep this explicit and leave the primary paired trial strict.
            if regression_parallel is not None:
                require(compare_quality and this["parallel"] == regression_parallel[rubric],
                        "Unexpected regression concurrency")
                this["parallel"] = dict(regression_parallel)
            this.update(env)
            if config is None:
                config = this
            require(config == this, "Different runs cannot be compared")
            sources[directory.name] = {"casesHash": digest, "started": m["started"]}
            for key, row in results.items():
                require(all(row[k] == v for k, v in reference[key].items()), f"Different evidence for {key}")
                rows[key][rubric] = votes(row)
                if compare_quality:
                    rows[key][rubric]["engineCombined"] = row["combined"]
        if compare_quality:
            require(manifest["sources"] in arm_sources.values(), "Preflight code differs from both arms")
    if compare_quality:
        config["sourcesByArm"] = arm_sources
        config["qualityVersions"] = {"evidence": "original", "quality": "new"}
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
    parser.add_argument("--compare-quality", action="store_true",
                        help="Compare original quality in *-evidence with new quality in *-quality")
    args = parser.parse_args()
    print(json.dumps(evaluate(args.run_dir, args.cases, args.compare_quality), indent=2))
