#!/usr/bin/env python3
"""search --unit U --function F [--seconds 60] [--jobs 4]: tries small source edits until the function gives the code of the original.

It uses no model. It reads /work as it is and never changes it. It prints one JSON object: a patch that a person would accept,
or `"found": false` with the best try. Exit 0 is an answer, exit 2 is a wrong call.
"""
import argparse
import difflib
import itertools
import json
import os
import queue
import re
import signal
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import edits
import source

TOOLS = Path(os.environ.get("GC_TOOLS", "/opt/gc"))
WORK = Path("/work")
# The real check takes 1 to 3 seconds. That much of the time is kept for it.
CHECK_SECONDS = 4
DEEPEST = 5
# One edit of this cost is as good as it gets.
NATURAL = 1.2
# Above this, single edits that look natural add up to code that nobody would write.
TOO_FAR = 9
# A longer helper than this many bytes, or more of them, take the time of the function itself.
LONGEST_HELPER = 4000
MOST_HELPERS = 4
# So many tries wait for a compiler.
READY = 40


class Wrong(Exception):
    pass


class Bench:
    """One `measure` process, which owns one copy of the file."""

    def __init__(self, unit, function):
        self.process = subprocess.Popen([TOOLS / "measure", "--unit", unit, "--function", function], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        start = self.read()
        if "error" in start:
            raise Wrong(start["error"])
        self.source, self.file = start["source"], Path(start["file"])

    def read(self):
        line = self.process.stdout.readline()
        if not line:
            raise Wrong("measure stopped")
        return json.loads(line)

    def ask(self, what, data):
        self.file.write_bytes(data)
        self.process.stdin.write(what.encode() + b"\n")
        self.process.stdin.flush()
        return self.read()

    def close(self):
        self.process.stdin.close()
        self.process.wait()


def distance(m):
    """How far a try is from the original, as one number. 0 is a match."""
    if m["state"] in ("same", "stack only"):
        return 0
    if m["gap"]:
        return 20 + (2 if m["state"] == "order" else 4) * m["gap"] + 0.2 * min(m["differ"], 50)
    return 2 + 2 * m["moves"] + 0.2 * min(m["wrong"], 50) + 0.02 * min(m["differ"], 50)


class Node:
    """The code after some edits, with what the compiler made of it. `parts` holds the function and its helpers, in the order of the file."""

    def __init__(self, parts, chain, measured):
        self.parts, self.chain, self.measured = parts, chain, measured
        self.distance = distance(measured)
        self.cost = sum(e.cost for e in chain) + len(chain) - 1
        self.todo, self.rounds = None, 0


class Search:
    def __init__(self, unit, function, seconds, jobs):
        self.start = time.monotonic()
        self.end = self.start + seconds
        self.unit, self.function = unit, function
        with ThreadPoolExecutor(jobs) as pool:
            self.benches = list(pool.map(lambda _: Bench(unit, function), range(jobs)))
        self.free = queue.Queue()
        for bench in self.benches:
            self.free.put(bench)
        self.pool = ThreadPoolExecutor(jobs)
        self.done, self.running = queue.Queue(), 0
        self.tries, self.hits, self.seen = 0, [], set()
        # What each edit did to the first text: {label: distance}, None when it does not compile, inf when the code stays the same.
        self.effect = {}
        self.path = self.benches[0].source
        self.whole = (WORK / self.path).read_bytes()

    def left(self):
        return self.end - time.monotonic()

    def ask(self, what, data):
        bench = self.free.get()
        try:
            return bench.ask(what, data)
        finally:
            self.free.put(bench)

    def open(self):
        """Finds the function in its file, learns the types, and cuts the file down to what the function needs."""
        first = self.benches[0].ask("look", self.whole)
        if first.get("why"):
            raise Wrong(first["why"])
        if distance(first) == 0:
            raise Wrong(f"nothing to do: {self.function} is already the same, apart from the stack frame" if first["state"] != "same" else f"nothing to do: {self.function} is already the same")
        root = source.parse(source.mask(self.whole))
        target = source.find_function(root, self.function, first["all_lines"])
        if target is None:
            raise Wrong(f"no definition of {self.function} in {self.path}")
        used = source.helpers(root, target, first["pasted"])
        mine = sorted([target] + [d for d in used if d.end_byte - d.start_byte < LONGEST_HELPER][:MOST_HELPERS], key=lambda d: d.start_byte)
        self.target = mine.index(target)
        self.spans = [(d.start_byte, d.end_byte) for d in mine]
        self.names = [short_name(d) for d in mine]
        headers = source.headers(WORK) + [self.whole.decode("utf-8", "replace")]
        self.inlines = edits.Inlines(source.read_inlines(headers), source.read_params(headers))
        parts = tuple(self.whole[a:b] for a, b in self.spans)
        self.types = self.learn_types(parts)
        small = source.cut(self.whole, root, [target, *used])
        self.is_cut = all(list(self.pool.map(lambda b: b.ask("look", self.whole) and b.ask("cut", small)["same"], self.benches)))
        self.frame = self.split(small, parts) if self.is_cut else self.split(self.whole, parts)
        self.root = Node(parts, (), first)
        self.seen.add(first["code"])

    def split(self, data, parts):
        """What stands around the parts in the file."""
        out, at = [], 0
        for part in parts:
            place = data.index(part, at)
            out.append(data[at:place])
            at = place + len(part)
        return out + [data[at:]]

    def join(self, parts):
        return b"".join(x for pair in zip(self.frame, parts) for x in pair) + self.frame[-1]

    def learn_types(self, parts):
        """The type of every expression that an edit can name, for each part, from one compile with wrong code in it."""
        around, asked, places = self.split(self.whole, parts), [], []
        line = 1
        for before, part in zip(around, parts):
            f = edits.Function(part, {}, self.inlines)
            if f.body is None:
                raise Wrong(f"cannot read a function of {self.path}")
            code, lines = source.probe(part, edits.wanted_probes(f))
            line += before.count(b"\n")
            places.append({line + n: code for n, code in lines.items()})
            line += code.count(b"\n")
            asked.append(code)
        self.frame = around
        messages = self.ask("types", self.join(asked))["text"]
        return [source.read_probes(messages, lines) for lines in places]

    def submit(self, edit, data, parent):
        """Measures one try on the next free process. The answer comes through `self.done`."""
        def one():
            m = self.ask("try", self.join(data)) if self.left() > 0 else None
            self.done.put((edit, parent, m and (Node(data, parent.chain + (edit,), m) if m["state"] else None), m is None))
        self.running += 1
        self.pool.submit(one)

    def edits_in(self, parts):
        """Every (edit, new parts) of some code."""
        for i, part in enumerate(parts):
            f = edits.Function(part, self.types[i], self.inlines)
            for edit, new in edits.all_edits(f) if f.body else ():
                if i != self.target:
                    edit = edit._replace(cost=edit.cost + 0.5, label=f"{edit.label}, in `{self.names[i]}`", where=i)
                yield edit, parts[:i] + (new,) + parts[i + 1:]

    def edits_of(self, node):
        """What to try on a node, the most promising first."""
        starts = [self.whole[:a].count(b"\n") + 1 for a, _ in self.spans]
        near = set(node.measured["lines"])
        names = {x for x in node.measured["names"] if x != "this"}
        out = []
        for edit, parts in self.edits_in(node.parts):
            known = self.effect.get(edit.label, 0.0)
            if known is None:
                continue
            points = edit.cost
            if node.chain:
                points += 12 if known == float("inf") else 0 if known == 0.0 else min(max(known - self.root.distance, -8), 8)
            if near and near & {starts[edit.where] + node.parts[edit.where][: p[0]].count(b"\n") for p in edit.patches}:
                points -= 2
            if names and any(re.search(rf"\b{re.escape(x)}\b", edit.label) for x in names):
                points -= 2
            out.append((points, edit, parts))
        out.sort(key=lambda x: x[0])
        return [(edit, parts) for _, edit, parts in out]

    def run(self):
        """Tries every single edit, and then goes on from the best tries. Answers the matches, the most natural one first."""
        nodes = [self.root]
        self.best = self.root
        while self.left() > 0:
            # Work is ready before the compilers need it: to make the edits of a long function takes a while.
            while self.running < READY and nodes and self.left() > 0:
                # A node that already had a turn waits behind fresh ones that are a little worse.
                node = min(nodes, key=lambda n: n.distance + 1.5 * n.rounds + len(n.chain))
                if node.todo is None:
                    node.todo = self.edits_of(node)
                size = len(node.todo) if node is self.root else READY
                turn, node.todo = node.todo[:size], node.todo[size:]
                node.rounds += 1
                if not node.todo:
                    nodes.remove(node)
                for edit, data in turn:
                    if not self.hits or node.cost + edit.cost < min(h.cost for h in self.hits):
                        self.submit(edit, data, node)
                if node is self.root:
                    break
            if not self.running:
                break
            edit, parent, node, late = self.done.get()
            self.running -= 1
            if late:
                continue
            self.tries += 1
            if parent is self.root:
                self.effect[edit.label] = None if node is None else float("inf") if node.measured["code"] == self.root.measured["code"] else node.distance
            if node is None:
                continue
            if node.distance == 0:
                # A little more time for a more natural one, if there can be one.
                if not self.hits or node.cost <= NATURAL:
                    self.end = min(self.end, time.monotonic() + (0 if node.cost <= NATURAL else 3))
                self.hits.append(node)
            elif node.measured["code"] not in self.seen:
                self.seen.add(node.measured["code"])
                if node.distance < self.best.distance:
                    self.best = node
                if len(node.chain) < DEEPEST:
                    nodes.append(node)
        # The right stack frame is worth a little.
        def order(n):
            return n.cost + 0.5 * (n.measured["state"] != "same")
        return sorted((self.simplify(n) for n in sorted(self.hits, key=order)[:5]), key=order)

    def simplify(self, node):
        """Leaves out the edits that the match does not need: the smallest part of the chain that still matches."""
        for size in range(1, len(node.chain)):
            for part in itertools.combinations(node.chain, size):
                data = self.replay(part)
                if data is None:
                    continue
                m = self.ask("try", self.join(data))
                self.tries += 1
                if m["state"] in ("same", "stack only"):
                    return Node(data, part, m)
        return node

    def replay(self, chain):
        parts = self.root.parts
        for edit in chain:
            parts = next((new for e, new in self.edits_in(parts) if e.label == edit.label), None)
            if parts is None:
                return None
        return parts

    def close(self):
        self.pool.shutdown()
        for bench in self.benches:
            bench.close()


def short_name(definition):
    return re.sub(r"^.*?([\w~]+(?:::[\w~]+)*)\s*\(.*", r"\1", source.head(definition).decode("utf-8", "replace"), flags=re.S)


def tidy(whole, spans, before, after):
    """The file with the new code in the game's format, and without the empty lines that deleted statements leave."""
    out, at, ranges = b"", 0, []
    for (start, stop), old, new in zip(spans, before, after):
        out += whole[at:start]
        at = stop
        if new != old:
            new = b"\n".join(l.replace(source.GONE, b"") for l in new.split(b"\n") if not (source.GONE in l and not l.replace(source.GONE, b"").strip()))
            first = out.count(b"\n") + 1
            ranges.append(f"--lines={first}:{first + new.count(bytes([10]))}")
        out += new
    out += whole[at:]
    if not ranges:
        return whole
    made = subprocess.run(["clang-format", "--style=file", "--fallback-style=none", *ranges, "--assume-filename=x.cpp"], input=out, capture_output=True, cwd=WORK)
    return made.stdout if made.returncode == 0 else out


def make_edits(path, old, new):
    """The change as `{path, old, new}`, where each `old` is in the file exactly once."""
    a, b = old.splitlines(True), new.splitlines(True)
    out = []
    for i, j, k, l in [o[1:] for o in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes() if o[0] != "equal"]:
        up = down = 0
        while not a[i - up : j + down] or old.count("".join(a[i - up : j + down])) != 1:
            if i - up > 0:
                up += 1
            if j + down < len(a) and (up > down or i - up == 0):
                down += 1
        out.append([i - up, j + down, "".join(a[i - up : i] + b[k:l] + a[j : j + down])])
    joined = []
    for start, stop, text in out:
        if joined and start < joined[-1][1]:
            return [{"path": path, "old": "".join(a[out[0][0] : max(o[1] for o in out)]), "new": rebuild(a, b, out[0][0], max(o[1] for o in out))}]
        joined.append([start, stop, text])
    return [{"path": path, "old": "".join(a[i:j]), "new": text} for i, j, text in joined]


def rebuild(a, b, start, stop):
    return "".join(b[start : len(b) - (len(a) - stop)])


def make_patch(path, old, new):
    return "".join(l if l.endswith("\n") else l + "\n\\ No newline at end of file\n" for l in
                   difflib.unified_diff(old.splitlines(True), new.splitlines(True), f"a/{path}", f"b/{path}"))


def check(unit, function, path, new):
    """`gc check` on a second /work that shares all files with the first one and keeps its own changes in memory."""
    with tempfile.NamedTemporaryFile(suffix=".cpp") as f:
        f.write(new)
        f.flush()
        made = subprocess.run(["unshare", "--user", "--map-root-user", "--mount", "sh", HERE / "check.sh", f.name, path, TOOLS / "gc", unit, function], capture_output=True, text=True)
    try:
        return json.loads(made.stdout)
    except ValueError:
        return {"status": "error", "reasons": [(made.stderr or made.stdout)[-500:]]}


def search(unit, function, seconds, jobs, with_check):
    started = time.monotonic()
    s = Search(unit, function, seconds - (CHECK_SECONDS if with_check else 0), jobs)
    out = {"found": False, "unit": unit, "function": function, "source": s.path}
    try:
        s.open()
        out["before"] = {k: s.root.measured[k] for k in ("state", "gap", "moves", "differ")}
        hits = s.run()
        for node in hits[:3]:
            new = tidy(s.whole, s.spans, s.root.parts, node.parts)
            labels, patch = [e.label for e in node.chain], make_patch(s.path, s.whole.decode(), new.decode())
            reasons = [f"too many edits for one that a person would make: cost {node.cost:.1f}"] if node.cost > TOO_FAR else []
            if not reasons:
                m = s.ask("look", new)
                if m["state"] not in ("same", "stack only"):
                    reasons = ["the whole file does not match: " + (m["state"] or m["why"])]
            if not reasons and with_check:
                said = check(unit, function, s.path, new)
                if said["status"] != "passed":
                    reasons = said["reasons"] or [f"the real check says `{said['status']}`"]
            if reasons:
                out.setdefault("refused", []).append({"labels": labels, "reasons": reasons, "patch": patch})
                continue
            out.update(found=True, state=m["state"], labels=labels, cost=round(node.cost, 2), edits=make_edits(s.path, s.whole.decode(), new.decode()), patch=patch)
            break
        if not out["found"]:
            b = s.best
            new = tidy(s.whole, s.spans, s.root.parts, b.parts)
            out["best"] = {"labels": [e.label for e in b.chain], "distance": round(b.distance, 2), "from": round(s.root.distance, 2),
                           **{k: b.measured[k] for k in ("state", "gap", "moves", "differ")}, "patch": make_patch(s.path, s.whole.decode(), new.decode())}
        out.update(tries=s.tries, cut=s.is_cut)
    finally:
        s.close()
    out["ms"] = round((time.monotonic() - started) * 1000)
    return out


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--unit", required=True)
    p.add_argument("--function", required=True)
    p.add_argument("--seconds", type=float, default=60)
    p.add_argument("--jobs", type=int, default=min(4, os.cpu_count() or 1))
    p.add_argument("--no-check", action="store_true", help="leave out the real check. For measurements only")
    a = p.parse_args()
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
    try:
        print(json.dumps(search(a.unit, a.function, a.seconds, a.jobs, not a.no_check), ensure_ascii=False))
    except Wrong as e:
        print(json.dumps({"error": str(e)}, ensure_ascii=False))
        sys.exit(2)


if __name__ == "__main__":
    main()
