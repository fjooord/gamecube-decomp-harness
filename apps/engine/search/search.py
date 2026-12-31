#!/usr/bin/env python3
"""search --unit U --function F [--seconds 24] [--cores 1]: tries small source edits until the function gives the code of the original.

It uses no model. It reads /work as it is and never changes it. It prints one JSON object with a `status`: `matched` has a patch that
a person would accept, the others have the best try as a hint. Exit 0 is an answer, exit 2 is a wrong call.
"""
import argparse
import difflib
import itertools
import json
import os
import queue
import random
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
# So much of the time is kept for the real check.
CHECK_SECONDS = 4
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
# So long it looks for the right stack frame after the rest matches.
FRAME_SECONDS = 15
# So many edits of the frame are added up, and so many of the sums are tried.
MOST_MOVES = 40
MOST_SUMS = 100
# So many tries wait for each compiler.
READY = 10


class Wrong(Exception):
    """The call is wrong."""


class Cannot(Exception):
    """The call is right, but there is nothing to search or the source cannot be read."""


class Bench:
    """One `measure` process, which owns one copy of the file."""

    def __init__(self, unit, function):
        self.process = subprocess.Popen([TOOLS / "measure", "--unit", unit, "--function", function], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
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

    def close(self):
        self.process.stdin.close()
        self.process.wait()


def distance(m, frame):
    """How far a try is from the original, as one number. 0 is a match. With `frame`, the stack frame must be right too."""
    if m["state"] == "same" or m["state"] == "stack only" and not frame:
        return 0
    if m["state"] == "stack only":
        return 1 + short_of(m, 0) / 4 + sum(abs(r["bytes"]) or 8 for r in m["rooms"]) / 4 + 0.02 * min(m["slots"], 100)
    far = 40 * frame
    if m["gap"]:
        return far + 20 + (2 if m["state"] == "order" else 4) * m["gap"] + 0.2 * min(m["differ"], 50)
    return far + 2 + 2 * m["moves"] + 0.2 * min(m["wrong"], 50) + 0.02 * min(m["differ"], 50)


def short_of(m, more):
    """How many bytes the frame is still away from the original after `more` bytes of variables.

    The variables of ours end `free` bytes below the saved registers, and a frame has a multiple of 8 bytes. So the original has room for
    more than `frame + free - 8` bytes and at most `frame + free`."""
    most = m["frame"] + m["free"]
    return max(more - most, most - 7 - more, 0)


class Node:
    """The code after some edits, with what the compiler made of it. `parts` holds the function and its helpers, in the order of the file."""

    def __init__(self, parts, chain, measured, frame):
        self.parts, self.chain, self.measured = parts, chain, measured
        self.distance = distance(measured, frame)
        # What the compiler made. The frame is a part of it when it must be right.
        self.code = (measured["code"], measured["used"], str(measured["rooms"])) if frame else measured["code"]
        self.only_frame = frame and measured["state"] == "stack only"
        self.cost = sum(e.cost for e in chain) + len(chain) - 1
        self.todo, self.rounds = None, 0


class Search:
    def __init__(self, unit, function, seconds, cores):
        self.start = time.monotonic()
        self.end = self.last = self.start + seconds
        self.unit, self.function = unit, function
        with ThreadPoolExecutor(cores) as pool:
            self.benches = list(pool.map(lambda _: Bench(unit, function), range(cores)))
        self.free = queue.Queue()
        for bench in self.benches:
            self.free.put(bench)
        self.pool = ThreadPoolExecutor(cores)
        self.done, self.running, self.ready = queue.Queue(), 0, READY * cores
        self.alone = []  # what each single edit gave that brought the code nearer
        self.tries, self.hits, self.seen = 0, [], set()
        # What each edit did to the first text: {label: distance}, None when it does not compile, inf when the code stays the same.
        self.effect = {}
        self.bytes = {}  # {label: bytes that it adds to the variables}, when only the frame changes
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
        if first["state"] == "same":
            raise Cannot(f"nothing to do: {self.function} is already the same")
        # When only the stack frame is wrong, that is what the search is for.
        self.frame_too = first["state"] == "stack only"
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
        self.inlines = edits.Inlines(source.read_inlines(headers), source.read_params(headers), source.count_words(WORK / "src"))
        parts = tuple(self.whole[a:b] for a, b in self.spans)
        self.types = self.learn_types(parts)
        small = source.cut(self.whole, root, [target, *used])
        self.is_cut = all(list(self.pool.map(lambda b: b.ask("look", self.whole) and b.ask("cut", small)["same"], self.benches)))
        self.around = self.split(small, parts) if self.is_cut else self.split(self.whole, parts)
        self.root = Node(parts, (), first, self.frame_too)
        self.seen.add(self.root.code)

    def split(self, data, parts):
        """What stands around the parts in the file."""
        out, at = [], 0
        for part in parts:
            place = data.index(part, at)
            out.append(data[at:place])
            at = place + len(part)
        return out + [data[at:]]

    def join(self, parts):
        return b"".join(x for pair in zip(self.around, parts) for x in pair) + self.around[-1]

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
        self.around = around
        messages = self.ask("types", self.join(asked))["text"]
        return [source.read_probes(messages, lines) for lines in places]

    def submit(self, new, data, parent):
        """Measures one try, with one or more new edits, on the next free process. The answer comes through `self.done`."""
        def one():
            m = self.ask("try", self.join(data)) if self.left() > 0 else None
            self.done.put((new, parent, m and (Node(data, parent.chain + new, m, self.frame_too) if m["state"] else None), m is None))
        self.running += 1
        self.pool.submit(one)

    def edits_in(self, parts, frame):
        """Every (edit, new parts) of some code. With `frame` only those that say something about the stack frame."""
        for i, part in enumerate(parts):
            f = edits.Function(part, self.types[i], self.inlines)
            for edit, new in edits.all_edits(f, frame) if f.body else ():
                if i != self.target:
                    edit = edit._replace(cost=edit.cost + 0.5, label=f"{edit.label}, in `{self.names[i]}`", where=i)
                yield edit, parts[:i] + (new,) + parts[i + 1:]

    def edits_of(self, node):
        """What to try on a node, the most promising first."""
        starts = [self.whole[:a].count(b"\n") + 1 for a, _ in self.spans]
        near = set(node.measured["lines"])
        names = {x for x in node.measured["names"] if x != "this"}
        out = []
        for edit, parts in self.edits_in(node.parts, self.frame_too):
            known = self.effect.get(edit.label, 0.0)
            if known is None or edit.adds and self.frame_too:
                continue
            points = edit.cost
            if node.only_frame and node is self.base:
                # A pasted call most often takes 4 bytes. So calls come first when bytes are missing, and what replaces them when there are too many.
                calls = 1 if edit.label.startswith("call ") else -1 if edit.label.startswith("write ") and " in place of " in edit.label else 0
                missing = node.measured["frame"] or sum(r["bytes"] for r in node.measured["rooms"])
                points += short_of(node.measured, 4 * calls * len(edit.patches)) / 8 - 2 * (calls * missing > 0)
            elif node.only_frame:
                # Bytes add up. An edit that leaves the frame alone, or that changes the code, helps no other one.
                if edit.label not in self.bytes:
                    continue
                points += short_of(node.measured, self.bytes[edit.label]) / 2
            elif node is not self.base:
                points += 12 if known == float("inf") else 0 if known == 0.0 else min(max(known - self.base.distance, -8), 8)
            if near and near & {starts[edit.where] + node.parts[edit.where][: p[0]].count(b"\n") for p in edit.patches}:
                points -= 2
            if names and any(re.search(rf"\b{re.escape(x)}\b", edit.label) for x in names):
                points -= 2
            out.append((points, edit, parts))
        out.sort(key=lambda x: x[0])
        return [(edit, parts) for _, edit, parts in out]

    def finish_frame(self, node):
        """Goes on from a match whose stack frame is still wrong."""
        self.frame_too, best = True, self.best
        self.hits, self.seen, self.effect, self.bytes = [], set(), {}, {}
        self.end = min(self.last, time.monotonic() + FRAME_SECONDS)
        out = self.run(Node(node.parts, node.chain, node.measured, True))
        self.best = best
        return out

    def sums(self, base, moves):
        """Pairs, threes and more of single edits whose bytes give exactly the frame of the original, the most natural ones first.

        `moves` are the nodes of the edits that changed only the frame. Each edit adds or takes its bytes at its places in the frame, whatever
        the others do, so one compile for each sum is enough to know."""
        def rooms(m):
            return {tuple(r["near"]): r["bytes"] or 1 for r in m["rooms"]}
        start, out = rooms(base.measured), []
        moves = sorted(moves, key=lambda n: n.chain[-1].cost)[:MOST_MOVES]
        effects = []
        for n in moves:
            now = rooms(n.measured)
            effects.append((n.measured["used"] - base.measured["used"], {k: now.get(k, 0) - start.get(k, 0) for k in {*start, *now} if now.get(k, 0) != start.get(k, 0)}))

        def grow(first, some, cost, more, left):
            for i in range(first, len(moves)):
                total = cost + moves[i].chain[-1].cost + (1 if some else 0)
                if base.cost + total > TOO_FAR:
                    return
                after = dict(left)
                for k, v in effects[i][1].items():
                    after[k] = after.get(k, 0) + v
                if some and short_of(base.measured, more + effects[i][0]) == 0 and not any(after.values()):
                    out.append((total, (*some, moves[i].chain[-1])))
                if len(some) < DEEPEST - 1 and len(out) < MOST_SUMS * 20:
                    grow(i + 1, (*some, moves[i].chain[-1]), total, more + effects[i][0], after)
        grow(0, (), 0, 0, start)
        for _, some in sorted(out, key=lambda x: x[0])[:MOST_SUMS]:
            parts = list(base.parts)
            for i in {e.where for e in some}:
                patches = sorted(p for e in some if e.where == i for p in e.patches)
                if any(a[1] > b[0] for a, b in zip(patches, patches[1:])):
                    break
                parts[i] = source.apply(parts[i], patches)
            else:
                yield some, tuple(parts)

    def run(self, base):
        """Tries every single edit of `base`, and then goes on from the best tries. Answers the matches, the most natural one first."""
        self.base = self.best = base
        nodes, moves, sums, waiting = [base], [], None, -1
        while self.left() > 0:
            if self.frame_too and waiting == 0:
                waiting, sums = -1, self.sums(base, moves)
            while sums and self.running < self.ready:
                some, data = next(sums, (None, None))
                if some is None:
                    sums = None
                elif not self.hits:
                    self.submit(some, data, base)
            # Work is ready before the compilers need it: to make the edits of a long function takes a while.
            while self.running < self.ready and nodes and not sums and not (self.frame_too and waiting > 0) and self.left() > 0:
                # A node that already had a turn waits behind fresh ones that are a little worse.
                node = min(nodes, key=lambda n: n.distance + 1.5 * n.rounds + len(n.chain))
                if node.todo is None:
                    node.todo = self.edits_of(node)
                size = len(node.todo) if node is base else self.ready
                turn, node.todo = node.todo[:size], node.todo[size:]
                node.rounds += 1
                if not node.todo:
                    nodes.remove(node)
                for edit, data in turn:
                    if not self.hits or node.cost + edit.cost < min(h.cost for h in self.hits):
                        self.submit((edit,), data, node)
                if node is base:
                    waiting = len(turn)
                    break
            if not self.running:
                break
            new, parent, node, late = self.done.get()
            self.running -= 1
            if late:
                continue
            self.tries += 1
            if parent is base and len(new) == 1:
                edit, waiting = new[0], waiting - 1
                if node and node.only_frame and node.code != base.code:
                    moves.append(node)
                self.effect[edit.label] = None if node is None else float("inf") if node.code == base.code else node.distance
                if node and node.only_frame and node.measured["used"] != base.measured["used"]:
                    self.bytes[edit.label] = node.measured["used"] - base.measured["used"]
            if node is None:
                continue
            if parent is self.root and len(new) == 1 and 0 < node.distance < self.root.distance:
                self.alone.append(node)
            if node.distance == 0:
                # A little more time for a more natural one, if there can be one.
                if not self.hits or node.cost <= NATURAL:
                    self.end = min(self.end, time.monotonic() + (0 if node.cost <= NATURAL else 3))
                self.hits.append(node)
            elif node.code not in self.seen:
                self.seen.add(node.code)
                if node.distance < self.best.distance:
                    self.best = node
                if len(node.chain) < len(base.chain) + DEEPEST:
                    nodes.append(node)
        # The time is over. What still waits comes back at once and unmeasured.
        while self.running:
            self.done.get()
            self.running -= 1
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
                if m["state"] and distance(m, self.frame_too) == 0:
                    return Node(data, part, m, self.frame_too)
        return node

    def replay(self, chain):
        parts = self.root.parts
        for edit in chain:
            both = itertools.chain(self.edits_in(parts, self.frame_too), self.edits_in(parts, False))
            parts = next((new for e, new in both if e.label == edit.label), None)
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
    with tempfile.NamedTemporaryFile(suffix=".cpp") as f:
        f.write(new)
        f.flush()
        made = subprocess.run(["unshare", "--user", "--map-root-user", "--mount", "sh", HERE / "check.sh", f.name, path, TOOLS / "gc", unit, function, str(cores)], capture_output=True, text=True)
    try:
        return json.loads(made.stdout)
    except ValueError:
        return {"status": "error", "reasons": [(made.stderr or made.stdout)[-500:]]}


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
        more = f": the original has {abs(m['frame'])} bytes {'more' if m['frame'] > 0 else 'less'}" if m["frame"] else ""
        return f"all code is the same, only the stack frame differs{more}"
    if m["state"] == "registers":
        return f"the instructions are right, {registers or 'but a value takes another way'}"
    if m["state"] == "order":
        what = f"the instructions are right, but {(m['gap'] + 1) // 2} stand in another place"
    else:
        what = f"{m['gap']} instructions are only in our code or only in the original"
    return what + (f", and {registers}" if registers else "")


def tell(out, s, seconds):
    """The answer as text for a model that goes on."""
    lines = [f"A search without a model tried {s.tries} small edits in {seconds:.0f} s. Before: {out['before']}."]
    if out["status"] == "nothing":
        lines.append("None brought the code nearer.")
    else:
        points = f" The score goes from {out['score_before']} to {out['score']}." if out["score"] is not None else ""
        lines.append({"matched": "It found a match that the real check accepts", "refused": "It found a match that is not accepted", "nearer": "It found no match, but its best patch is nearer"}[out["status"]]
                     + f": {out['after']}.{points}")
        lines += [f"Not accepted because: {r}" for r in out["reasons"]]
        if out["others"]:
            lines.append(f"{out['others']} other patches give the same code, so the code does not prove this one.")
        lines += ["The patch has these edits:"] + [f"- {e['edit']}" for e in out["helped"] if e["in_patch"]]
    alone = [e for e in out["helped"] if not e["in_patch"]]
    if alone and out["status"] != "matched":
        lines += ["These edits, each one alone, also bring it nearer:"] + [f"- {e['edit']}: {e['effect']}" for e in alone]
    return "\n".join(lines)


def search(unit, function, seconds, cores, with_check):
    started = time.monotonic()
    out = {"status": "nothing", "unit": unit, "function": function, "before": "", "after": "", "score_before": None, "score": None, "patch": None, "edits": [], "helped": [], "others": 0, "reasons": [], "tries": 0}
    try:
        s = Search(unit, function, seconds - (CHECK_SECONDS if with_check else 0), cores)
        try:
            answer(s, out, started, with_check)
        finally:
            out["tries"] = s.tries
            s.close()
    except Cannot as e:
        out["text"] = f"The search without a model did not run: {e}."
    return out | {"cores": cores, "ms": round((time.monotonic() - started) * 1000)}


def answer(s, out, started, with_check):
    """Runs the search and fills the answer."""
    old = s.whole.decode()

    def take(status, node, new, reasons=()):
        new = new.decode()
        out.update(status=status, source=s.path, after=say(node.measured), patch=make_patch(s.path, old, new), edits=make_edits(s.path, old, new), reasons=list(reasons), cost=round(node.cost, 2),
                   helped=[{"edit": e.label, "effect": "", "in_patch": True} for e in node.chain])

    s.open()
    out["before"] = say(s.root.measured)
    hits = s.run(s.root)
    if hits and not s.frame_too and hits[0].measured["state"] != "same" and hits[0].cost < TOO_FAR:
        hits = [n for n in s.finish_frame(hits[0]) if n.cost <= TOO_FAR][:2] + hits
    for node in hits[:4]:
        new = tidy(s.whole, s.spans, s.root.parts, node.parts)
        reasons, said = [f"too many edits for one that a person would make: cost {node.cost:.1f}"] if node.cost > TOO_FAR else [], {}
        if not reasons:
            m = s.ask("look", new)
            if not m["state"] or distance(m, node.measured["state"] == "same"):
                reasons = ["the whole file does not match: " + (m["state"] or m["why"])]
        if not reasons and with_check:
            said = check(s.unit, s.function, s.path, new, len(s.benches))
            if said["status"] != "passed":
                reasons = said["reasons"] or [f"the real check says `{said['status']}`"]
        if not reasons or out["status"] == "nothing":
            take("refused" if reasons else "matched", node, new, reasons)
            out["others"] = len({n.parts for n in s.hits}) - 1
            out.update(score_before=said.get("score_before"), score=said.get("score_after"))
        if not reasons:
            break
    if out["status"] == "nothing" and s.best is not s.root:
        take("nearer", s.best, tidy(s.whole, s.spans, s.root.parts, s.best.parts))
    if out["patch"] and out["score"] is None:
        out["score_before"], out["score"] = score(s.unit, s.function, out["edits"])
    mine = {e["edit"] for e in out["helped"]}
    alone = [n for n in sorted(s.alone, key=lambda n: (n.distance, n.cost)) if n.chain[0].label not in mine]
    out["helped"] += [{"edit": n.chain[0].label, "effect": say(n.measured), "in_patch": False} for n in alone[:MOST_ALONE]]
    out["text"] = tell(out, s, time.monotonic() - started)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--unit", required=True)
    p.add_argument("--function", required=True)
    p.add_argument("--seconds", type=float, default=24, help="for the whole call, the real check included")
    p.add_argument("--cores", type=int, choices=(1, 2), default=1, help="a hard limit for this command and all that it starts")
    p.add_argument("--no-check", action="store_true", help="leave out the real check. For measurements only")
    a = p.parse_args()
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
    mine = sorted(os.sched_getaffinity(0))
    os.sched_setaffinity(0, random.sample(mine, min(a.cores, len(mine))))
    try:
        print(json.dumps(search(a.unit, a.function, a.seconds, a.cores, not a.no_check), ensure_ascii=False))
    except Wrong as e:
        print(json.dumps({"error": str(e)}, ensure_ascii=False))
        sys.exit(2)


if __name__ == "__main__":
    main()
