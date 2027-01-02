"""Score completed replays. Keep source, judgments and CLI transcripts in private run directories."""
import argparse
from collections import defaultdict
from hashlib import sha256
import json
from pathlib import Path


def read(path):
    return json.loads(path.read_bytes())


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_run(root, cases, preflight=False, *, reruns=None):
    manifest = read(root / "manifest.json")
    runtime = read(root / "runtime.json")
    # Early offline preflights did not copy the checked flag to the manifest.
    # The source cases file must still be identical, including this flag.
    selected = manifest["selected"]
    if preflight:
        selected = [{"checked": True, **c} for c in selected]
    require(selected == cases, f"{root}: different selection or labels")
    mode = "preflight" if preflight else "inference"
    require(manifest["mode"] == mode, f"{root}: wrong mode")
    require(sha256(read(root / "prompt.json").encode()).hexdigest() == manifest["promptHash"],
            f"{root}: prompt hash mismatch")
    results = read(root / "results.json")
    count = manifest["repeat"]
    require(len(results) == count * len(cases), f"{root}: wrong result count")
    require(runtime["archiveHash"] == sha256((root / "archive.json").read_bytes()).hexdigest(),
            f"{root}: stale archive")
    rows = {}
    files = {}
    if reruns:
        require(not preflight and set(reruns) <= {case["id"] for case in cases}, "Unexpected rerun")
    for index, case in enumerate(cases):
        key = case["id"]
        folder = root / f"case-{index + 1}"
        identity = read(folder / "identity.json")
        if reruns and key in reruns:
            # Only replace a failed case, never a vote or a successful case.
            retry = reruns[key]
            old = results[index * count:(index + 1) * count]
            require(any(r["status"] == "error" for r in old), f"{key}: cannot rerun a complete case")
            for n, r in enumerate(old, 1):
                require(r == read(folder / f"repeat-{n}/result.json") and r["id"] == key
                        and r["repeat"] == n and r["job"] == case["job"], f"{key}: stale failed run")
            new, env, replacement = read_run(retry, [case])
            ignore = {"parallel", "started", "selected"}
            require(env == runtime and {k: v for k, v in manifest.items() if k not in ignore}
                    == {k: v for k, v in new.items() if k not in ignore}
                    and read(retry / "case-1/identity.json") == identity,
                    f"{key}: rerun environment or identity changed")
            rows[key] = replacement[key]
            continue
        require(case["checked"] and identity["job"] == case["job"] and identity["id"] == key,
                f"{folder}: wrong job or unchecked")
        row = {k: identity[k] for k in ("parent", "patchHash", "factsHash", "tree")}
        for n in range(1, count + 1):
            attempt = folder / f"repeat-{n}"
            result = read(attempt / "result.json")
            require(result == results[index * count + n - 1] and result["mode"] == mode and
                    result["status"] == ("preflight" if preflight else "complete") and
                    (result["id"], result["job"], result["repeat"]) == (key, case["job"], n),
                    f"{attempt}: incomplete or mismatched attempt")
            data = (attempt / "input.json").read_bytes().rstrip(b"\n")
            digest = sha256(data).hexdigest()
            require(row.setdefault("inputHash", digest) == digest == result["inputHash"],
                    f"{attempt}: input changed")
            patch = json.loads(data)["patch"]
            for line in patch.splitlines():
                if line.startswith(("+++ b/", "--- a/")):
                    path = line[6:]
                    require(files.setdefault(path, case["split"]) == case["split"], f"Split overlap: {path}")
            if preflight:
                require(set(read(attempt / "probes.json")) == {"read", "grep", "glob", "diff", "draft", "why", "impact"},
                        f"{attempt}: incomplete tool coverage")
                continue
            decision = read(attempt / "decision.json")
            for side, model, version in zip(("first", "second"), manifest["models"], runtime["versions"], strict=True):
                answer = decision[side]
                require(answer["version"] == version and answer["model"] == model["model"] and
                        answer["effort"] == model["effort"] and answer["verdict"] == result[side] and
                        answer["verdict"] in ("natural", "nudge", "unsure"), f"{attempt}: invalid reader")
            require(decision["verdict"] == result["combined"] in ("natural", "held", "nudge"),
                    f"{attempt}: invalid pair")
            require(result["combined"] != "natural" or result["first"] == result["second"] == "natural",
                    f"{attempt}: accepted without agreement")
            for side in ("first", "second", "combined"):
                row.setdefault(side, []).append(result[side])
        rows[key] = row
    return manifest, runtime, rows


def score(cases, data):
    grouped = defaultdict(list)
    for case in cases:
        for label in [case["label"]] + (["2–4"] if case["label"] != 1 else []):
            grouped[case["split"], label].append(case)
    for (split, label), selection in grouped.items():
        for side in ("first", "second", "combined"):
            series = [[(v == "natural") == (label == 1) for v in data[c["id"]][side]] for c in selection]
            counts = list(map(sum, zip(*series, strict=True)))
            yield dict(split=split, label=label, reader=side, cases=len(series),
                       correct=counts, total=len(counts) * len(series),
                       changed=sum(len(set(repeats)) > 1 for repeats in series))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cases", type=Path)
    parser.add_argument("preflight", type=Path)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("candidate", type=Path, nargs="?")
    parser.add_argument("--allow-schema-change", action="store_true",
                        help="Permit a manually checked inputs.ts schema difference")
    args = parser.parse_args()
    cases = read(args.cases)
    reference, runtime, inputs = read_run(args.preflight, cases, True)
    require(reference["casesHash"] == sha256(args.cases.read_bytes()).hexdigest(), "Cases file changed")
    report = {"cases": inputs, "runtime": runtime, "models": reference["models"], "image": reference["image"]}
    for attr in ("id", "job"):
        require(len({c[attr] for c in cases}) == len(cases), f"Duplicate {attr}")
    units = {}
    for case in cases:
        require(units.setdefault(case["unit"], case["split"]) == case["split"], "Unit crosses splits")
    for name in ("baseline", "candidate"):
        root = getattr(args, name)
        if not root:
            continue
        manifest, current, rows = read_run(root, cases)
        require(runtime == current and all(manifest[k] == reference[k] for k in ("models", "image", "bun", "casesHash")),
                f"{root}: inconsistent run environment")
        if name == "baseline":
            base = manifest
            require(base["promptHash"] == reference["promptHash"], "Preflight prompt differs from baseline")
        else:
            require(all(base[k] == manifest[k] for k in ("repeat", "parallel")), "Different repeat or parallel counts")
            changes = [k for k, h in base["sources"].items() if manifest["sources"][k] != h]
            allowed = {"../review.ts"}
            if args.allow_schema_change:
                allowed.add("inputs.ts")
            require(set(changes) <= allowed, f"Unexpected changes: {changes}")
            report["changedSources"] = changes
        for key, row in rows.items():
            require(all(row[k] == inputs[key][k] for k in ("parent", "patchHash", "factsHash", "tree", "inputHash")),
                    f"{root}: different input for {key}")
            inputs[key][name] = {k: row[k] for k in ("first", "second", "combined")}
        report[name] = dict(promptHash=manifest["promptHash"], started=manifest["started"],
                            sources=manifest["sources"], scores=list(score(cases, rows)))
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
