#!/usr/bin/env python3
"""accessor: puts an accessor at every place of the game that reads or writes its member, builds all with real MWCC, and says what got better and worse.

A real accessor holds everywhere. One that helps some functions and hurts others is made up. It works on a second /work that lies over the
first one, so /work stays as it is. It prints one JSON object. Exit 0 is an answer, exit 2 is a wrong call.
"""
import argparse
import difflib
import json
import os
import re
import shutil
import subprocess
import sys
from collections import defaultdict
from functools import cached_property
from pathlib import Path
from typing import NamedTuple

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import source
from search import make_patch
from source import above, definitions, head, mask, parse, squeeze, text, walk

TOOLS = Path(os.environ.get("GC_TOOLS", "/opt/gc"))
WORK = Path("/work")
BUILD = "build/GMSJ01"
# The sources that people wrote, from prepare-game.sh. A worker's fake must not speak for its own accessor.
PEOPLE = "build/gc-base/people"
FOLDERS = ("src", "include", "libs")
# In each round the compiler names the first mistake of each statement.
MOST_ROUNDS = 12
# The game reads some members itself although a real accessor exists. With so many functions for it on each one against it, these are exceptions.
FEW = 10
CLASSES = ("class_specifier", "struct_specifier", "union_specifier")
# What gives a thing its name, and does not read it.
NAMED = ("qualified_identifier", "init_declarator", "declaration", "parameter_declaration", "pointer_declarator", "reference_declarator", "array_declarator", "field_initializer", "function_declarator", "enumerator")


class Wrong(Exception):
    """The call is wrong."""


class Accessor(NamedTuple):
    """A function that only gives the member, or only sets it."""
    name: str
    sign: str  # "", or the `&` or `*` in front of the member that it gives
    sets: str  # "" for a getter, else the operator, such as `=` or `|=`
    gives: str  # `copy`, `const` or `reference`: what the code can do with the result of a getter


class Site:
    """One place in the code that reads or writes the member. `why` says why it stays as it is."""

    def __init__(self, path, node, new, why=""):
        self.path, self.start, self.end, self.new, self.why = path, node.start_byte, node.end_byte, new, why
        self.line, self.old = node.start_point[0] + 1, text(node)
        statement = next((up for up in above(node) if up.type.endswith("_statement") or up.type == "declaration"), node)
        self.lines = range(statement.start_point[0] + 1, statement.end_point[0] + 2)


def field(node, name):
    return node.child_by_field_name(name) if node else None


def class_of(node):
    """The class whose method holds this node, or "" outside of all classes."""
    for up in above(node):
        if up.type == "function_definition":
            head = source.head(up).decode("utf-8", "replace").split("(")[0]
            if "::" in head:
                return re.sub(r"<.*?>", "", head).split("::")[-2].split()[-1].strip("*&")
        if up.type in CLASSES and field(up, "name"):
            return text(field(up, "name")).split("<")[0]
    return ""


def read_accessor(node, member):
    """The accessor that a definition is, or None when it does something else than to give or set the member."""
    head, body = source.head(node).decode("utf-8", "replace"), field(node, "body")
    does = [n for n in body.named_children if n.type != "comment"] if body else []
    if len(does) != 1 or not does[0].named_children:
        return None
    first, start = does[0].named_children[0], re.search(r"([\w~]+)\s*\(", head)
    name, before = start[1], head[: start.start()]
    code = squeeze(text(first)).replace("this->", "")
    if does[0].type == "return_statement":
        found = re.fullmatch(rf"([&*]?){re.escape(member)}", code)
        return found and Accessor(name, found[1], "", "copy" if "&" not in before else "const" if "const" in before else "reference")
    if first.type == "assignment_expression":
        params = re.findall(r"(\w+)\s*(?:,|\)|=)", head[head.index("(") :])
        found = re.fullmatch(rf"{re.escape(member)}([-+*/|&^]?=)(\w+)", code)
        return found and found[2] in params and Accessor(name, "", found[1], "")
    return None


