"""Read a single snapshot. Only review inputs and identity evidence cross this boundary."""
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import sys


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def require(ok, message):
    if not ok:
        raise ValueError(message)


def history(db):
    # Only this generation contributed to RunChanges. Never send the journal,
    # integration records or later versions into the reader container.
    switch, base = db.execute("""
        SELECT rowid,data->'$.base.result' FROM event WHERE kind='switch' ORDER BY rowid DESC LIMIT 1
    """).fetchone()
    rows = []
    for rowid, job, raw in db.execute("""
        SELECT rowid,job,data FROM event INDEXED BY lead_detail
        WHERE kind IN ('check','review','integration') AND kind='integration' AND rowid>? ORDER BY rowid
    """, (switch,)):
        event = json.loads(raw)
        result = event["result"]
        if not result.get("revision"):
            continue
        patch, = db.execute("SELECT result->>'$.check.patch' FROM job WHERE id=?", (job,)).fetchone()
        require(job == event["job"] and patch and digest(patch) == event["hash"],
                f"history patch mismatch at event {rowid}")
        rows.append(dict(rowid=rowid, result=result,
                         files=re.findall(r"^\+\+\+ b/(.+)$", patch, re.M)))
    return dict(base=json.loads(base), rows=rows)


def extract(db, job):
    identity = db.execute("""
        SELECT symbol,source,result->>'$.check.patch',result->>'$.check.commit'
        FROM job WHERE id=? AND ended IS NOT NULL
    """, (job,)).fetchone()
    require(identity, "missing or unfinished job")
    symbol, source, saved_patch, saved_commit = identity
    # Review is an identity join only. Do not select either answer, an audit
    # decision, the worker transcript, a lead note, or a later integration.
    events = [(rowid, at, kind, json.loads(data)) for rowid, at, kind, data in db.execute("""
        SELECT rowid,at,kind,CASE kind
          WHEN 'review' THEN json_object('function',data->>'$.function','patch',data->>'$.patch','commit',data->>'$.commit')
          WHEN 'start' THEN json_object('unit',data->>'$.unit','symbol',data->>'$.symbol',
              'source',data->>'$.source','commit',data->>'$.commit')
          ELSE data END
        FROM event WHERE job=? AND kind IN ('start','version','initial','check','facts','review','closed')
        ORDER BY rowid
    """, (job,))]
    require(events and events[0][2] == "start" and events[-1][2] == "closed", "missing start or close")
    start = events[0][3]
    require(symbol == start["symbol"] and source == start["source"], "job/start mismatch")
    reviews = [i for i, (_, _, kind, r) in enumerate(events) if kind == "review" and
               (not saved_patch or (r["patch"], r["commit"]) == (saved_patch, saved_commit))]
    require(reviews, "no archived review matching the saved patch and parent")
    end = reviews[-1]
    review = events[end][3]
    index = max(i for i in range(end) if events[i][2] == "check")
    check_id, checked_at, _, check = events[index]
    parent = check.get("commit")
    require(parent and re.fullmatch("[a-f0-9]{40}", parent), "missing check parent")
    require(check["status"] == "passed" and check["score_after"] == 100 and check["patch"] and
            not any(check.get(k) for k in ("allow", "takeout", "repair", "code_right", "code_gain")),
            "requires a passed exact check without overrides")
    require(check.get("parts_measured") is True and isinstance(check.get("frame_parts"), list),
            "missing frame measurement")
    require((symbol, parent, check["patch"]) == (review["function"], review["commit"], review["patch"]),
            "review/check mismatch")
    version = next(d for _, _, k, d in reversed(events[:index]) if k in ("start", "version"))
    initial = next(d for _, _, k, d in reversed(events[:index]) if k in ("initial", "version"))
    require(version["commit"] == parent and initial["score"] == check["score_before"], "version/check mismatch")
    facts = [(r, t, d) for r, t, k, d in events[index + 1:end] if k == "facts" and not d.get("incomplete")]
    require(len(facts) == 1, "expected one complete facts event between check and review")
    facts_id, measured_at, event = facts[0]
    report = event["report"]
    require(event["commit"] == parent and (report["job"], report["source"], report["symbol"]) == (job, source, symbol)
            and report["scoreBefore"] == check["score_before"] and report["scoreAfter"] == check["score_after"],
            "facts identity or score mismatch")
    # As in Journal.exactTests, limited to tests that already existed at check time.
    tests = [row[0] for row in db.execute("""
        SELECT patch FROM test WHERE job=? AND at<=? AND score=100 AND length(patch)>0
          AND result->>'$.commit'=? AND result->>'$.decided_by'='real'
        GROUP BY patch ORDER BY max(rowid) DESC
    """, (job, checked_at, parent))]
    require(not re.search(r"\b(verdict|judges?|audit|reviewers?|approved|PR\s*#?\d+)\b",
                          check["reason"] + " " + check.get("support", ""), re.I),
            "claim or support needs a blindness check")
    fields = ("commit", "reason", "support", "parts_measured", "frame_parts", "parts", "status", "reasons",
              "warnings", "evidence", "falls", "score_before", "score_after", "patch", "better", "worse",
              "sizes", "values", "map_errors", "files", "source_review")
    return dict(job=job, unit=start["unit"], symbol=symbol, source=source,
                check={key: check[key] for key in fields if key in check}, report=report, tests=tests,
                checkedAt=checked_at, measuredAt=measured_at, patchHash=digest(check["patch"]),
                events=dict(start=events[0][0], check=check_id, facts=facts_id, review=events[end][0]))


def main():
    db = sqlite3.connect(Path(sys.argv[1]).resolve(strict=True).as_uri() + "?mode=ro", uri=True)
    db.execute("PRAGMA query_only=ON")
    db.execute("BEGIN")
    snapshots = {}
    for job in json.load(sys.stdin):
        try:
            snapshots[job] = extract(db, job)
        except (ValueError, TypeError, KeyError, StopIteration) as error:
            snapshots[job] = {"error": str(error) or "missing version or initial score"}
    print(json.dumps(dict(history=history(db), jobs=snapshots), ensure_ascii=False))


if __name__ == "__main__":
    main()
