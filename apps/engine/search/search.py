#!/usr/bin/env python3
"""search --unit U --function F [--seconds 24] [--cores 1]: tries small source edits until the function gives the code of the original.

It uses no model. It reads /work as it is and never changes it. It prints one JSON object with a `status`: `matched` has a patch that
a person would accept, the others have the best try as a hint. Exit 0 is an answer, exit 2 is a wrong call.
"""
import argparse
import contextlib
import ctypes
import difflib
import itertools
import json
import os
import queue
import random
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

STARTED = time.monotonic()
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import edits
import source

TOOLS = Path(os.environ.get("GC_TOOLS", "/opt/gc"))
WORK = Path(os.environ.get("GC_WORK", "/work"))
# So much of the time is kept back, but never more than half of it: a quarter of this to leave out needless edits, half for the
# real check, a quarter for the answer. The check takes 1 to 1.5 s, and the patch of the longest file 0.7 s.
KEPT_SECONDS = 4
UNCHECKED = "the real check did not finish"
DEEPEST = 5
# One edit of this cost is as good as it gets.
NATURAL = 1.2
# Above this, single edits that look natural add up to code that nobody would write.
TOO_FAR = 9
# So many single edits that helped go into the answer.
MOST_ALONE = 8
# A longer helper than this many bytes, or more of them, take the time of the function itself.
LONGEST_HELPER = 4000
MOST_HELPERS = 4
# So many tries wait for each compiler.
READY = 10


class Wrong(Exception):
    """The call is wrong."""


class Cannot(Exception):
    """The call is right, but there is nothing to search or the source cannot be read."""


class Over(BaseException):
    """The time is over, or SIGTERM cancelled the call."""


class Clock:
    """The one deadline of the call. The main thread gets `Over` when it comes, whatever it does or waits for, and has a last moment for the answer."""

    def __init__(self, seconds, with_check):
        kept = min(KEPT_SECONDS if with_check else KEPT_SECONDS / 2, seconds / 2)
        self.end, self.last = STARTED + seconds, kept / 4
        self.search_end, self.check_start = self.end - kept, self.end - 3 * self.last
        self.why, self.done = None, False

    def start(self):
        for number in (signal.SIGALRM, signal.SIGTERM):
            signal.signal(number, self.ring)
        self.wake(self.end - self.last)

    def wake(self, at):
        signal.setitimer(signal.ITIMER_REAL, max(at - time.monotonic(), 0.001))

    def ring(self, number, _):
        cancelled = number == signal.SIGTERM
        if self.done or cancelled and self.why:
            return
        self.why = self.why or ("cancelled" if cancelled else "time")
        self.end = min(self.end, time.monotonic() + self.last)
        self.wake(self.end)
        raise Over

    def stop(self):
        self.done = True
        signal.setitimer(signal.ITIMER_REAL, 0)


def end_children():
    """Kills all that this command started, the children of children too: `main` makes them ours when their parent ends."""
    while True:
        parents = {}
        for stat in Path("/proc").glob("[0-9]*/stat"):
            with contextlib.suppress(OSError):
                parents[int(stat.parent.name)] = int(stat.read_text().rpartition(")")[2].split()[1])
        mine, new = set(), {os.getpid()}
        while new:
            new = {pid for pid, parent in parents.items() if parent in new}
            mine |= new
        if not mine:
            return
        for pid in mine:
            with contextlib.suppress(OSError):
                os.kill(pid, signal.SIGKILL)
        with contextlib.suppress(ChildProcessError):
            os.waitpid(-1, 0)