class Game:
    """The sources of /work, and the classes that they define."""

    def __init__(self, texts=None):
        self.text = texts or {str(p.relative_to(WORK)): p.read_bytes() for top in FOLDERS for p in sorted((WORK / top).rglob("*.*")) if p.suffix in (".cpp", ".hpp", ".h", ".inc")}
        self.trees = {}

    def tree(self, path):
        if path not in self.trees:
            self.trees[path] = source.parse(source.mask(self.text[path]))
        return self.trees[path]

    def with_word(self, word):
        form = re.compile(rf"(?<!\w){re.escape(word)}(?!\w)".encode())
        return [path for path, data in self.text.items() if form.search(data)]

    @cached_property
    def bases(self):
        """{class: the classes that it comes from}"""
        out = defaultdict(set)
        for data in self.text.values():
            for name, rest in re.findall(rb"\b(?:class|struct)\s+(\w+)\s*(?::([^;{}()]*))?\{", data):
                out[name.decode()] |= {re.sub(r"<.*", "", b).split("::")[-1].split()[-1] for b in re.sub(rb"<[^<>]*>", b"", rest).decode().split(",") if b.strip()}
        return out

    @cached_property
    def const_methods(self):
        """The names of the methods that leave their object as it is."""
        return {name.decode() for data in self.text.values() for name in re.findall(rb"\b(\w+)\s*\([^(){};]*\)\s*const\b", data)}

    def family(self, name):
        """The class and all that it comes from, the nearest first."""
        out = [name]
        for x in out:
            out += sorted(b for b in self.bases.get(x, ()) if b not in out)
        return out

    def classes(self, name):
        """(path, node) of each definition of a class."""
        return [(path, n) for path in self.with_word(name) for n in walk(self.tree(path)) if n.type in CLASSES and field(n, "body") and text(field(n, "name")) == name]


class Member(NamedTuple):
    """The member, or the global variable when `owner` is the class of what it points to."""
    name: str
    owner: str
    is_global: bool
    path: str  # where its declaration stands
    at: int


def find_member(game, words):
    """The declaration of `Class::member` or of a global variable."""
    *scope, name = words.split("::")
    if not scope:
        for path in sorted(game.with_word(name), key=lambda p: not p.startswith("include")):
            for n in walk(game.tree(path)):
                if n.type == "identifier" and text(n) == name and any(u.type == "declaration" for u in above(n)) and not any(u.type in ("function_definition", "initializer_list") for u in above(n)):
                    kind = text(field(next(u for u in above(n) if u.type == "declaration"), "type"))
                    return Member(name, kind.split("::")[-1], True, path, n.start_byte)
        raise Wrong(f"there is no global variable `{name}`")
    if not game.classes(scope[-1]):
        raise Wrong(f"there is no class `{'::'.join(scope)}`")
    for owner in game.family(scope[-1]):
        for path, node in game.classes(owner):
            for n in own_nodes(field(node, "body")):
                if n.type == "field_identifier" and text(n) == name and declares(n):
                    return Member(name, owner, False, path, n.start_byte)
    raise Wrong(f"neither `{scope[-1]}` nor a class that it comes from has a member `{name}`")


def own_nodes(body):
    """The nodes of a class without those of a class inside it."""
    for n in body.named_children:
        if n.type not in CLASSES:
            yield n
            yield from own_nodes(n)


def declares(n):
    """Is this name the one that a declaration of a class introduces?"""
    while n.parent and n.parent.type in ("pointer_declarator", "array_declarator", "reference_declarator"):
        n = n.parent
    return bool(n.parent) and n.parent.type == "field_declaration"


def find_accessor(game, member, words, name, body):
    """The accessor of the game. Without one, `body` goes into the class."""
    owner = words.split("::")[-2] if "::" in words else ""
    seen = ""
    for path in game.with_word(name):
        for n in source.definitions(game.tree(path)):
            head = source.head(n).decode("utf-8", "replace")
            if not re.search(rf"(?<!\w){re.escape(name)}\s*\(", head) or class_of(n) != owner and not (class_of(n) == "" and re.search(rf"\b{owner}(<.*>)?::{name}\s*\(", head)):
                continue
            found = read_accessor(n, member.name)
            if found:
                return found
            seen = squeeze(n.text.decode("utf-8", "replace"))
    if not body:
        raise Wrong(f"`{name}` does more than to give or set `{member.name}`: {seen[:200]}" if seen else f"`{owner or 'the game'}` has no `{name}`. Give its code with --body to test one that you made up")
    if member.is_global:
        path, data = member.path, game.text[member.path]
        at = data.index(b"\n", data.index(b";", member.at)) + 1
        new = f"inline {body}\n"
    else:
        path, node = game.classes(owner)[0]
        at, new = field(node, "body").end_byte - 1, f"\npublic:\n\t{body}\n"
    game.text[path] = game.text[path][:at] + new.encode() + game.text[path][at:]
    game.trees.pop(path, None)
    return find_accessor(game, member, words, name, "")


