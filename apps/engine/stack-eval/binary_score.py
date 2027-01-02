"""Validate and score a standalone three-repeat binary replay without exporting private evidence."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import sys

from quality_score import touched_files


class InvalidReplay(ValueError):
    """Only fixed, public diagnostics may be raised here."""


def require(condition, message):
    if not condition:
        raise InvalidReplay(message)


DATA = Path(__file__).resolve().parent / "quality/binary"
MODEL = {"model": "claude-opus-5-6", "effort": "low"}
PROBES = {"read", "grep", "glob", "diff", "draft", "why", "impact"}
VOTES = ("accept", "reject")
SPLITS = ("tune", "held", "confirm")
EXTENDED_SPLITS = SPLITS + ("practice", "reserve")
CASE_SPLIT = {"confirm": "held", "practice": "tune", "reserve": "held"}
SCHEMA = {"type": "object", "additionalProperties": False, "required": ["accept", "why"],
          "properties": {"accept": {"type": "boolean"}, "why": {"type": "string"}}}
SOURCES = set("""
../agent.ts ../review.ts ../review-cli.ts ../pair.ts ../frame-parts.ts ../tools.ts
../inspection.ts ../mcp.ts ../facts.ts ../model.ts ../gateway.ts ../sandbox.ts
../measure/build.py ../measure/origin.ts prepare.py archive.py cli.ts inputs.ts
replay.ts quality.ts matrix.ts binary.ts
""".split())


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "duplicate JSON key")
    return result


def invalid_number(_):
    raise ValueError("invalid number")


def parse(data):
    return json.loads(data, object_pairs_hook=unique, parse_constant=invalid_number)


def read(path):
    return parse(path.read_bytes())


def same(a, b):
    # Python's ordinary equality treats true and 1 as the same value.
    return json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)


def digest(data):
    return sha256(data).hexdigest()


def valid_hash(value, size=64):
    return isinstance(value, str) and len(value) == size and re.fullmatch("[0-9a-f]+", value)


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def natural(value):
    return type(value) is int and value >= 0


def selection(path, split):
    data = path.read_bytes()
    cases = parse(data)
    require(isinstance(cases, list) and cases, "empty split")
    for c in cases:
        require(type(c["id"]) in (str, int) and re.fullmatch(r"[\w.-]+", str(c["id"]))
                and c["checked"] is True and c["label"] == 2 and c["split"] == CASE_SPLIT.get(split, split)
                and type(c["verified"]) is bool and "quality" not in c
                and all(nonempty(c[k]) for k in ("job", "unit", "symbol")), "invalid case")
    for key in ("id", "job"):
        require(len({str(c[key]) for c in cases}) == len(cases), "duplicate case or job")
    return cases, digest(data)


def metadata(folder, cases, cases_hash, arm, effort):
    pre = arm is None
    m = read(folder / "manifest.json")
    runtime = read(folder / "runtime.json")
    prompt = read(folder / "prompt.json")
    require(not (folder / "failure.json").exists() and same(m["selected"], cases)
            and m["casesHash"] == cases_hash and m["models"] == [dict(MODEL, effort=effort)]
            and m["mode"] == ("preflight" if pre else "inference")
            and natural(m["repeat"]) and m["repeat"] == (1 if pre else 3)
            and natural(m["parallel"]) and m["parallel"] > 0 and nonempty(m["started"])
            and valid_hash(m["image"]) and nonempty(m["bun"]), "invalid manifest")
    require(m["rubric"] in (("binary", "binary-base") if pre else
                            ("binary-base",) if arm == "base" else ("binary",))
            and nonempty(prompt) and digest(prompt.encode()) == m["promptHash"], "wrong rubric or prompt")
    require(set(m["sources"]) == SOURCES and all(valid_hash(h) for h in m["sources"].values()),
            "invalid source inventory")
    versions = runtime["versions"]
    require(isinstance(versions, list) and len(versions) == 1 and nonempty(versions[0]), "wrong runtime")
    archive = (folder / "archive.json").read_bytes()
    require(digest(archive) == runtime["archiveHash"], "archive changed")
    return m, runtime, parse(archive)["jobs"]


def identity_for(folder, case, job):
    identity = read(folder / "identity.json")
    check, report = job["check"], job["report"]
    require(all(case[k] == job[k] for k in ("job", "unit", "symbol"))
            and identity["id"] == case["id"] and identity["job"] == case["job"]
            and identity["events"] == job["events"] and job["events"]
            and nonempty(identity["parentReport"]) and identity["parent"] == check["commit"]
            and identity["factsRevision"] == report["revision"]
            and all(valid_hash(identity[k], 40) for k in ("parent", "factsRevision", "tree"))
            and valid_hash(identity["factsHash"])
            and identity["patchHash"] == job["patchHash"] == digest(check["patch"].encode()),
            "invalid case identity")
    for name, score in (("first", check["score_before"]), ("after", 100)):
        target = identity[name]
        require(target["function"] == case["symbol"] and target["unit"] == case["unit"]
                and target["source"] == job["source"] and target["score"] == score, "wrong staged target")
    return identity


def reader_patch(job):
    # review.ts annotates only these lines before hashing the reader input.
    lines = job["check"]["patch"].split("\n")
    for n, origin in job["report"].get("lineOrigins", []):
        if not 1 <= n <= len(lines):
            continue
        if origin == "people" and lines[n - 1].startswith("+"):
            lines[n - 1] += "  [people's own line]"
        elif origin != "people" and lines[n - 1].startswith("-"):
            lines[n - 1] += "  [a worker's line " + origin[:10] + "]"
    return "\n".join(lines)


def event(folder, kind):
    # The disabled engine journal also emits review-started, separate from the reader.
    matches = [p for p in folder.glob(f"*-{kind}.json") if p.name.partition("-")[2] == f"{kind}.json"]
    require(len(matches) == 1 and re.fullmatch(r"\d{4}-" + kind + r"\.json", matches[0].name),
            "missing or ambiguous reader event")
    return read(matches[0])


def vote(folder, result, version, model):
    raw = event(folder, "response")
    require(all(raw[k] == v for k, v in model.items()) and raw["version"] == version
            and natural(raw["calls"]) and 0 < raw["calls"] <= 50
            and isinstance(raw["inspections"], list) and len(raw["inspections"]) <= 40
            and all(i["tool"] in PROBES and isinstance(i["target"], str) for i in raw["inspections"])
            and all(natural(raw["usage"][k]) for k in ("input", "output", "cacheRead", "cacheWrite"))
            and nonempty(raw["text"]), "invalid response")
    answer = parse(raw["text"])
    require(isinstance(answer, dict) and set(answer) == {"accept", "why"}
            and type(answer["accept"]) is bool and nonempty(answer["why"])
            and not raw.keys() & answer.keys() and same(read(folder / "decision.json"), raw | answer)
            and result["accept"] is answer["accept"], "invalid or inconsistent vote")
    return "accept" if answer["accept"] else "reject"


def attempt(folder, case, n, m, result, patch, source, version):
    pre = m["mode"] == "preflight"
    key = dict(id=case["id"], job=case["job"], repeat=n, mode=m["mode"], start=result["start"])
    require(natural(key["start"]) and natural(result["ms"]) and same(read(folder / "started.json"), key)
            and same(result, read(folder / "result.json"))
            and same(result, dict(**key, ms=result["ms"], inputHash=result["inputHash"],
                                  status="preflight" if pre else "complete",
                                  **({} if pre else {"accept": result["accept"]}))), "incomplete result")
    data = (folder / "input.json").read_bytes().removesuffix(b"\n")
    value = parse(data)
    h = digest(data)
    require(not value.keys() & {"decision", "quality", "label", "verified", "review", "case", "split", "expected", "verdict"},
            "unexpected target in reader input")
    require(h == result["inputHash"] and value["patch"] == patch and value["source"] == source
            and value["function"] == case["symbol"] and same(read(folder / "schema.json"), SCHEMA),
            "wrong input or schema")
    started = event(folder, "started")
    model = m["models"][0]
    require(same(started, dict(**model, inputHash=h, at=started["at"])) and natural(started["at"])
            and not any(folder.glob("*-request-failure.json")), "invalid reader start or failed request")
    if pre:
        probes = read(folder / "probes.json")
        require(set(probes) == PROBES and all(valid_hash(v) for v in probes.values())
                and not any(folder.glob("*-response.json")) and not (folder / "decision.json").exists(),
                "invalid preflight evidence")
        return h, None
    return h, vote(folder, result, version, model)


def expected_sources(base, effort):
    # Archived replays pin the effort in two places outside the candidate.
    # Verify the precise edit against the original files used in preflight.
    expected = base["sources"].copy()
    del expected["binary.ts"]
    if effort == "medium":
        for name in ("cli.ts", "replay.ts"):
            source = Path(__file__).with_name(name).read_bytes()
            token = b'effort: "low"'
            require(source.count(token) == 1 and digest(source) == expected[name], "invalid effort source")
            expected[name] = digest(source.replace(token, b'effort: "medium"'))
    return expected


def run(root, split, arm=None, reference=None, *, effort="low"):
    require(effort == "low" or (effort == "medium" and reference is not None), "invalid effort")
    folder = root / f"{split}-{arm or 'preflight'}"
    cases, cases_hash = selection(DATA / f"{split}.json", split)
    m, runtime, jobs = metadata(folder, cases, cases_hash, arm, effort)
    if reference:
        base, env, inputs, _ = reference
        require(runtime == env and all(m[k] == base[k] for k in ("image", "bun"))
                and all(m["sources"][k] == h for k, h in expected_sources(base, effort).items()),
                "environment or sources changed")
        if m["rubric"] == base["rubric"] and m["sources"]["binary.ts"] == base["sources"]["binary.ts"]:
            require(m["promptHash"] == base["promptHash"], "prompt changed without source change")
    results = read(folder / "results.json")
    count = m["repeat"]
    require(isinstance(results, list) and len(results) == count * len(cases), "wrong result count")
    require({p.name for p in folder.glob("case-*")} == {f"case-{i + 1}" for i in range(len(cases))},
            "wrong case directories")
    rows, files = {}, set()
    for i, case in enumerate(cases):
        key = str(case["id"])
        directory = folder / f"case-{i + 1}"
        require({p.name for p in directory.glob("repeat-*")} == {f"repeat-{n + 1}" for n in range(count)},
                "wrong repeat directories")
        job = jobs[case["job"]]
        identity = identity_for(directory, case, job)
        paths = set(touched_files(job["check"]["patch"]))
        require(paths, "missing changed files")
        files.update(paths)
        patch = reader_patch(job)
        votes = []
        for n in range(1, count + 1):
            h, reading = attempt(directory / f"repeat-{n}", case, n, m, results[i * count + n - 1],
                                 patch, job["source"], runtime["versions"][0])
            if reference:
                require(h == inputs[key]["inputHash"] and same(identity, inputs[key]["identity"]),
                        "preflight identity or input changed")
                votes.append(reading)
        rows[key] = dict(identity=identity, inputHash=h, votes=votes)
    return m, runtime, rows, files


def metrics(items):
    total = correct = fa = fr = positives = 0
    for expected, actual in items:
        total += 1
        positives += expected == "accept"
        correct += expected == actual
        fa += expected == "reject" and actual == "accept"
        fr += expected == "accept" and actual == "reject"
    return dict(total=total, correct=correct, accuracy=correct / total if total else None,
                falseAccepts=fa, falseRejects=fr, expectedAccepts=positives, expectedRejects=total - positives,
                truePositiveRate=1 - fr / positives if positives else None,
                trueNegativeRate=1 - fa / (total - positives) if total > positives else None)


def summary(rows):
    pairs = [(r["decision"], r["votes"]) for r in rows.values()]
    return dict(cases=len(rows), **metrics((d, v) for d, votes in pairs for v in votes),
                perRepeat=[metrics((d, votes[i]) for d, votes in pairs) for i in range(3)],
                majority=metrics((d, max(VOTES, key=votes.count)) for d, votes in pairs),
                disagreements=sum(len(set(v)) > 1 for _, v in pairs),
                misses=[k for k, r in rows.items() if any(v != r["decision"] for v in r["votes"])],
                allMisses=[k for k, r in rows.items() if r["decision"] not in r["votes"]])


def evaluate(root, split, arm, labels, *, extended=False, effort="low"):
    splits = EXTENDED_SPLITS if extended else SPLITS
    require(split in splits and arm != "preflight"
            and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", arm), "invalid split or arm")
    pre = run(root, split)
    seen = {field: set() for field in ("id", "job")}
    units, files = {}, {}
    available = [name for name in splits if extended or name == split or (root / f"{name}-preflight").exists()]
    for name in available:
        current = pre if name == split else run(root, name)
        selected = current[0]["selected"]
        for field, values in seen.items():
            keys = {str(c[field]) for c in selected}
            require(keys.isdisjoint(values), "overlapping splits")
            values.update(keys)
        # Only practice can reuse the tuning group's units and changed files.
        group = "tune" if name == "practice" else name
        for case in selected:
            require(units.setdefault(case["unit"], group) == group, "overlapping splits")
        for path in current[3]:
            require(files.setdefault(path, group) == group, "overlapping changed files")
    both = "tune" in available and "held" in available
    m, runtime, rows, _ = run(root, split, arm, pre, effort=effort)
    targets = read(labels)
    cases = {}
    for key, row in rows.items():
        t = targets[key]
        require(t["decision"] in VOTES and type(t["verified"]) is bool and nonempty(t["form"])
                and re.fullmatch(r"[\w .+()-]+", t["form"]), "invalid label")
        hashes = {k: row["identity"][k] for k in ("parent", "tree", "patchHash", "factsHash", "factsRevision")}
        cases[key] = dict(decision=t["decision"], verified=t["verified"], form=t["form"],
                          votes=row["votes"], inputHash=row["inputHash"], **hashes)
        if "council" in t:
            council = t["council"]
            require(set(council) == {"fable", "astra", "neon"} and all(v in VOTES for v in council.values()),
                    "invalid council")
            require(t["verified"] or list(council.values()).count(t["decision"]) >= 2,
                    "unverified target contradicts majority")
            cases[key]["council"] = council

    def subset(predicate):
        return summary({k: r for k, r in cases.items() if predicate(r)})
    config = {k: m[k] for k in ("models", "image", "casesHash", "promptHash", "parallel", "repeat")}
    config.update(archiveHash=runtime["archiveHash"], binaryHash=m["sources"]["binary.ts"],
                  sourcesHash=digest(json.dumps(m["sources"], sort_keys=True).encode()))
    return dict(split=split, arm=arm, config=config, splitOverlapChecked=both, cases=cases,
                summary=summary(cases), byForm={f: subset(lambda r: r["form"] == f)
                                               for f in sorted({r["form"] for r in cases.values()})},
                verified=subset(lambda r: r["verified"]), provisional=subset(lambda r: not r["verified"]),
                council=subset(lambda r: "council" in r))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("--extended", action="store_true", help="require all five preflights and allow practice and reserve")
    parser.add_argument("--effort", default="low", choices=("low", "medium"))
    parser.add_argument("--split", choices=EXTENDED_SPLITS, required=True)
    parser.add_argument("--arm", required=True)
    parser.add_argument("--labels", type=Path, default=DATA / "labels.json")
    args = parser.parse_args()
    try:
        report = evaluate(args.root, args.split, args.arm, args.labels, extended=args.extended, effort=args.effort)
    except InvalidReplay as exc:
        sys.exit("Cannot score replay: " + str(exc))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, IndexError, RecursionError):
        # Never echo paths, JSON excerpts or untrusted keys.
        sys.exit("Cannot score replay: invalid or missing evidence")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
