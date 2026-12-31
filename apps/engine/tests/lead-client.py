"""Drive the actual stdio server, locally or via ssh, using a scripted journal only."""
import json
import statistics
import subprocess
import sys
import time


class Lead:
    def __init__(self, command):
        self.proc = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.seq = 0
        self.request("initialize", dict(protocolVersion="2025-06-18", capabilities={},
                                        clientInfo=dict(name="proof", version="1")))
        self.send(dict(method="notifications/initialized"))
        self.names = [tool["name"] for tool in self.request("tools/list", {})["tools"]]

    def send(self, data):
        print(json.dumps(dict(jsonrpc="2.0", **data)), file=self.proc.stdin, flush=True)

    def request(self, method, params):
        self.seq += 1
        self.send(dict(id=self.seq, method=method, params=params))
        reply = json.loads(self.proc.stdout.readline())
        assert reply["id"] == self.seq, reply
        return reply["result"]

    def call(self, name, **args):
        result = self.request("tools/call", dict(name=name, arguments=args))
        text = result["content"][0]["text"]
        if result.get("isError"):
            raise ValueError(text)
        return json.loads(text)

    def close(self):
        self.proc.stdin.close()
        assert self.proc.wait(timeout=10) == 0
        self.proc.stdout.close()


def run(lead):
    s = lead.call("status")
    assert s["online"] and s["workers"] == 64 and s["game"]["total"] == 310
    start = time.monotonic()
    count = peak = 0
    while count < 300:
        n = min(96 if not count else 48, 300 - count)
        result = lead.call("add_targets", filter=dict(tried="never", min=90), count=n)
        assert result["added"] == n, result
        count += n
        print(round(time.monotonic()-start, 2), "added", n, "total", count, flush=True)
        if count < 300:
            wake = lead.call("wait", low=20, minutes=2, cursor=s["cursor"])
            assert wake["reason"] == "low", wake
            s = lead.call("status")
            peak = max(peak, s["busy"])
    while time.monotonic()-start < 600:
        s = lead.call("status")
        if not s["waiting"] and not s["busy"] and sum(r["jobs"] for r in s["lastHour"]["results"]) == 300:
            print(round(time.monotonic()-start, 2), "peak sampled", peak, s["lastHour"], flush=True)
            assert s["lastHour"]["results"] == [dict(status="nothing", jobs=300)]
            return
        time.sleep(0.5)
    raise TimeoutError("300 workers did not finish")


def bench(lead):
    # Use an offline copy. An old running job has no queue row. stop_job
    # must refuse that request without signalling its recorded PID.
    s = lead.call("status")
    assert not s["online"]
    print(s["game"], s["busy"], "busy")
    samples = {name: [] for name in lead.names}
    for _ in range(10):
        def timed(name, **args):
            start = time.perf_counter()
            try:
                return lead.call(name, **args)
            finally:
                samples[name].append(1000 * (time.perf_counter()-start))
        timed("status")
        row = timed("open_targets", filter=dict(tried="never"))["targets"][0]
        names = [dict(unit=row["unit"], symbol=row["symbol"])]
        assert timed("add_targets", names=names)["added"] == 1
        assert timed("remove_targets", names=names)["removed"] == 1
        timed("set_workers", workers=0)
        try:
            timed("stop_job", id=s["running"][0]["id"])
        except ValueError as error:
            assert "active queue job" in str(error)
        timed("job", id=s["latest"][0]["id"])
        timed("follow_ups", limit=5)
        assert timed("wait", low=0)["reason"] == "low"
    for name, times in samples.items():
        print(name, "median ms", round(statistics.median(times), 2), "max", round(max(times), 2))