def is_written(n, game):
    """Does the code change this value itself, or a part of it? A method that is not const does that too."""
    while n.parent.type == "parenthesized_expression" or n.parent.type == "field_expression" and n.parent.children[1].type == ".":
        n = n.parent
    up = n.parent
    if up.type == "call_expression" and field(up, "function") == n and n.type == "field_expression":
        return text(field(n, "field")) not in game.const_methods
    return up.type == "assignment_expression" and field(up, "left") == n or up.type == "update_expression"


def find_sites(game, member, accessor, words, reverse, own):
    """Every place where the accessor can stand, or stands with `reverse`. The compiler has not said yet which of them are of this class."""
    owner_of_accessor = words.split("::")[-2] if "::" in words else member.owner
    mine = {member.owner, owner_of_accessor}
    out = []
    for path in game.with_word(accessor.name if reverse else member.name):
        for n in walk(game.tree(path)):
            made = call_site(n, member, accessor) if reverse else member_site(n, member, accessor, game)
            if made is None:
                continue
            node, owner, new, why = made
            holder = class_of(node)
            # Its own members a class reads as they are.
            inside = owner in ("", "this->") and not member.is_global or holder in mine
            if inside and not owner and not member.is_global and holder and holder in game.bases and member.owner not in game.family(holder):
                continue  # a member of another class with the same name
            site = Site(path, node, new, why)
            if inside and not own and not why:
                site.why = "the own class"
            out.append(site)
    return out


def member_site(n, member, accessor, game):
    """(what to replace, its object, the new code, why not) when this node names the member."""
    if text(n) != member.name:
        return None
    if n.parent.type == "qualified_identifier" and field(n.parent, "name") == n:
        n = n.parent
        owner = text(n)[: -len(member.name)]
        if n.parent.type in NAMED:
            return None
    elif n.type == "field_identifier" and n.parent.type == "field_expression":
        n = n.parent
        owner = text(n)[: -len(member.name)]
    elif n.type == "identifier" and (n.parent.type not in NAMED or field(n.parent, "value") == n):
        owner = ""
    else:
        return None
    if any(is_accessor(up, member, accessor) for up in above(n)):
        return None
    up = n.parent
    if accessor.sets:
        if up.type != "assignment_expression" or field(up, "left") != n:
            return None
        why = "" if text(field(up, "operator")) == accessor.sets else f"it is written with `{text(field(up, 'operator'))}`"
        why = why or ("" if up.parent.type == "expression_statement" else "the code goes on with the value")
        return up, owner, f"{owner}{accessor.name}({text(field(up, 'right'))})", why
    if accessor.sign:
        if up.type != "pointer_expression" or text(up)[0] != accessor.sign:
            if accessor.sign == "*" and up.type == "field_expression" and up.children[1].type == "->":
                return up, owner, f"{owner}{accessor.name}().{text(field(up, 'field'))}", ""
            return None
        n = up
    return n, owner, f"{owner}{accessor.name}()", "it is written here" if accessor.gives != "reference" and is_written(n, game) else ""


def call_site(n, member, accessor):
    """The same for a call of the accessor, to put the member itself in its place."""
    g = field(n, "function") if n.type == "call_expression" else None
    if g is None or text(field(g, "field") if g.type == "field_expression" else g).split("::")[-1] != accessor.name:
        return None
    owner = text(g)[: -len(accessor.name)]
    args = [a for a in field(n, "arguments").named_children if a.type != "comment"]
    if len(args) != bool(accessor.sets):
        return None
    if accessor.sets:
        return n, owner, f"{owner}{member.name} {accessor.sets} {text(args[0])}", "" if n.parent.type == "expression_statement" else "the code goes on with the value"
    new = f"{accessor.sign}{owner}{member.name}"
    return n, owner, f"({new})" if accessor.sign and n.parent.type in ("field_expression", "subscript_expression") else new, ""


