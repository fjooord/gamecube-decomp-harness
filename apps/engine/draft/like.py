#!/usr/bin/env python3
"""Matched source of this game that makes the instructions the original has and ours does not.

`like.py build` makes the index of a prepared game, one time. `find` answers from it, for draft.py.
It also writes the table of the game's inline functions, for `gc why`.
"""
import difflib
import hashlib
import json
import math
import os
import pickle
import re
import shlex
import shutil
import struct
import subprocess
import sys
import tempfile
from collections import Counter, defaultdict
from multiprocessing import Pool
from pathlib import Path

GAME = Path(os.environ.get("GAME", "/work"))
BASE = GAME / "build/gc-base"
# What people wrote: their sources, and the index of them. A shared game changes its base with each match of a worker, but never this.
PEOPLE = BASE / "people"
INDEX = PEOPLE / "like.pickle"
INLINES = PEOPLE / "inlines.tsv"
TIPS = GAME / "docs/AGENT_MATCHING_TIPS.md"
VERSION = "GMSJ01"
GC = "/opt/gc/gc"
RECORDER = "/opt/gc/recorder/blood/GC/1.2.5/mwblood"
# A pattern is this many instructions. A longer one says more, so its hits count more.
LENGTHS = (14, 10, 7, 5)
COMMON = set("this return const void bool BOOL for else while true false nullptr int f32 f64 u32 s32 u16 s16 u8 s8 float static "
             "unsigned JGeometry TVec3 Mtx NULL TRUE FALSE case break switch".split())
WORD = re.compile(r"[A-Za-z_]\w{2,}")


# ---- Instructions