def integration(path, per_file=1):
    import concurrent.futures
    import os
    import sqlite3
    from pathlib import Path

    assert not Path(path).exists() and os.environ["ENGINE_IMAGE"].split(":", 1)[0] == "lead-queue-test"
    cli = ["bun", "apps/engine/cli.ts"]
    command = cli + ["lead", "--db", path]

    def engine(*args):
        return subprocess.Popen(cli + ["run", "--db", path, "--fake", "apps/engine/tests/nothing.json", *args])

    def until(predicate):
        limit = time.monotonic() + 180
        while time.monotonic() < limit:
            if predicate():
                return
            time.sleep(0.05)
        raise TimeoutError("engine did not reach expected state")

    def scalar(sql):
        try:
            return db.execute(sql).fetchone()[0]
        except sqlite3.OperationalError as error:
            if "no such table" not in str(error):
                raise

    proc = engine("--workers", "0")
    leads = []
    try:
        until(lambda: Path(path).exists())
        db = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        until(lambda: scalar("SELECT owner FROM lead_settings"))
        for _ in range(2):
            leads.append(Lead(command))
        a, b = leads
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            futures = [pool.submit(lead.call, "add_targets", filter={"tried": "never", "min": 90}, count=5)
                       for lead in leads]
            assert [f.result()["added"] for f in futures] == [5, 5]
        assert scalar("SELECT count(distinct symbol) FROM lead_target") == 10
        assert a.call("status")["busy"] == 0
        assert a.call("status")["per_file"] == 1
        a.call("set_workers", workers=2, per_file=per_file)
        until(lambda: scalar("SELECT count(*) FROM job WHERE ended IS NULL") == 2)
        b.call("set_workers", workers=4)
        until(lambda: scalar("SELECT count(*) FROM job WHERE ended IS NULL") == 4)
        b.call("set_workers", workers=1)
        a.call("add_targets", names=[f"sibling{n}" for n in range(10)],
               note="Check the smaller loop after register allocation.", budget_minutes=2)
        a.call("set_workers", workers=0)
        stopped = b.call("status")["running"][0]["id"]
        a.call("stop_job", id=stopped)
        until(lambda: scalar("SELECT count(*) FROM job WHERE ended IS NULL") == 0)
        s = a.call("status")
        assert s["waiting"] >= 15 and not s["busy"], s
        assert a.call("job", id=stopped)["status"] == "interrupted"
        print("two leads, 0 -> 2 -> 4 -> 1 -> 0, add while running, stop and drain passed", flush=True)
        a.call("set_workers", workers=1)
        until(lambda: scalar("SELECT count(*) FROM event e JOIN job j ON j.id=e.job WHERE j.ended IS NULL AND kind='initial'"))
        proc.kill()
        proc.wait()
        proc = engine()
        until(lambda: scalar("SELECT count(*) FROM job WHERE status='interrupted'") == 2)
        assert a.call("status")["workers"] == 1
        assert b.call("status")["per_file"] == per_file
        until(lambda: scalar("SELECT count(*) FROM job WHERE status='nothing' AND started>(SELECT max(started) FROM job WHERE status='interrupted')"))
        b.call("set_workers", workers=4)
        until(lambda: scalar("SELECT count(*) FROM lead_target WHERE state='done'") == 20)
        assert scalar("SELECT count(*) FROM job WHERE status='nothing'") == 19
        assert scalar("SELECT count(*) FROM job") == 21
        peak = scalar("""SELECT max(n) FROM (SELECT count(*) n FROM job a JOIN job b
                         ON a.source=b.source AND b.started<=a.started AND b.ended>a.started GROUP BY a.id)""")
        assert peak == per_file, (peak, per_file)
        assert scalar("""SELECT count(*) FROM job a JOIN job b ON a.source=b.source AND a.symbol=b.symbol
                         AND a.rowid<b.rowid WHERE a.ended>b.started""") == 0
        assert scalar("SELECT count(*) FROM event WHERE kind='message' AND data LIKE '%leadNote%'") >= 10
        assert scalar("SELECT count(*) FROM event WHERE kind='start' AND json_extract(data,'$.budget_minutes')=2") == 10
        assert scalar("SELECT count(*) FROM event WHERE kind='start' AND (data->>'$.place' > data->>'$.places' OR data->>'$.waiting'<0)") == 0
        assert scalar("PRAGMA integrity_check") == "ok"
        print("SIGKILL, resume, viewer slots, notes, budgets and integrity passed, peak per file", peak, flush=True)
    finally:
        for lead in leads:
            lead.close()
        proc.terminate()
        proc.wait(timeout=90)


if __name__ == "__main__":
    if sys.argv[1] == "integration":
        integration(sys.argv[2], int(sys.argv[3]) if len(sys.argv) > 3 else 1)
        sys.exit(0)
    client = Lead(sys.argv[2:])
    try:
        {"run": run, "bench": bench}[sys.argv[1]](client)
    finally:
        client.close()