def is_accessor(n, member, accessor):
    return n.type == "function_definition" and bool(re.search(rf"(?<!\w){re.escape(accessor.name)}\s*\(", source.head(n).decode("utf-8", "replace"))) and bool(read_accessor(n, member.name))


class Mistake(NamedTuple):
    path: str
    line: int
    before: str  # the code of the line up to the mistake, as far as the compiler shows it
    after: str
    says: str


def read_mistakes(output):
    """What the compiler said, one by one."""
    out, path = [], ""
    for part in output.replace("\r", "").split("### ")[1:]:
        found = re.search(r"^#\s+(?:In|File): (\S+)", part, re.M)
        path = found[1].replace("\\", "/") if found else path
        said = re.search(r"^#\s*(\d+): (.*)\n#(\s*)Error:(\s*)\^+[^\n]*\n((?:#.*\n?)*)", part, re.M)
        if said:
            line = re.search(rf"^#\s*{said[1]}: ", part, re.M)[0]
            at = len("#" + said[3] + "Error:" + said[4]) - len(line)
            out.append(Mistake(path, int(said[1]), said[2][:at], said[2][at:], " ".join(l.strip("# ") for l in said[5].split("\n")).strip()))
    return out


class Twin:
    """The second /work, where the sources change and the game is built."""

    def __init__(self, texts, jobs):
        self.first, self.now, self.times, self.jobs = texts, {}, {}, jobs
        self.readers = defaultdict(list)  # {source or header: the objects that read it}
        name = ""
        for line in self.ninja("-t", "deps").stdout.split("\n"):
            if line[:1].strip():
                name = line.split(":")[0]
            elif line.strip() and name.endswith(".o"):
                self.readers[os.path.normpath(line.strip()).removeprefix(f"{WORK}/")].append(name)
        # With this file ninja lets the compiler name every mistake, and not only the first one. It keeps its own notes.
        (WORK / "build/all").mkdir()
        for notes in (".ninja_log", ".ninja_deps"):
            shutil.copy2(WORK / notes, WORK / "build/all")
        (WORK / "all.ninja").write_text("builddir = build/all\n" + re.sub(r"-maxerrors \d+", "-maxerrors 9999", (WORK / "build.ninja").read_text()))

    def ninja(self, *args):
        return subprocess.run(["ninja", f"-j{self.jobs}", *args], cwd=WORK, capture_output=True, text=True, errors="replace")

    def write(self, texts):
        """Makes these files so, and all others as they were, with their old time. So ninja builds only what must be new."""
        for path in {*self.now, *texts}:
            file, data = WORK / path, texts.get(path, self.first[path])
            time = self.times.setdefault(path, file.stat().st_mtime_ns)
            if file.read_bytes() != data:
                file.write_bytes(data)
            if data == self.first[path]:
                os.utime(file, ns=(time, time))
        self.now = texts

    def format(self, texts):
        """The game's format for the lines that changed. It comes before the build, because an assert holds its line number."""
        out = {}
        for path, data in texts.items():
            lines = [o for o in difflib.SequenceMatcher(None, self.first[path].split(b"\n"), data.split(b"\n"), autojunk=False).get_opcodes() if o[0] != "equal"]
            made = subprocess.run(["clang-format", "--style=file", "--fallback-style=none", *(f"--lines={a + 1}:{max(b, a + 1)}" for *_, a, b in lines), f"--assume-filename={path}"], input=data, capture_output=True, cwd=WORK)
            out[path] = made.stdout if made.returncode == 0 and lines else data
        return out

    def restore(self):
        """Puts back what the first build made."""
        first = WORK / "build/now"
        for old in first.rglob("*.*") if first.exists() else ():
            now = WORK / BUILD / old.relative_to(first)
            if not now.exists() or now.stat().st_mtime_ns != old.stat().st_mtime_ns:
                shutil.copy2(old, now)

    def compile(self, objects):
        """Compiles these objects. Answers all mistakes and the objects that have some."""
        if not objects:
            return [], []
        made = self.ninja("-f", "all.ninja", "-k", "0", *objects)
        said, mistakes = made.stdout, read_mistakes(made.stdout)
        self.restore()
        if made.returncode and not mistakes:
            raise Wrong("the game does not compile: " + said[-600:])
        failed = {name for line in re.findall(r"^FAILED: (.*)", said, re.M) for name in line.split()}
        return mistakes, [name for name in objects if name in failed] if failed & set(objects) else objects

    def objects_for(self, paths):
        """The objects that show every mistake in these files: each source, and one reader of each header. A template is only checked where it is used."""
        out = {o for p in paths if p.endswith(".cpp") or b"template" in self.first[p] for o in self.readers[p]}
        for p in paths:
            if self.readers[p] and not out & set(self.readers[p]):
                out.add(self.readers[p][0])
        return sorted(out)

    def build(self, texts, keep):
        """Builds the game with these files. Answers the score of each function, and keeps the objects in the folder `keep`."""
        self.restore()
        self.write(texts)
        # The objects have their old time back, so ninja would keep the report of the last game.
        (WORK / BUILD / "report.json").unlink(missing_ok=True)
        made = self.ninja(f"{BUILD}/report.json")
        if made.returncode:
            raise Wrong("the game does not build: " + made.stdout[-600:])
        for folder in ("src", "include"):
            shutil.copytree(WORK / BUILD / folder, WORK / keep / folder)
        return read_scores(WORK / BUILD / "report.json")