class Bench:
    """One `measure` process, which owns one copy of the file."""

    def __init__(self, unit, function):
        self.process = subprocess.Popen([TOOLS / "measure", "--unit", unit, "--function", function], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def open(self):
        start = self.read()
        if "error" in start:
            raise (Wrong if start["wrong_call"] else Cannot)(start["error"])
        self.source, self.file = start["source"], Path(start["file"])

    def read(self):
        line = self.process.stdout.readline()
        if not line:
            raise Cannot("the compile of the file stopped")
        return json.loads(line)

    def ask(self, what, data):
        self.file.write_bytes(data)
        self.process.stdin.write(what.encode() + b"\n")
        self.process.stdin.flush()
        return self.read()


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
    def __init__(self, unit, function, clock, cores):
        self.clock, self.end, self.check_start = clock, clock.search_end, clock.check_start
        self.unit, self.function = unit, function
        self.root = self.best = None
        self.benches = [Bench(unit, function) for _ in range(cores)]
        for bench in self.benches:
            bench.open()
        self.free = queue.Queue()
        for bench in self.benches:
            self.free.put(bench)
        self.pool = ThreadPoolExecutor(cores)
        self.done, self.running, self.ready = queue.Queue(), 0, READY * cores
        self.alone = []  # what each single edit gave that brought the code nearer
        self.tries, self.hits, self.seen = 0, [], set()
        self.made = []  # every try that compiled, also one that nobody has read from `done` yet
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
            raise Cannot(first["why"])
        if distance(first) == 0:
            raise Cannot(f"nothing to do: {self.function} is already the same, apart from the stack frame" if first["state"] != "same" else f"nothing to do: {self.function} is already the same")
        root = source.parse(source.mask(self.whole))
        target = source.find_function(root, self.function, first["all_lines"])
        if target is None:
            raise Cannot(f"no definition of {self.function} in {self.path}")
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
        self.best = self.root = Node(parts, (), first)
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
                raise Cannot(f"cannot read a function of {self.path}")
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
            node = m and (Node(data, parent.chain + (edit,), m) if m["state"] else None)
            if node:
                self.made.append(node)
            self.done.put((edit, parent, node, m is None))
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
        while self.left() > 0:
            # Work is ready before the compilers need it: to make the edits of a long function takes a while.
            while self.running < self.ready and nodes and self.left() > 0:
                # A node that already had a turn waits behind fresh ones that are a little worse.
                node = min(nodes, key=lambda n: n.distance + 1.5 * n.rounds + len(n.chain))
                if node.todo is None:
                    node.todo = self.edits_of(node)
                size = len(node.todo) if node is self.root else self.ready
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
            if parent is self.root and 0 < node.distance < self.root.distance:
                self.alone.append(node)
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
                if time.monotonic() > self.check_start:
                    return node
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
    """The change as `{path, old, new}`, where each `old` is in the file exactly once when its turn comes."""
    a, b = old.splitlines(True), new.splitlines(True)
    parts = [o[1:] for o in difflib.SequenceMatcher(None, a, b, autojunk=False).get_opcodes() if o[0] != "equal"]

    def edit(i, j, k, l):
        # Lines around the change make it the only place of its kind.
        up = down = 0
        while not a[i - up : j + down] or old.count("".join(a[i - up : j + down])) != 1:
            up, down = min(up + 1, i), min(down + 1, len(a) - j)
        return {"path": path, "old": "".join(a[i - up : j + down]), "new": "".join(a[i - up : i] + b[k:l] + a[j : j + down])}

    out, text = [edit(*p) for p in parts], old
    for e in out:
        if text.count(e["old"]) != 1:
            break
        text = text.replace(e["old"], e["new"])
    # When the parts stand too near to each other, they become one.
    return out if text == new else [edit(parts[0][0], parts[-1][1], parts[0][2], parts[-1][3])]


def make_patch(path, old, new):
    return "".join(l if l.endswith("\n") else l + "\n\\ No newline at end of file\n" for l in
                   difflib.unified_diff(old.splitlines(True), new.splitlines(True), f"a/{path}", f"b/{path}"))


def check(unit, function, path, new, cores):
    """`gc check` on a second /work that shares all files with the first one and keeps its own changes in memory."""
    if os.environ.get("GC_SEARCH_PRIVATE") == "1":
        # Daytona mounted a disposable tree for this search. Each candidate
        # starts from the original source, even after a rejected check.
        source = WORK / path
        original = source.read_bytes()
        try:
            source.write_bytes(new)
            made = subprocess.run([TOOLS / "gc", "check", "--unit", unit, "--function", function, "--jobs", str(cores)], capture_output=True, text=True)
        finally:
            source.write_bytes(original)
    else:
        with tempfile.NamedTemporaryFile(suffix=".cpp") as f:
            f.write(new)
            f.flush()
            made = subprocess.run(["unshare", "--user", "--map-root-user", "--mount", "sh", HERE / "twin.sh", "sh", HERE / "check.sh", f.name, path, TOOLS / "gc", unit, function, str(cores)], capture_output=True, text=True)
    try:
        result = json.loads(made.stdout)
    except ValueError:
        raise Wrong("Cannot run gc check: " + (made.stderr or made.stdout)[-500:])
    if made.returncode or result["status"] == "error":
        raise Wrong("gc check failed: " + str(result.get("reasons", []))[:500])
    return result


def score(unit, function, changes):
    """The score before and after, from `gc test`."""
    with tempfile.NamedTemporaryFile("w", suffix=".json") as f:
        json.dump({"variants": [{"id": "best", "edits": changes}]}, f)
        f.flush()
        made = subprocess.run([TOOLS / "gc", "test", "--unit", unit, "--function", function, "--batch", f.name, "--jobs", "1"], capture_output=True, text=True)
    try:
        r = json.loads(made.stdout)["results"][0]
        return (None if r["delta"] is None else round(r["score"] - r["delta"], 5)), r["score"]
    except (ValueError, KeyError):
        return None, None


def say(m):
    """What still differs, in words."""
    registers = f"{m['differ']} use another register" if m["differ"] else ""
    if m["state"] == "same":
        return "all code is the same"
    if m["state"] == "stack only":
        return "all code is the same, only the stack frame differs"
    if m["state"] == "registers":
        return f"the instructions are right, {registers or 'but a value takes another way'}"
    if m["state"] == "order":
        what = f"the instructions are right, but {(m['gap'] + 1) // 2} stand in another place"
    else:
        what = f"{m['gap']} instructions are only in our code or only in the original"
    return what + (f", and {registers}" if registers else "")


def tell(out, s):
    """The answer as text for a model that goes on."""
    stopped = {None: "", "time": " The time ended before it was done.", "cancelled": " It was cancelled before it was done."}[out["stopped"]]
    if not out["before"]:
        return f"A search without a model did not get to its first try.{stopped}"
    lines = [f"A search without a model tried {s.tries} small edits in {time.monotonic() - STARTED:.0f} s.{stopped} Before: {out['before']}."]
    if out["status"] == "nothing":
        lines.append("None brought the code nearer.")
    else:
        points = f" The score goes from {out['score_before']} to {out['score']}." if out["score"] is not None else ""
        lines.append({"matched": "It found a match that the real check accepts", "refused": "It found a match that is not accepted", "nearer": "It found no match, but its best patch is nearer"}[out["status"]]
                     + f": {out['after']}.{points}")
        lines += [f"Not accepted because: {r}" for r in out["reasons"]]
        lines += ["The patch has these edits:"] + [f"- {e['edit']}" for e in out["helped"] if e["in_patch"]]
    alone = [e for e in out["helped"] if not e["in_patch"]]
    if alone and out["status"] != "matched":
        lines += ["These edits, each one alone, also bring it nearer:"] + [f"- {e['edit']}: {e['effect']}" for e in alone]
    return "\n".join(lines)


def search(unit, function, seconds, cores, with_check):
    out = {"status": "nothing", "unit": unit, "function": function, "before": "", "after": "", "score_before": None, "score": None, "patch": None, "edits": [], "helped": [], "reasons": [], "tries": 0, "stopped": None}
    clock, s = Clock(seconds, with_check), None
    # All that starts from here keeps its files in this folder, and may be killed before it can remove them.
    os.environ["TMPDIR"] = tempfile.tempdir = tempfile.mkdtemp(prefix="search-")
    try:
        clock.start()
        try:
            s = Search(unit, function, clock, cores)
            answer(s, out, with_check)
            finish(s, out)
        except Cannot as e:
            out["text"] = f"The search without a model did not run: {e}."
        except Over:
            out["stopped"] = clock.why
            end_children()
            if s and s.root:
                best_so_far(s, out)
            finish(s, out)
        clock.stop()
    except Over:
        # The last moment is over too. What is in `out` is true, but the best patch can be missing.
        out["stopped"] = clock.why
        out.setdefault("text", "A search without a model ended before it could write its answer.")
    finally:
        clock.stop()
        end_children()
        if s:
            s.pool.shutdown(cancel_futures=True)
        shutil.rmtree(tempfile.tempdir, ignore_errors=True)
    return out | {"tries": s.tries if s else 0, "cores": cores, "ms": round((time.monotonic() - STARTED) * 1000)}


def take(s, out, status, node, new, reasons=()):
    """Makes this node the answer."""
    old, new = s.whole.decode(), new.decode()
    out.update(status=status, source=s.path, after=say(node.measured), patch=make_patch(s.path, old, new), edits=make_edits(s.path, old, new), reasons=list(reasons), cost=round(node.cost, 2),
               helped=[{"edit": e.label, "effect": "", "in_patch": True} for e in node.chain])


def answer(s, out, with_check):
    """Runs the search and fills the answer."""
    s.open()
    out["before"] = say(s.root.measured)
    for node in s.run()[:3]:
        new, first = tidy(s.whole, s.spans, s.root.parts, node.parts), out["status"] == "nothing"
        if first:
            # The time can end in the check. Until it has passed, this is not a match.
            take(s, out, "refused", node, new, [UNCHECKED])
            # The answer is ready, so the check can have most of its time.
            s.clock.wake(s.clock.end - s.clock.last / 4)
        reasons, said = [f"too many edits for one that a person would make: cost {node.cost:.1f}"] if node.cost > TOO_FAR else [], {}
        if not reasons:
            m = s.ask("look", new)
            if m["state"] not in ("same", "stack only"):
                reasons = ["the whole file does not match: " + (m["state"] or m["why"])]
        if not reasons and with_check:
            said = check(s.unit, s.function, s.path, new, len(s.benches))
            if said["status"] != "passed":
                reasons = said["reasons"] or [f"the real check says `{said['status']}`"]
        if not reasons and not first:
            take(s, out, "matched", node, new)
        if not reasons or first:
            out.update(status="refused" if reasons else "matched", reasons=reasons, score_before=said.get("score_before"), score=said.get("score_after"))
        if not reasons:
            break
    best_so_far(s, out)
    if out["patch"] and out["score"] is None:
        out["score_before"], out["score"] = score(s.unit, s.function, out["edits"])


def best_so_far(s, out):
    """The best try as the answer, when there is no answer yet."""
    if out["status"] != "nothing":
        return
    # When the call is stopped, a try can be ready that the search has not read yet.
    hits = s.hits or [n for n in s.made if n.distance == 0]
    node = min(hits, key=lambda n: n.cost, default=min([s.best, *s.made], key=lambda n: n.distance))
    if node is not s.root:
        take(s, out, "refused" if hits else "nearer", node, tidy(s.whole, s.spans, s.root.parts, node.parts), [UNCHECKED] if hits else [])


def finish(s, out):
    """Adds the edits that helped alone, and the text."""
    mine = {e["edit"] for e in out["helped"]}
    alone = [n for n in sorted(s.alone if s else [], key=lambda n: (n.distance, n.cost)) if n.chain[0].label not in mine]
    out["helped"] += [{"edit": n.chain[0].label, "effect": say(n.measured), "in_patch": False} for n in alone[:MOST_ALONE]]
    out["text"] = tell(out, s)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--unit", required=True)
    p.add_argument("--function", required=True)
    p.add_argument("--seconds", type=float, default=24, help="for the whole call, the real check included")
    p.add_argument("--cores", type=int, choices=(1, 2), default=1, help="a hard limit for this command and all that it starts")
    p.add_argument("--no-check", action="store_true", help="leave out the real check. For measurements only")
    a = p.parse_args()
    PR_SET_CHILD_SUBREAPER = 36
    ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
    mine = sorted(os.sched_getaffinity(0))
    os.sched_setaffinity(0, random.sample(mine, min(a.cores, len(mine))))
    try:
        print(json.dumps(search(a.unit, a.function, a.seconds, a.cores, not a.no_check), ensure_ascii=False))
    except Wrong as e:
        print(json.dumps({"error": str(e)}, ensure_ascii=False))
        sys.exit(2)


if __name__ == "__main__":
    main()