def functions_of(obj, *, call_graph=False):
    """name -> (words, {index: what its relocation names}). For calls, retain the ELF bindings too."""
    b = Path(obj).read_bytes()
    table, count = struct.unpack(">I", b[32:36])[0], struct.unpack(">H", b[48:50])[0]
    sections = [struct.unpack(">10I", b[table + 40 * i:table + 40 * i + 40]) for i in range(count)]
    symtab = next(s for s in sections if s[1] == 2)
    names = sections[symtab[6]][4]
    name = lambda at: b[names + at:b.index(b"\0", names + at)].decode("latin1")
    symbols = [struct.unpack(">IIIBBH", b[symtab[4] + i:symtab[4] + i + 16]) for i in range(0, symtab[5], 16)]
    relocations = defaultdict(dict)
    for s in sections:
        if s[1] == 4:
            for i in range(s[4], s[4] + s[5], 12):
                at, info, more = struct.unpack(">IIi", b[i:i + 12])
                target = symbols[info >> 8]
                label = name(target[0]) or target[5]
                if call_graph:
                    binding = target[3] >> 4
                    if info & 255 != 10 or binding not in (0, 1, 2):  # R_PPC_REL24
                        continue
                    if binding == 0 and (target[3] & 15 != 2 or not 0 < target[5] < count):
                        continue  # A local call needs a defined function in this object.
                    label = (label, binding)
                relocations[s[7]][at & ~3] = (label, more)
    out, bindings = {}, {}
    for at, value, size, info, _, section in symbols:
        if info & 15 == 2 and size and 0 < section < count:
            start = sections[section][4] + value
            words = struct.unpack(f">{size // 4}I", b[start:start + size // 4 * 4])
            label = name(at)
            if call_graph:
                bindings[label] = info >> 4 if label not in out else None
            out[label] = words, {(o - value) // 4: t for o, t in relocations[section].items() if value <= o < value + size}
    return (out, bindings) if call_graph else out


def constant(v):
    return str(v) if v in (0, 1, 2, 0xffff) else "N"


def parse(word, target):
    """What an instruction does, and the registers, members and symbols it names, which `shape` makes neutral."""
    op, d, a, b, c, low = word >> 26, word >> 21 & 31, word >> 16 & 31, word >> 11 & 31, word >> 6 & 31, word & 0xffff
    if op == 18:
        return ("call" if word & 1 else "b"), ()
    if op == 16:
        return f"bc{d}.{a & 3}{'-' if low & 0x8000 else '+'}", ()
    if op in (46, 47):
        return f"m{op}", ()
    if 32 <= op <= 55:
        value = ("f" if op >= 48 else "r", d)
        if target or a in (2, 13):
            return f"m{op}g", (value, ("g", target or low))
        return (f"m{op}s", (value, ("s", low))) if a == 1 else (f"m{op}", (value, ("r", a), ("o", low)))
    if op in (14, 15):
        if target:
            return f"i{op}g", (("r", d), ("g", target))
        if a == 0:
            return f"li{op}.{constant(low)}", (("r", d),)
        return (f"i{op}s", (("r", d), ("s", low))) if a == 1 else (f"i{op}", (("r", d), ("r", a), ("k", low)))
    if op in (10, 11):
        return f"c{op}.{constant(low)}", (("r", a),)
    if op in (20, 21, 23):
        return f"rl{op}.{word & 0xffff:x}", (("r", d), ("r", a))
    if op in (7, 8, 12, 13, 24, 25, 26, 27, 28, 29):
        return f"a{op}.{constant(low)}", (("r", d), ("r", a))
    if op == 31:
        code = word >> 1 & 1023
        if code in (339, 467):
            return f"spr{code}.{word >> 11 & 1023}", (("r", d),)
        return f"x{code}.{word & 1}", (("f" if code in (535, 567, 599, 663, 695, 727) else "r", d), ("r", a), ("r", b))
    if op in (59, 63):
        code = word >> 1 & 31
        if op == 63 and code not in (18, 20, 21, 22, 23, 25, 26, 28, 29, 30, 31):
            return f"f{op}.{word >> 1 & 1023}", (("f", d), ("f", a), ("f", b))
        return f"f{op}.{code}", (("f", d), ("f", a), ("f", b), ("f", c))
    if op == 19:
        return f"j{word >> 1 & 1023}.{d}.{a & 3}.{word & 1}", ()
    return f"o{op}", ()


def shape(code, at, length):
    """The pattern of `length` instructions. Names get numbers in the order they appear, so using one twice still shows."""
    seen, out = {}, []
    for kind, names in code[at:at + length]:
        out.append(kind)
        out += [n[0] + str(seen.setdefault(n, len(seen))) for n in names]
    return " ".join(out)


def digest(text):
    return int.from_bytes(hashlib.blake2b(text.encode(), digest_size=8).digest(), "big")


def frame_only(code):
    """Saves and restores of a function's start and end say nothing about its source."""
    return all(kind.endswith("s") or kind[:3] in ("spr", "j16", "m46", "m47") for kind, _ in code)


# ---- The recorder

def record(source_object, out, notes):
    """Compile with the recording Blood compiler. None for a file of another compiler, or when it is not sure."""
    line = subprocess.run(["ninja", "-t", "commands", "-s", source_object], cwd=GAME, capture_output=True, text=True).stdout.split(" && ")[0]
    command = shlex.split(line)
    at = next((i for i, x in enumerate(command) if x.endswith("GC/1.2.5/mwcceppc.exe")), None)
    if at is None or "-o" not in command:
        return None
    command = [RECORDER, *command[at + 1:]]
    command[command.index("-o") + 1] = str(out)
    env = dict(os.environ, MWSEE_OUT=str(notes), MWSEE_BODIES="1", MWBLOOD_ARGV0="build/compilers/GC/1.2.5/mwcceppc.exe", MWBLOOD_SJIS="1", MWBLOOD_UNSURE="1")
    made = subprocess.run(command, cwd=GAME, env=env, capture_output=True, timeout=60)
    obj = Path(out) / Path(source_object).name
    return obj if made.returncode == 0 and obj.exists() and Path(notes).exists() else None


def source_lines(notes):
    """name -> {instruction index: line of the source file}. A pasted function counts as the line that calls it."""
    out, ids, lines = {}, {}, {}
    for text in open(notes, errors="replace"):
        if text[0] == "O":
            at, name = text.split()[1:3]
            ids[int(at) // 4] = name
        elif text[0] == "L":
            name, line = text.split()[1:3]
            lines.setdefault(name, int(line))
        elif text[0] == "E":
            out[text.split(" ", 2)[2].strip()] = {i: lines[n] for i, n in ids.items() if lines.get(n)}
            ids, lines = {}, {}
    return out


def inline_functions(notes, matched):
    """What each pasted function does, as the recorder says it, and the calls of one in matched functions: name, line, caller."""
    bodies, uses, calls = {}, [], []
    for text in open(notes, errors="replace"):
        w = text.split()
        if text[:2] == "J ":
            bodies[w[1]] = w[2:5]
        elif text[:2] == "H " and w[2] == "0" and w[4] == "pasted":
            calls.append((w[5], int(w[1])))
        elif text[:2] == "E ":
            uses += [(*call, w[2]) for call in calls] if w[2] in matched else []
            calls = []
    return bodies, uses


def source_name(name):
    """The function and its class as the source has them: ("getNormal", "TBGCheckData") for getNormal__12TBGCheckDataCFv."""
    at = name.find("__", 1)
    while name[at + 2:at + 3] == "_":
        at += 1
    word, rest, owner = (name, "", "") if at < 0 else (name[:at], re.sub(r"^Q\d", "", name[at + 2:]), "")
    while size := re.match(r"\d+", rest):
        end = size.end() + int(size[0])
        owner, rest = rest[size.end():end].split("<")[0], rest[end:]
    return owner if word == "__ct" else word.split("<")[0], owner


def body_line(text, name):
    """The line where a file has the body of a function, or 0. Then a header has it, and other files can call it too."""
    word, owner = source_name(name)
    for m in re.finditer(rf"(?<![\w~.>]){re.escape(word)}\s*\(", text):
        depth, at = 1, m.end()
        while depth and at < len(text):
            depth += {"(": 1, ")": -1}.get(text[at], 0)
            at += 1
        before = text[:m.start()].rstrip()
        mine = before.endswith(f"{owner}::") or re.search(rf"\b(class|struct|namespace)\s+{owner}\b[^;(]*{{", before) if owner else not before.endswith("::")
        if mine and re.match(r"\s*(const\b\s*)?(:[^;{]*)?\{", text[at:at + 2000]):
            return text.count("\n", 0, m.start()) + 1
    return 0


def refuted(tips):
    """The functions that the game's table of accessor verdicts calls fake or refuted, as `source_name` gives them."""
    table = re.split(r"\n## ", tips.partition("\n## Known accessor verdicts\n")[2])[0]
    names = [n for row in re.findall(r"^\|([^|]*)\| *(?:Fake|Refuted)\b", table, re.M) for n in re.findall(r"`([^`]+)`", row)]
    return {(word, owner.split("::")[-1]) for n in names for owner, _, word in [n.split("(")[0].rpartition("::")]}


# ---- The index

def index_unit(job):
    unit, base, path, matched = job
    with tempfile.TemporaryDirectory() as tmp:
        obj = record(base, tmp, f"{tmp}/notes")
        if not obj:
            return [], {}, [], {}
        lines, out = source_lines(f"{tmp}/notes"), []
        for name, (words, targets) in functions_of(obj).items():
            if name not in matched or len(words) < LENGTHS[-1]:
                continue
            code = [parse(w, targets.get(i)) for i, w in enumerate(words)]
            own = lines.get(name, {})
            out.append((unit, name, [own.get(i, 0) for i in range(len(words))],
                        [(k, i, digest(shape(code, i, k))) for k in LENGTHS for i in range(len(code) - k + 1)]))
        bodies, calls = inline_functions(f"{tmp}/notes", matched)
        text = (BASE / path).read_text(errors="replace")
        return out, bodies, calls, {name: (name, f"{path}:{line}" if (line := body_line(text, name)) else "-") for name in {*bodies, *(c[0] for c in calls)}}


def made_by_people():
    """Stops when the base has a commit that is not in the history of the people's revision: that is code of a worker, or a newer upstream."""
    revision, people = (BASE / "revision").read_text().strip(), subprocess.run([GC, "people"], capture_output=True, text=True, check=True).stdout.strip()
    if subprocess.run(["git", "merge-base", "--is-ancestor", revision, people], cwd=GAME, capture_output=True).returncode:
        sys.exit(f"like: {revision} is not in the history of the people's revision {people}. For a newer upstream revision, raise PEOPLE in gc/fakes.blood first.")


def build():
    made_by_people()
    shutil.rmtree(PEOPLE, ignore_errors=True)
    PEOPLE.mkdir()
    for name in ("src", "include", "libs"):
        shutil.copytree(BASE / name, PEOPLE / name, symlinks=True)
    for name in ("revision", "report.json"):
        shutil.copy2(BASE / name, PEOPLE)
    units = {u["name"]: u for u in json.loads((BASE / "objdiff.json").read_text())["units"]}
    jobs = []
    for u in json.loads((BASE / "report.json").read_text())["units"]:
        matched = {f["name"] for f in u.get("functions", []) if f.get("fuzzy_match_percent") == 100}
        if matched and units[u["name"]].get("base_path"):
            jobs.append((u["name"], units[u["name"]]["base_path"], units[u["name"]]["metadata"]["source_path"], matched))
    functions, places = [], {k: defaultdict(list) for k in LENGTHS}
    # A function in a source file belongs to that file: another file can have one with the same name.
    bodies, calls, places_of = {}, defaultdict(Counter), defaultdict(set)
    with Pool() as pool:
        for (unit, _, path, _), (found, pasted, called, keys) in zip(jobs, pool.imap(index_unit, jobs)):
            bodies.update((keys[name], body) for name, body in pasted.items())
            text = (BASE / path).read_text(errors="replace").split("\n")
            here = defaultdict(Counter)
            for name, line, caller in called:
                here[keys[name]][caller] += 1
                # A statement can take some lines, and a line of a header says nothing about this file.
                word = re.compile(rf"(?<!\w){re.escape(source_name(name)[0])}(?!\w)")
                near = [n for n in range(line - 3, line + 4) if 0 < n <= len(text) and word.search(text[n - 1])]
                if line in near or len(near) == 1:
                    places_of[keys[name]].add((path, line if line in near else near[0]))
            # A caller in a header is in many files, and counts one time.
            for key, callers in here.items():
                calls[key].update({c: n for c, n in callers.items() if c not in calls[key]})
            for unit, name, lines, patterns in found:
                for k, i, value in patterns:
                    places[k][value].append((len(functions), i))
                functions.append((unit, name, lines))
    sources = {unit: units[unit]["metadata"]["source_path"] for unit in {f[0] for f in functions}}
    files = Counter()
    for path in sources.values():
        files.update(set(WORD.findall((BASE / path).read_text(errors="replace"))))
    INDEX.write_bytes(pickle.dumps((functions, {k: dict(v) for k, v in places.items()}, sources, dict(files))))
    fakes = refuted(TIPS.read_text(errors="replace")) if TIPS.exists() else set()
    # Name, its line when it is in a source file, members, functions that it calls, operators, how many calls of it, two of their lines.
    INLINES.write_text("".join("\t".join([*key, *body, str(calls[key].total()), *(f"{path}:{line}" for path, line in sorted(places_of[key])[:2])]) + "\n"
                               for key, body in sorted(bodies.items()) if source_name(key[0]) not in fakes))
    print(f"like: {len(functions)} matched functions, {sum(len(f[2]) for f in functions)} instructions")


def find(unit, function, source, original, ours, notes, asm, places_shown=3, hits_shown=2):
    """Per place where the original has other instructions: matched code that makes them. Only hits that share rare names with this function."""
    if not INDEX.exists():
        return []
    matched, places, sources, files = pickle.loads(INDEX.read_bytes())
    a, b = functions_of(original).get(function), functions_of(ours).get(function)
    own = source_lines(notes).get(function) or {}
    if not a or not b or not own:
        return []
    a, b = [[parse(w, targets.get(i)) for i, w in enumerate(words)] for words, targets in (a, b)]
    text = (GAME / source).read_text(errors="replace").split("\n")
    middle = sorted(own.values())[len(own) // 2]
    mine = [n for n in own.values() if abs(n - middle) < 300]
    words = set(WORD.findall("\n".join(text[max(0, min(mine) - 3):max(mine) + 1])))
    rare = lambda w: 0 if w in COMMON else math.log(len(sources) / (1 + files.get(w, 0)))
    owner = re.search(r"__(?:Q\d)?\d+([A-Za-z]\w*?)(?:C?F|$)", function)
    known = {k: {shape(b, i, k) for i in range(len(b) - k + 1)} for k in LENGTHS}
    cache, out = {}, []
    for tag, b1, b2, a1, a2 in difflib.SequenceMatcher(None, [x[0] for x in b], [x[0] for x in a], autojunk=False).get_opcodes():
        if tag == "equal" or a1 == a2 or frame_only(a[a1:a2]):
            continue
        best = {}
        for k in LENGTHS:
            for i in range(max(0, a1 - k + 1), min(len(a) - k, a2 - 1) + 1):
                pattern = shape(a, i, k)
                if pattern in known[k]:
                    continue
                for n, j in places[k].get(digest(pattern), [])[:600]:
                    where, name, lines = matched[n]
                    near = [x for x in lines[j:j + k] if x]
                    if name == function or not near:
                        continue
                    if where not in cache:
                        cache[where] = (PEOPLE / sources[where]).read_text(errors="replace").split("\n")
                    center = Counter(near).most_common(1)[0][0]
                    near = [x for x in near if abs(x - center) < 4]
                    code = "\n".join(x.strip() for x in cache[where][min(near) - 1:max(near)])
                    shared = [w for w in set(WORD.findall(code)) & words if rare(w) > 1.2]
                    if not shared:
                        continue
                    score = sum(map(rare, shared)) + k / 3 + min(i + k, a2) / 2 - max(i, a1) / 2
                    score += 2.5 * (where == unit) + 2 * bool(owner and owner[1] in name)
                    if code not in best or best[code][0] < score:
                        best[code] = (score, f"{sources[where]}:{min(near)}", code[:400])
        hits = sorted((h for h in best.values() if h[0] >= 7), reverse=True)[:hits_shown]
        if hits:
            line = own.get(b1) or own.get(b1 - 1) or own.get(b1 + 1) or 0
            out.append((hits[0][0], {
                "ours": f"{line}: {text[line - 1].strip()}" if 0 < line <= len(text) else "",
                "original": asm[a1:a2][:8],
                "matched": [{"at": at, "source": code} for _, at, code in hits],
            }))
    return [x for _, x in sorted(out, key=lambda x: -x[0])[:places_shown]]


if __name__ == "__main__":
    if sys.argv[1:] != ["build"]:
        sys.exit("usage: like.py build")
    build()