def places_of(mistake, sites, data):
    """The sites that a mistake of the compiler is about. `sites` are those of its file, with their places in `data`."""
    lines = data.split(b"\n")
    line = lines[mistake.line - 1].decode("utf-8", "replace") if mistake.line <= len(lines) else ""
    start = sum(len(l) + 1 for l in lines[: mistake.line - 1])
    here = [(s, a, b) for s, a, b in sites if a <= start + len(line.encode()) and b > start]
    for found in re.finditer(re.escape(mistake.after[:40]), line) if mistake.after else ():
        if line[: found.start()].endswith(mistake.before[-20:]):
            at = start + len(line[: found.start()].encode())
            inside = [s for s, a, b in here if a <= at < b]
            if inside:
                return inside[-1:]
    # The compiler shows a macro with its code, so the place in the line says nothing. The text at the mistake does.
    shown, at = squeeze(mistake.before), squeeze(mistake.before + mistake.after)
    named = [s for s, a, b in here if (new := squeeze(data[a:b].decode("utf-8", "replace"))) and any(m.start() <= len(shown) < m.end() for m in re.finditer(re.escape(new), at))]
    return named or [s for s, _, _ in here] or [s for s, _, _ in sites if isinstance(s, Site) and mistake.line in s.lines]


def replaced(data, sites):
    """The text with the new code of the sites, and where each one stands in it."""
    out, places, at, last = [], [], 0, 0
    for s, new in sorted(sites, key=lambda x: (x[0].start, -x[0].end)):
        if s.start < last:
            continue  # inside another site, which has the text of both
        out.append(data[last : s.start])
        at += len(out[-1])
        out.append(new.encode())
        places.append((s, at, at + len(out[-1])))
        at += len(out[-1])
        last = s.end
    return b"".join(out) + data[last:], places


class Name(NamedTuple):
    """A name in a declaration, as a place to replace."""
    start: int
    end: int


def make_public(game, member):
    """Lets every class use the member in this twin. The order of the members stays."""
    data = game.text[member.path]
    n = next(n for n in walk(game.tree(member.path)) if n.start_byte == member.at and n.type == "field_identifier")
    line = next(up for up in above(n) if up.type == "field_declaration")
    said = [text(c).rstrip(":") for c in line.parent.children if c.type == "access_specifier" and c.start_byte < n.start_byte]
    before = said[-1] if said else "private" if line.parent.parent.type == "class_specifier" else "public"
    game.text[member.path] = data[: line.start_byte] + b"public: " + data[line.start_byte : line.end_byte] + f" {before}:".encode() + data[line.end_byte :]
    game.trees.pop(member.path)


