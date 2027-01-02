"""Score the new cases separately from the earlier regression sample."""
import argparse
from collections import Counter
import json
from pathlib import Path
import re

from quality_score import DECISIONS, RUBRICS, SIDES, evaluate, touched_files
from score import read, require

DATA = Path(__file__).parent / "quality"


def majority(series):
    choice, count = Counter(series).most_common(1)[0]
    return choice if count * 2 > len(series) else "review"


def stats(rows, arm, side):
    choices = [(r["quality_label"]["decision"], r[arm][side]) for r in rows]
    matrix = {key: dict(Counter(majority(s) for y, s in choices if y == key)) for key in DECISIONS}
    return {
        "cases": len(rows),
        "majorityCorrect": sum(y == majority(s) for y, s in choices),
        "unanimousCorrect": sum(all(p == y for p in s) for y, s in choices),
        "varied": sum(len(set(s)) > 1 for _, s in choices),
        "correctByRepeat": [sum(y == p for (y, _), p in zip(choices, repeat, strict=True))
                            for repeat in zip(*(s for _, s in choices), strict=True)],
        "majorityMatrix": matrix,
        "directReversals": sum({y, p} == {"accept", "reject"} for y, s in choices for p in s),
    }


def introduced(patch):
    # Inspect the fixed prompt, never classify free-form reader explanations.
    def words(sign):
        return {token for line in patch.splitlines() if line.startswith(sign) and not line.startswith(sign * 3)
                for token in re.findall(r"\b[A-Za-z_]\w*\b", line[1:]) if len(token) > 1}
    return words("+") - words("-") - set("if for const return int bool else while void unsigned static this".split())


def check_inputs(root, previous, current):
    seen, identifiers = set(), set()
    for run, path in [(previous, root / "regression"), (current, root)]:
        here = set()
        for split in ("held", "tune"):
            pre = path / (split + "-preflight")
            for i, case in enumerate(read(pre / "manifest.json")["selected"], 1):
                patch = read(pre / f"case-{i}/repeat-1/input.json")["patch"]
                keys = {case["unit"], case["job"], str(case["id"]), *touched_files(patch)}
                require(not keys & seen, f"Reused regression material in case {case['id']}")
                if run is current:
                    require(not keys & here, f"Repeated expansion material in case {case['id']}")
                here.update(keys)
                identifiers.update(introduced(patch))
        seen.update(here)
    for key in ("models", "versions", "image", "bun", "repeat", "archiveHash", "sourcesByArm"):
        require(previous["config"][key] == current["config"][key], f"Changed replay environment: {key}")
    require(previous["promptHashes"] == current["promptHashes"], "Regression prompts differ")
    require(current["config"]["repeat"] == 3, "Expected three repetitions")
    prompt = read(root / "held-quality/prompt.json")
    overlap = identifiers & set(re.findall(r"\b[A-Za-z_]\w*\b", prompt))
    return sorted(overlap)


def contrast(pair, rows):
    a, b = (rows[key] for key in pair["ids"])
    require(a["quality_label"]["decision"] != b["quality_label"]["decision"], "Same target in contrast")
    require(a["split"] == b["split"] == "held", "Expected test examples")
    def correct(r, arm):
        return [p == r["quality_label"]["decision"] for p in r[arm]["combined"]]
    return {**pair, **{arm: [x and y for x, y in zip(correct(a, arm), correct(b, arm), strict=True)]
                       for arm in RUBRICS}}


def blind_check(rows, blind):
    """Keep both opinions. Never turn a disagreement into a new target."""
    require(set(blind) == set(rows) and set(blind.values()) <= set(DECISIONS),
            "Expected one blind opinion per new case")
    output = {}
    for split in ("tune", "held"):
        cases = [k for k, r in rows.items() if r["split"] == split]
        labels = {k: rows[k]["quality_label"]["decision"] for k in cases}
        output[split] = {
            "matrix": {y: dict(Counter(blind[k] for k in cases if labels[k] == y)) for y in DECISIONS},
            "disagreements": [k for k in cases if labels[k] != blind[k]],
        }
    return output


def compare(root, *, historical=False):
    caps = {"evidence": 12, "quality": 3} if historical else None
    previous = evaluate(root / "regression", DATA, True, regression_parallel=caps)
    current = evaluate(root, DATA / "expansion", True)
    overlap = check_inputs(root, previous, current)
    rows = previous["cases"] | current["cases"]
    blind = blind_check(current["cases"], read(DATA / "expansion/blind.json"))
    groups = {"regression": list(previous["cases"].values())}
    for split in ("tune", "held"):
        cases = [r for r in current["cases"].values() if r["split"] == split]
        groups[split] = cases
        groups[split + "/agreed"] = [r for r in cases if r["id"] not in blind[split]["disagreements"]]
        if split == "held":
            for form in sorted({r["quality_label"]["form"] for r in cases}):
                groups["held/" + form] = [r for r in cases if r["quality_label"]["form"] == form]
    summary = {name: {arm: {reader: stats(cases, arm, reader) for reader in SIDES}
                      for arm in RUBRICS} for name, cases in groups.items()}
    pairs = read(DATA / "expansion/contrasts.json")
    return {"introducedTokensInPrompt": overlap, "blind": blind, "summary": summary,
            "contrasts": [contrast(pair, rows) for pair in pairs],
            "expansion": current, "regression": previous}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run_dir", type=Path)
    parser.add_argument("--historical", action="store_true",
                        help="Check the original regression run at 12 and its retry at 3 concurrent cases")
    args = parser.parse_args()
    print(json.dumps(compare(args.run_dir, historical=args.historical), indent=2))
