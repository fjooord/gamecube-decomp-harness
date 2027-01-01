"""Build bounded pages once from a clean people checkout. No live worker edits or journal data."""
from collections import defaultdict
from hashlib import sha256
import json
from multiprocessing import Pool
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile

import like

# Original calls are facts about the target. Inlining is an observation about the
# pinned source build and never evidence that the original used the same form.
def direct_calls(body):
    words, relocations = body
    return {(name, binding) for i, ((name, binding), addend) in relocations.items()
            if isinstance(name, str) and not addend and i < len(words)
            and words[i] & 0xfc000003 == 0x48000001}  # bl, relative, with link


def observations(notes):
    calls = []
    for line in notes:
        fields = line.split()
        if line.startswith("H ") and fields[4] in ("pasted", "not-inline"):
            calls.append((fields[5], int(fields[1]), int(fields[2]), fields[4] == "pasted"))
        elif line.startswith("E "):
            yield fields[2], calls
            calls = []


def site(lines, word, line):
    """No line is better than a guessed line from a nested/header expansion."""
    if not 0 < line <= len(lines) or not word:
        return None
    code = lines[line - 1].strip()
    if re.search(r"(?<!\w)" + re.escape(word) + r"\s*\(", code):
        return {"line": line, "code": code[:160]}


def scan(job):
    unit, target, base, path = job
    bodies, bindings = like.functions_of(target, call_graph=True)
    calls = {name: direct_calls(body) for name, body in bodies.items() if bindings[name] is not None}
    if not base or not path:
        return unit, bindings, calls, {}, {}
    inline, sites = defaultdict(dict), {}
    with tempfile.TemporaryDirectory() as tmp:
        notes = Path(tmp) / "notes"
        if not like.record(base, tmp, notes):
            return unit, bindings, calls, {}, {}
        text = (like.PEOPLE / path).read_text(errors="replace")
        lines, local = text.splitlines(), {}
        with notes.open(errors="replace") as stream:
            for caller, uses in observations(stream):
                # An E record with no inline events differs from an absent caller.
                seen = inline[caller]
                for name, line, depth, pasted in uses:
                    here = site(lines, like.source_name(name)[0], line) if not depth else None
                    if not pasted:
                        if here:
                            sites.setdefault((caller, name), here)
                        continue
                    if name not in local:
                        local[name] = path if like.body_line(text, name) else ""
                    key = (name, local[name])
                    # A nested inline only has the location of the enclosing call.
                    old = seen.get(key)
                    if old is None or depth < old["depth"] or (depth == 0 and here):
                        seen[key] = {"depth": depth, **(here or {})}
    return unit, bindings, calls, dict(inline), sites