def of_this_class(game, twin, sites, name, owner):
    """Leaves out the sites that name a member of another class. With another name in the declarations of `owner`, the compiler tells which they are."""
    named = [(path, n) for path in game.with_word(name) for n in walk(game.tree(path)) if text(n) == name and introduces(n)]
    ours = [(path, Name(n.start_byte, n.end_byte)) for path, n in named if class_of(n) == owner or n.parent.type == "qualified_identifier" and re.search(rf"\b{owner}(<.*>)?::{name}$", text(n.parent))]
    if len(named) == len(ours):
        return sites
    mark, wrong, objects = f"{name}__site", set(), twin.objects_for({s.path for s in sites})
    for _ in range(MOST_ROUNDS):
        texts, places = {}, {}
        for p in {s.path for s in sites} | {path for path, _ in ours}:
            some = [(s, re.sub(rf"(?<!\w){re.escape(name)}(?!\w)", mark, s.old)) for s in sites if s.path == p and s not in wrong]
            texts[p], places[p] = replaced(game.text[p], some + [(n, mark) for path, n in ours if path == p])
        twin.write(texts)
        mistakes, objects = twin.compile(objects)
        news = {s for m in mistakes if m.path in texts and mark in m.says for s in places_of(m, places[m.path], texts[m.path]) if isinstance(s, Site)}
        if not news:
            break
        wrong |= news
    return [s for s in sites if s not in wrong]


def introduces(n):
    """Does a declaration give something this name? Then other code can mean another thing with it."""
    if n.type not in ("identifier", "field_identifier"):
        return False
    while n.parent and n.parent.type in ("pointer_declarator", "array_declarator", "reference_declarator", "init_declarator", "function_declarator", "qualified_identifier") and field(n.parent, "value") != n:
        n = n.parent
    return bool(n.parent) and n.parent.type in ("field_declaration", "declaration", "function_definition", "parameter_declaration", "optional_parameter_declaration") and field(n.parent, "default_value") != n


def put_in(game, twin, sites):
    """The files with the new code at every site that takes it. The compiler can refuse one, and then it says why."""
    objects = twin.objects_for({s.path for s in sites if not s.why})
    for _ in range(MOST_ROUNDS):
        texts = {path: data for path, data in game.text.items() if data != twin.first[path]}
        places = {}
        for path in {s.path for s in sites if not s.why}:
            texts[path], places[path] = replaced(game.text[path], [(s, whole(s, sites)) for s in sites if s.path == path and not s.why])
        twin.write(texts)
        (mistakes, objects), news = twin.compile(objects), 0
        for m in mistakes:
            for s in places_of(m, places.get(m.path, []), texts[m.path]) if m.path in texts else ():
                news += not s.why
                s.why = s.why or f"the compiler refuses it: {m.says[:120]}"
        if not mistakes:
            return twin.format(texts)
        if not news:
            raise Wrong(f"the compiler refuses {mistakes[0].path}:{mistakes[0].line}: {mistakes[0].says}")
    raise Wrong("the compiler still refuses some places")


def whole(site, sites):
    """The new code of a site, with the new code of the sites inside it."""
    for s in sites:
        if s.path == site.path and not s.why and s is not site and site.start <= s.start and s.end <= site.end and s.old in site.new:
            return site.new.replace(s.old, s.new)
    return site.new


def compare(old, new):
    """Every function whose score moved, the better ones and the worse ones. Each side is (scores, the folder with the objects)."""
    (before, _), (after, _) = old, new
    moved = [key for key in before if before[key] != after.get(key, 0.0)]
    paths = {u["name"]: Path(u["base_path"]).relative_to(f"{BUILD}/src") for u in json.loads((WORK / "objdiff.json").read_text())["units"] if u.get("base_path")}
    asked = "".join("\t".join([u, *(str(WORK / x / "src" / paths[u]) for _, x in (old, new))]) + "\n" for u in sorted({u for u, _ in moved}))
    made = subprocess.run([TOOLS / "measure", "--compare"], input=asked, capture_output=True, text=True)
    kinds = {(d["unit"], d["function"]): d["differs"] for d in map(json.loads, made.stdout.splitlines())}
    both = [{"unit": u, "function": f, "from": before[u, f], "to": after.get((u, f), 0.0), "frame_only": kinds.get((u, f)) == "stack"} for u, f in sorted(moved)]
    return [c for c in both if c["to"] > c["from"]], [c for c in both if c["to"] < c["from"]]


def name_in_source(first, around):
    """(name, class) of a definition, from the text before its body and the class around it. A nerve only names its class."""
    before, _, rest = re.sub(r"<[^<>]*>", "", first).partition("(")
    if before.strip() == "DEFINE_NERVE":
        return "execute", re.match(r"\s*(\w*)", rest)[1]
    parts = [re.findall(r"~?\w+", p) for p in before.split("::")]
    name = "operator" if "operator" in parts[-1] else (parts[-1] or [""])[-1]
    return name, parts[-2][-1] if len(parts) > 1 and parts[-2] else around


