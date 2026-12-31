"""Replay a SQLite backup into a new file. No workers or model calls."""
import argparse
import heapq
import json
from pathlib import Path
import sqlite3
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("source", type=Path)
parser.add_argument("output", type=Path)
parser.add_argument("--speed", type=float, default=20)
parser.add_argument("--places", type=int, help="reschedule jobs for a different pool size")
parser.add_argument("--builds", action="store_true", help="replay the matching .builds.sqlite on the original schedule")
parser.add_argument("--loop", action="store_true", help="repeat after 30 seconds at the end")
parser.add_argument("--pause-at", type=float, help="pause after this many recorded seconds")
args = parser.parse_args()
if args.speed <= 0 or (args.places is not None and args.places < 1):
    parser.error("Use positive speed and place count")
if args.builds and args.places is not None:
    parser.error("Cannot replay combined builds with rescheduled jobs")
src = sqlite3.connect(args.source.resolve().as_uri() + "?mode=ro", uri=True)
src.row_factory = sqlite3.Row
jobs = list(src.execute("SELECT * FROM job ORDER BY started,rowid"))
if not jobs:
    parser.error("Use a recording with jobs")
last = src.execute("SELECT max(at) FROM event").fetchone()[0]
output_builds = Path(str(args.output) + ".builds.sqlite")
if output_builds.exists():
    parser.error("Use a new output name without an existing build history")
if args.builds:
    source_builds = Path(str(args.source) + ".builds.sqlite")
    if not source_builds.is_file():
        parser.error("Missing the recording's .builds.sqlite history")
    history = sqlite3.connect(source_builds.resolve().as_uri() + "?mode=ro", uri=True)
    if history.execute("SELECT journal FROM build WHERE seq=1").fetchone() != (jobs[0]["id"],):
        parser.error("Use a build history from this recording")
args.output.touch(mode=0o600, exist_ok=False)
if args.builds:
    output_builds.touch(mode=0o600, exist_ok=False)
    backup = sqlite3.connect(output_builds)
    history.backup(backup)
    last_build = backup.execute("SELECT max(at) FROM build").fetchone()[0]
    backup.close()
    history.close()
db = sqlite3.connect(args.output)
db.execute("PRAGMA journal_mode=WAL")
for sql, in src.execute("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type DESC"):
    db.execute(sql)
db.execute("CREATE TABLE replay(clock INTEGER, finished INTEGER, generation INTEGER)")
start = jobs[0]["started"]
db.execute("INSERT INTO replay VALUES (?,0,1)", (start,))
db.commit()
slots = []
schedule = []
for job in jobs:
    if slots and (len(slots) == args.places if args.places else slots[0][0] <= job["started"]):
        free, place = heapq.heappop(slots)
    else:
        free, place = start, len(slots) + 1
    offset = free - job["started"] if args.places else 0
    heapq.heappush(slots, ((job["ended"] or last + 1) + offset, place))
    for seq, at in src.execute("SELECT rowid,at FROM event WHERE job=?", (job["id"],)):
        schedule.append((at + offset, seq, place, job, offset))

schedule.sort()
# The last worker can finish while its patch is still compiling.
end = max(schedule[-1][0], last_build) if args.builds else schedule[-1][0]
while True:
    began = time.monotonic()
    waiting = len(jobs)
    index = 0
    while True:
        clock = min(end, start + int((time.monotonic() - began) * 1000 * args.speed))
        if args.pause_at is not None:
            clock = min(clock, start + int(args.pause_at * 1000))
        with db:
            db.execute("UPDATE replay SET clock=?", (clock,))
            while index < len(schedule) and schedule[index][0] <= clock:
                at, seq, place, job, offset = schedule[index]
                index += 1
                key, _, kind, data, tokens = src.execute("SELECT * FROM event WHERE rowid=?", (seq,)).fetchone()
                if kind == "start":
                    waiting -= 1
                    db.execute("INSERT INTO job VALUES (?,?,?,?,NULL,'running',NULL,?)",
                               (key, job["symbol"], job["source"], at, job["owner"]))
                    data = json.dumps(dict(json.loads(data), place=place, places=len(slots), waiting=waiting))
                elif kind == "closed":
                    db.execute("UPDATE job SET ended=?,status=?,result=? WHERE id=?", (at, job["status"], job["result"], key))
                elif kind == "test":
                    test = list(src.execute("SELECT * FROM test WHERE id=?", (json.loads(data)["id"],)).fetchone())
                    test[2] += offset
                    db.execute("INSERT INTO test VALUES (?,?,?,?,?,?,?,?,?,?)", test)
                elif kind == "saved":
                    entry = json.loads(data)
                    table = entry["id"].rsplit("-", 1)[0]
                    if table in ("lesson", "fact", "link", "follow_up"):
                        db.execute(f"INSERT INTO {table} VALUES (?,?,?)", (key, at, json.dumps(entry["data"])))
                db.execute("INSERT INTO event VALUES (?,?,?,?,?)", (key, at, kind, data, tokens))
        if clock >= end:
            break
        if args.pause_at is not None and clock >= start + int(args.pause_at * 1000):
            input("Paused. Press Enter to continue.")
            args.pause_at = None
            began = time.monotonic() - (clock - start) / (args.speed * 1000)
        time.sleep(0.1)
    with db:
        db.execute("UPDATE replay SET finished=1")
    if not args.loop:
        break
    time.sleep(30)
    # Only the new, exclusively created replay file is ever writable.
    with db:
        for table in ("event", "test", "fact", "lesson", "link", "follow_up", "job"):
            db.execute(f"DELETE FROM {table}")
        db.execute("UPDATE replay SET clock=?,finished=0,generation=generation+1", (start,))