def pages(functions, results, excluded):
    names, incoming, outgoing = defaultdict(list), defaultdict(set), defaultdict(set)
    inlines, users, sites = {}, defaultdict(set), {}
    results = list(results)
    for unit, bindings, *_ in results:
        for name, binding in bindings.items():
            if binding != 0:  # Only an exported definition can resolve a non-local reference.
                names[name].append((unit, name) if binding in (1, 2) else None)
    for unit, bindings, calls, pasted, lines in results:
        for name, targets in calls.items():
            source = unit, name
            if source not in functions:
                continue
            for target, binding in targets:
                if binding == 0:
                    dest = (unit, target) if bindings.get(target) == 0 else None
                else:
                    dest = names[target][0] if len(names[target]) == 1 else None
                if dest in functions and dest != source:
                    incoming[dest].add(source)
                    outgoing[source].add(dest)
                    if (name, target) in lines:
                        sites[source, dest] = lines[name, target]
        for caller, uses in pasted.items():
            key = unit, caller
            if key not in functions:
                continue
            inlines[key] = {}
            for body, site_info in uses.items():
                if like.source_name(body[0]) in excluded:
                    continue
                inlines[key][body] = site_info
                if functions[key]["matched"]:
                    users[body].add(key)

    def peer(key):
        return {"unit": key[0], "symbol": key[1], **functions[key]}

    for key in sorted(functions):
        def ranked(p):
            return not functions[p]["matched"], p[0] != key[0], len(incoming[p]), p

        def edge(p, source, dest):
            row = peer(p)
            if (source, dest) in sites:
                row["callSite"] = {"file": functions[source]["file"], **sites[source, dest]}
            return row

        def examples(body):
            seen = {key[1]}
            for p in sorted(users[body], key=ranked):
                if p[1] not in seen:
                    seen.add(p[1])
                    yield {**peer(p), **inlines[p][body]}
                    if len(seen) == 3:
                        break

        shared = []
        for body, own in sorted(inlines.get(key, {}).items(), key=lambda pair: (len(users[pair[0]]), pair[1]["depth"], pair[0])):
            if not users[body]:
                continue
            others = list(examples(body))
            if others:
                shared.append({"inline": body[0], "here": own, "examples": others})
                if len(shared) == 3:
                    break
        before, after = incoming[key], outgoing[key]
        page = {"target": peer(key), "callerCount": len(before), "calleeCount": len(after),
                "callers": [edge(p, p, key) for p in sorted(before, key=ranked)[:4]],
                "callees": [edge(p, key, p) for p in sorted(after, key=ranked)[:4]],
                "recorded": key in inlines, "sharedInlines": shared}
        # Trim whole examples, never part of a symbol or JSON string.
        while len(json.dumps(page, ensure_ascii=False)) > 6000:
            groups = [page[k] for k in ("callers", "callees", "sharedInlines")]
            if not any(groups):
                raise ValueError(f"Target exceeds related page budget: {key}")
            max(groups, key=lambda g: len(json.dumps(g))).pop()
            page["truncated"] = True
        yield key[0], key[1], json.dumps(page, ensure_ascii=False, separators=(",", ":"))


def build(out):
    like.made_by_people()
    revision = (like.PEOPLE / "revision").read_text().strip()
    report = (like.PEOPLE / "report.json").read_bytes()
    if (revision != (like.BASE / "revision").read_text().strip()
            or revision != subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
            or report != (like.BASE / "report.json").read_bytes()
            or subprocess.check_output(["git", "status", "--porcelain", "--", "src", "libs", "include"])):
        sys.exit("Use the clean prepared game at the people revision.")
    by_unit = {u["name"]: u for u in json.loads((like.BASE / "objdiff.json").read_text())["units"]}
    functions, jobs = {}, []
    for unit in json.loads(report)["units"]:
        name = unit["name"]
        u = by_unit[name]
        path = u.get("metadata", {}).get("source_path")
        if not u.get("target_path"):
            continue
        if not path or not (like.PEOPLE / path).is_file():
            jobs.append((name, u["target_path"], None, None))
            continue
        jobs.append((name, u["target_path"], u.get("base_path"), path))
        for f in unit.get("functions", []):
            functions[name, f["name"]] = {"file": path, "matched": f.get("fuzzy_match_percent") == 100}
    excluded = like.refuted(like.TIPS.read_text(errors="replace")) if like.TIPS.exists() else set()
    with Pool(4) as pool, sqlite3.connect(out) as db:
        db.executescript("""CREATE TABLE meta(version INTEGER, revision TEXT, report TEXT);
            CREATE TABLE related(unit TEXT, symbol TEXT, page TEXT, PRIMARY KEY(unit,symbol)) WITHOUT ROWID;""")
        db.execute("INSERT INTO meta VALUES(1,?,?)", (revision, sha256(report).hexdigest()))
        db.executemany("INSERT INTO related VALUES(?,?,?)", pages(functions, pool.imap(scan, jobs), excluded))
        n, callers, shared = db.execute("""SELECT count(*), sum(json_array_length(page,'$.callers')>0),
            sum(json_array_length(page,'$.sharedInlines')>0) FROM related""").fetchone()
        if not callers or not shared:
            sys.exit("Missing direct calls or inline examples. Check the game and compiler.")
        print(f"related: {n} functions, {callers} with callers, {shared} with shared inline examples at {revision}")


if __name__ == "__main__":
    build(sys.argv[1])