def name_in_object(symbol):
    """The same for the name that the compiler gives: ("~TFoo", "TFoo") for __dt__4TFooFv."""
    symbol = re.sub(r"^@[\d@]+@", "", symbol)
    at = symbol.find("__", 1)
    name, rest, owner = (symbol, "", "") if at < 0 else (symbol[:at], re.sub(r"^Q\d", "", symbol[at + 2 :]), "")
    while size := re.match(r"\d+", rest):
        end = size.end() + int(size[0])
        owner, rest = rest[size.end() : end].split("<")[0], rest[end:]
    return {"__ct": owner, "__dt": f"~{owner}"}.get(name, "operator" if name.startswith("__") else name), owner


def changed_functions(old, new):
    """(name, class) of each function with a line that is not in `old`, or next to one that is gone."""
    lines = set()
    for tag, _, _, a, b in difflib.SequenceMatcher(None, old.split(b"\n"), new.split(b"\n"), autojunk=False).get_opcodes():
        if tag != "equal":
            lines |= set(range(a, b)) or {a - 1, a}
    return {name_in_source(head(n).decode("utf-8", "replace"), class_of(n))
            for n in definitions(parse(mask(new))) if lines & set(range(n.start_point[0], n.end_point[0] + 1))}


def by_workers(texts, people, sources, moved=()):
    """Tells of (unit, function) if its code is not what people wrote. The function stands in the source of its unit or in a header.
    `moved` has those with another score than then: this run changed something that they use."""
    changed = {p: changed_functions(people.get(p, b""), data) for p, data in texts.items() if data != people.get(p)}

    def tell(unit, symbol):
        if (unit, symbol) in moved:
            return True
        if symbol.startswith("__sinit_"):
            return sources.get(unit) in changed
        name, owner = name_in_object(symbol)
        return any((name, x) in found for p, found in changed.items() if p == sources.get(unit) or p.endswith((".h", ".hpp")) for x in (owner, ""))
    return tell


def read_scores(path):
    """{(unit, function): score} of a report."""
    return {(u["name"], f["name"]): f.get("fuzzy_match_percent", 0.0) for u in json.loads(path.read_text())["units"] for f in u.get("functions", ())}


def judge(better, worse):
    """The verdict from the game with only the accessor against the game with only the member, and the functions that speak for and against it.

    A frame moves with any edit, so a better frame says nothing. But a function that is at 100% with the member, frame included, needs it."""
    speaks_for = [c for c in better if not c["frame_only"]]
    against = [c for c in worse if not c["frame_only"] or c["from"] == 100]
    if not against:
        return ("holds" if speaks_for else "no evidence"), speaks_for, against
    return ("exceptions" if len(speaks_for) >= FEW * len(against) else "refuted"), speaks_for, against


def tell(out, name, member):
    """The answer in words."""
    a, b = len(out["for"]), len(out["against"])
    changed = sum(s["changed"] for s in out["sites"])
    start = f"{changed} of {len(out['sites'])} places changed: {len(out['better'])} functions get better and {len(out['worse'])} worse, {len(out['reached_100'])} reach 100% and {len(out['lost_100'])} lose it. "
    start += f"With only `{name}()` in the game {a} functions are nearer to the original than with only `{member}`, and {b} are farther away. "
    if out["left_out"] is None:
        start += f"The prepared game has no copy of what people wrote ({PEOPLE}), so functions that this run changed count too. "
    elif out["left_out"]:
        start += f"{out['left_out']} more functions do not count, because they or what they use changed since people wrote them. "
    return start + {
        "refuted": "A real accessor holds everywhere, so this one is refuted. Do not keep it at the places where it helps.",
        "holds": "No function speaks against it, so the accessor holds.",
        "exceptions": "It holds with exceptions: the functions in `against` need the member itself.",
        "no evidence": "Only stack frames move, and many other edits do that too, so this is no evidence." if out["better"] or out["worse"] else "No code changes, so this is no evidence.",
    }[out["verdict"]]


