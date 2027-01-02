"""Rank individual readers on the 36 held source-quality cases."""
import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
from random import Random
from statistics import median

from generalization import DATA, majority
from quality_score import DECISIONS, recommendation, touched_files, votes
from score import read, read_run, require

HELD = DATA / "expansion/held.json"
OPUS, ASTRA, SOL = "claude-opus-5-6", "gpt-6.3-astra", "gpt-6.1-sol"
ARMS = {
    "held-quality": ((OPUS, "high"), (ASTRA, "high")),
    **{f"matrix/{level}": ((OPUS, level), (ASTRA, level)) for level in ("low", "medium", "xhigh")},
    "matrix/sol-low": ((SOL, "low"), (SOL, "medium")),
    "matrix/sol-high": ((SOL, "high"), (SOL, "xhigh")),
}
REPEATS = 3
SEED, DRAWS = 498, 10000


def check_panel(folder, manifest, runtime, panel, versions):
    expected = [dict(model=m, effort=e) for m, e in panel]
    require(manifest["models"] == expected, f"{folder}: wrong models or effort")
    for (model, _), version in zip(panel, runtime["versions"], strict=True):
        require(isinstance(version, str) and version and versions.setdefault(model, version) == version,
                f"{folder}: inconsistent CLI version for {model}")


def preflight(root, cases):
    folder = root / "held-preflight"
    require(Counter(c["quality"]["decision"] for c in cases) == {k: 12 for k in DECISIONS},
            "Expected 12 held cases per class")
    for field in ("id", "job", "unit"):
        require(len({str(c[field]) for c in cases}) == len(cases), f"Repeated {field}")
    m, runtime, reference = read_run(folder, cases, True)
    require(m["casesHash"] == sha256(HELD.read_bytes()).hexdigest(), "Preflight case file changed")
    require(m["rubric"] == "quality" and m["repeat"] == 1, "Expected original quality preflight")
    require({"quality.ts", "cli.ts", "replay.ts", "inputs.ts"} <= m["sources"].keys(),
            "Missing replay sources")
    files = set()
    for i, case in enumerate(cases, 1):
        require(case["checked"] and case["label"] == 2 and case["split"] == "held",
                "Expected checked held rewrites")
        base = folder / f"case-{i}"
        data = read(base / "repeat-1/input.json")
        require(not ({"quality", "label", "verified", "decision", "split", "verdict"} & data.keys()),
                f"{base}: evaluation metadata reached a reader")
        paths = set(touched_files(data["patch"]))
        require(not files.intersection(paths), f"{base}: repeated held file")
        files.update(paths)
        row = reference[case["id"]]
        row["identity"] = read(base / "identity.json")
        row["schema"] = read(base / "repeat-1/schema.json")
    return m, runtime, reference


def check_evidence(folder, cases, reference, rows, reruns):
    times = {"first": [], "second": []}
    for i, case in enumerate(cases, 1):
        key = case["id"]
        base = reruns[key] / "case-1" if key in reruns else folder / f"case-{i}"
        expected = reference[key]
        require(read(base / "identity.json") == expected["identity"] and
                rows[key]["inputHash"] == expected["inputHash"], f"{base}: different identity or input")
        for n in range(1, REPEATS + 1):
            attempt = base / f"repeat-{n}"
            require(read(attempt / "schema.json") == expected["schema"], f"{attempt}: changed schema")
            decision = read(attempt / "decision.json")
            for side in times:
                ms = decision[side].get("ms")
                require(type(ms) is int and ms >= 0, f"{attempt}: invalid {side} latency")
                times[side].append(ms)
    return times


def check_sources(pre, manifests):
    baseline = manifests["held-quality"]
    original = pre["sources"]
    code = baseline["sources"]
    if "matrix.ts" in original:
        # New runs use a single panel-aware CLI for preflight and inference.
        require(code == original and pre["promptHash"] == baseline["promptHash"],
                "held-quality: source or prompt differs from panel preflight")
        for arm, m in manifests.items():
            require(m["sources"] == code and m["promptHash"] == baseline["promptHash"],
                    f"{arm}: source or prompt differs from panel preflight")
        return {}
    require(baseline["promptHash"] != pre["promptHash"] and code.get("quality.ts") and
            code["quality.ts"] != original["quality.ts"] and code == {**original, "quality.ts": code["quality.ts"]},
            "held-quality: expected only the quality prompt to change")
    matrix = manifests["matrix/low"]["sources"]
    changes = {k: matrix.get(k) for k in ("cli.ts", "replay.ts", "matrix.ts")}
    require(all(changes.values()) and matrix == {**code, **changes}, "matrix/low: unexpected source changes")
    for arm, m in manifests.items():
        require(m["promptHash"] == baseline["promptHash"], f"{arm}: different prompt")
        if arm != "held-quality":
            require(m["sources"] == matrix, f"{arm}: inconsistent matrix sources")
    return changes


def summary(predictions, labels):
    correct = [sum(series[n] == labels[key] for key, series in predictions.items()) for n in range(REPEATS)]
    total = len(predictions) * REPEATS
    return dict(cases=len(predictions), correctByRepeat=correct, correct=sum(correct), total=total,
                exactRate=sum(correct) / total,
                majorityCorrect=sum(majority(p) == labels[k] for k, p in predictions.items()),
                varied=sum(len(set(p)) > 1 for p in predictions.values()))