def world(a, texts, twin, way):
    """The game with only the accessor (`way` is `accessor`) or only the member: (sites, files, scores)."""
    game = Game(dict(texts))
    for private in (False, True):
        if private:
            # That is our header. In the original every class may read the member, so the code must decide.
            make_public(game, member)
        member = find_member(game, a.member)
        accessor = find_accessor(game, member, a.member, a.accessor, a.body)
        sites = find_sites(game, member, accessor, a.member, way == "member", a.own)
        if all(s.why for s in sites):
            return sites, {}, None
        if not member.is_global:
            sites = of_this_class(game, twin, sites, *((member.name, member.owner) if way == "accessor" else (accessor.name, a.member.split("::")[-2])))
        files = put_in(game, twin, sites)
        if not any("private member" in s.why for s in sites):
            break
    return sites, files, twin.build(files, f"build/{way}") if files else None


def run(a):
    game = Game()
    find_accessor(Game(dict(game.text)), find_member(game, a.member), a.member, a.accessor, a.body)
    twin = Twin(game.text, a.jobs)
    now = twin.build({}, "build/now")
    # An accessor that is made up has no place yet, so the game as it is has only the member.
    worlds = {way: world(a, game.text, twin, way) for way in (("accessor",) if a.body else ("accessor", "member"))}
    put = "member" if a.reverse and not a.body else "accessor"
    sites, files, _ = worlds[put]
    # Without a place to change, a world is the game as it is.
    built = {way: (made, f"build/{way}") if made else (now, "build/now") for way, (_, _, made) in worlds.items()}
    better, worse = compare((now, "build/now"), built[put])
    both = compare(built["member"], built["accessor"]) if len(built) > 1 else (better, worse)
    left_out = None
    if (WORK / PEOPLE / "report.json").is_file():
        people = {p: (WORK / PEOPLE / p).read_bytes() for p in game.text if (WORK / PEOPLE / p).is_file()}
        sources = {u["name"]: u.get("metadata", {}).get("source_path") for u in json.loads((WORK / "objdiff.json").read_text())["units"]}
        then = read_scores(WORK / PEOPLE / "report.json")
        changed = by_workers(game.text, people, sources, {key for key in now if now[key] != then.get(key)})
        old = tuple([c for c in side if not changed(c["unit"], c["function"])] for side in both)
        left_out = sum(map(len, judge(*both)[1:])) - sum(map(len, judge(*old)[1:]))
        both = old
    verdict, speaks_for, against = judge(*both)
    out = {
        "member": a.member, "accessor": a.accessor, "put": put, "own": a.own, "invented": bool(a.body), "verdict": verdict, "text": "",
        "sites": [{"place": f"{s.path}:{s.line}", "changed": not s.why, "why": s.why or None} for s in sorted(sites, key=lambda s: (s.path, s.start))],
        "better": better, "worse": worse, "reached_100": [c for c in better if c["to"] == 100], "lost_100": [c for c in worse if c["from"] == 100],
        "for": speaks_for, "against": against, "left_out": left_out,
        "patch": "".join(make_patch(p, *(x[p].decode("utf-8", "surrogateescape") for x in (game.text, files))) for p in sorted(files) if files[p] != game.text[p]),
    }
    return out | {"text": tell(out, a.accessor, a.member.split("::")[-1])}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--member", required=True, help="`TFoo::mBar`, or a global variable such as `gpMap`")
    p.add_argument("--with", required=True, dest="accessor", help="the getter or setter, such as `getBar`")
    p.add_argument("--body", default="", help="the whole code of an accessor that the game does not have")
    p.add_argument("--reverse", action="store_true", help="put the member in the place of the accessor")
    p.add_argument("--own", action="store_true", help="also in the methods of the class itself")
    p.add_argument("--jobs", type=int, default=min(4, len(os.sched_getaffinity(0))), help="compiles at once")
    a = p.parse_args()
    if "ACCESSOR_TWIN" not in os.environ:
        os.environ["ACCESSOR_TWIN"] = "1"
        os.execvp("unshare", ["unshare", "--user", "--map-root-user", "--mount", "sh", str(HERE / "twin.sh"), sys.executable, __file__, *sys.argv[1:]])
    try:
        print(json.dumps(run(a), ensure_ascii=False))
    except Wrong as e:
        print(json.dumps({"error": str(e)}, ensure_ascii=False))
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