def score_reader(labels, rows, side, times):
    predictions = {k: list(map(recommendation, rows[k][side])) for k in labels}
    groups = {goal: {k: p for k, p in predictions.items() if labels[k] == goal} for goal in DECISIONS}
    return dict(all=summary(predictions, labels),
                byClass={goal: summary(group, labels) for goal, group in groups.items()},
                falseAcceptOnReject=sum(p.count("accept") for p in groups["reject"].values()),
                falseRejectOnAccept=sum(p.count("reject") for p in groups["accept"].values()),
                medianMs=median(times),
                predictions={k: dict(repeats=p, majority=majority(p)) for k, p in predictions.items()})


def paired_bootstrap(labels, first, second):
    # A sampled patch carries both readers and all three attempts together.
    def hits(reader, key):
        return reader["predictions"][key]["repeats"].count(labels[key])

    differences = [hits(first, k) - hits(second, k) for k in labels]
    size = len(differences)
    total = size * REPEATS
    rng = Random(SEED)
    samples = sorted(sum(rng.choices(differences, k=size)) for _ in range(DRAWS))
    return dict(exploratory=True, metric="exactRate", first=first["id"], second=second["id"],
                difference=sum(differences) / total, unit="case", cases=size, seed=SEED, draws=DRAWS,
                method="paired percentile (nearest rank)",
                ci95=[samples[DRAWS // 40 - 1] / total, samples[39 * DRAWS // 40 - 1] / total])


def evaluate(root, *, use_reruns=False):
    cases = read(HELD)
    labels = {c["id"]: c["quality"]["decision"] for c in cases}
    pre, env, reference = preflight(root, cases)
    versions = {}
    check_panel(root / "held-preflight", pre, env, ARMS["held-quality"], versions)
    ranking, manifests, replacements, pairs_by_effort = [], {}, {}, {}
    for arm, panel in ARMS.items():
        folder = root / arm
        reruns = {}
        if use_reruns:
            for r in read(folder / "results.json"):
                if r["status"] == "error":
                    key = r["id"]
                    require(key in labels, "Unknown failed case")
                    retry = folder.with_name(folder.name + "-" + key)
                    reruns[key] = retry
                    replacements.setdefault(arm, {}).setdefault(key, []).append(r["repeat"])
        m, runtime, rows = read_run(folder, cases, reruns=reruns)
        check_panel(folder, m, runtime, panel, versions)
        require(m["repeat"] == REPEATS and m["rubric"] == "quality", f"{folder}: wrong repeats or rubric")
        require(all(m[k] == pre[k] for k in ("casesHash", "image", "bun")) and
                runtime["archiveHash"] == env["archiveHash"], f"{folder}: different cases or environment")
        manifests[arm] = m
        times = check_evidence(folder, cases, reference, rows, reruns)
        for side, (model, effort) in zip(("first", "second"), panel, strict=True):
            ranking.append(dict(id=f"{model}/{effort}", arm=arm, side=side, model=model, effort=effort,
                                **score_reader(labels, rows, side, times[side])))
        if panel[0][0] == OPUS and panel[1][0] == ASTRA:
            joint = {k: votes(row)["combined"] for k, row in rows.items()}
            pairs_by_effort[panel[0][1]] = {
                "all": summary(joint, labels),
                "byClass": {y: summary({k: p for k, p in joint.items() if labels[k] == y}, labels)
                            for y in DECISIONS},
                "falseAcceptOnReject": sum(p.count("accept") for k, p in joint.items() if labels[k] == "reject"),
                "falseRejectOnAccept": sum(p.count("reject") for k, p in joint.items() if labels[k] == "accept"),
                "predictions": joint,
            }
    changes = check_sources(pre, manifests)
    blind = read(HELD.with_name("blind.json"))
    agreed = [k for k in labels if labels[k] == blind[k]]
    pairs = [p["ids"] for p in read(HELD.with_name("contrasts.json")) if set(p["ids"]) <= labels.keys()]
    for reader in ranking:
        predictions = {k: v["repeats"] for k, v in reader["predictions"].items()}
        reader["agreed"] = summary({k: predictions[k] for k in agreed}, labels)
        reader["blind"] = summary(predictions, blind)
        reader["contrasts"] = {
            "total": len(pairs) * REPEATS,
            "correct": sum(all(predictions[k][n] == labels[k] for k in pair)
                           for pair in pairs for n in range(REPEATS)),
        }
    baseline = manifests["held-quality"]
    runs = {arm: dict(started=m["started"], parallel=m["parallel"]) for arm, m in manifests.items()}
    # Reader ID only breaks exact ties for reproducible display and pair selection.
    ranking.sort(key=lambda r: (-r["all"]["exactRate"], r["id"]))
    config = dict(casesHash=pre["casesHash"], archiveHash=env["archiveHash"], image=pre["image"],
                  bun=pre["bun"], versions=versions, repeat=REPEATS, promptHash=baseline["promptHash"],
                  preflightPromptHash=pre["promptHash"], preflightQualityHash=pre["sources"]["quality.ts"],
                  sources=baseline["sources"], matrixOverrides=changes, runs=runs)
    return dict(config=config, labels=labels, failedAttemptsReplacedByCase=replacements,
                verified=sum(c["quality"]["verified"] for c in cases),
                ranking=ranking, opusAstra=pairs_by_effort,
                pairedBootstrap=paired_bootstrap(labels, *ranking[:2]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run_dir", type=Path)
    parser.add_argument("--use-reruns", action="store_true",
                        help="Replace each errored case with a complete --id run in PANEL-ID")
    args = parser.parse_args()
    try:
        report = evaluate(args.run_dir, use_reruns=args.use_reruns)
    except (OSError, ValueError, KeyError) as error:
        parser.error(str(error))
    print(json.dumps(report, separators=(",", ":"), allow_nan=False))
