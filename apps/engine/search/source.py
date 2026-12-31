"""The C++ side of search: finds the function, cuts the file down to it, and asks the compiler for types. No edits here."""
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path
from typing import NamedTuple

sys.path.append(str(Path(__file__).resolve().parent / "tree"))
import tree_sitter
import tree_sitter_cpp

LANGUAGE = tree_sitter.Language(tree_sitter_cpp.language())
# A deleted statement leaves this white space, so that `tidy` finds its line.
GONE = b"\f"


PARSER = tree_sitter.Parser(LANGUAGE)


def parse(data):
    return PARSER.parse(data).root_node


def mask(data, known=("VERSION_GMSJ01", "GEKKO", "__cplusplus", "__MWERKS__")):
    """The file with white space in place of `#` lines and of the code that they switch off, because the parser reads both sides."""
    out, stack = [], [True]
    lines = data.split(b"\n")
    running = False  # a directive that goes on after a backslash
    for line in lines:
        found = re.match(rb"\s*#\s*(\w*)\s*(.*)", line)
        if found and not running:
            word, rest = found[1], found[2].decode("utf-8", "replace")
            if word in (b"if", b"ifdef", b"ifndef"):
                stack.append(holds(word.decode(), rest, known))
            elif word in (b"else", b"elif") and len(stack) > 1:
                stack[-1] = not stack[-1] if word == b"else" or stack[-1] else holds("if", rest, known)
            elif word == b"endif" and len(stack) > 1:
                stack.pop()
        hide = found or running or not all(stack)
        running = bool(found or running) and line.rstrip().endswith(b"\\")
        out.append(b" " * len(line) if hide else line)
    return b"\n".join(out)


def holds(word, rest, known):
    rest = re.sub(r"/[/*].*", "", rest).strip()
    if word != "if":
        return (rest in known) == (word == "ifdef")
    rest = re.sub(r"defined\s*\(?\s*(\w+)\s*\)?", lambda m: str(int(m[1] in known)), rest)
    rest = re.sub(r"\b[A-Za-z_]\w*", "0", rest).replace("&&", " and ").replace("||", " or ")
    rest = re.sub(r"!(?!=)", " not ", rest)
    try:
        return bool(eval(rest, {"__builtins__": {}})) if re.fullmatch(r"[\d\s()<>=!+*-]*(?:(?:and|or|not|[\d\s()<>=!+*-])*)", rest) else True
    except (SyntaxError, TypeError):
        return True


def text(node):
    return node.text.decode("utf-8", "replace") if node else ""


def squeeze(s):
    """The code without white space that has no meaning."""
    return re.sub(r"\s*(\W)\s*", r"\1", re.sub(r"\s+", " ", s)).strip()


def walk(node):
    yield node
    for child in node.named_children:
        yield from walk(child)


def above(node):
    while node.parent:
        node = node.parent
        yield node


def apply(data, patches):
    for start, end, new in sorted(patches, key=lambda p: (p[0], p[1]), reverse=True):
        data = data[:start] + new + data[end:]
    return data


def head(definition):
    """A definition without its body."""
    body = definition.child_by_field_name("body")
    return definition.text[: body.start_byte - definition.start_byte] if body else definition.text


def definitions(root):
    out, todo = [], [root]
    while todo:
        node = todo.pop()
        if node.type == "function_definition":
            if node.child_by_field_name("body"):
                out.append(node)
        elif node.type != "compound_statement":
            todo.extend(node.children)
    return out


def find_function(root, symbol, lines):
    """The definition that made `symbol`. `lines` are the source lines that the compiler gave to its instructions."""
    name = symbol.split("__")[0]
    owner = re.match(r"(?:.*?__)?(?:Q\d)?\d+([A-Za-z_]\w*)", symbol)
    owner = owner[1] if owner else ""
    # The name or the class must be there. A function of a header has line numbers too, and here they are lines of another function.
    best, most = None, 1
    for node in definitions(root):
        first = head(node).decode("utf-8", "replace")
        inside = sum(node.start_point[0] < n <= node.end_point[0] + 1 for n in lines)
        words = set(re.findall(r"\w+", first))
        points = inside / 1000 + 2 * (name in words) + max([len(w) / 100 + 1 for w in words if len(w) > 3 and w in owner], default=0)
        points += symbol.startswith(("__ct", "__dt")) and bool(re.search(r"(\w+)::~?\1\b", first))
        if inside and points > most:
            best, most = node, points
    return best


def helpers(root, target, pasted):
    """The other functions of the file whose code the compiler puts into the target."""
    names = {x.split("__")[0] for x in pasted}
    return [d for d in definitions(root) if d != target and names & set(re.findall(r"\w+", head(d).decode("utf-8", "replace").split("(")[0].split("::")[-1]))]


def cut(data, root, keep):
    """The file with the other functions left out: nothing else is compiled, so a try is faster. Lines keep their numbers."""
    patches = []
    for node in definitions(root):
        first = head(node)
        if node in keep or re.search(rb"\binline\b", first) or any(a.type in ("class_specifier", "struct_specifier", "template_declaration") for a in above(node)):
            continue
        own = data[node.start_byte : node.end_byte]
        if len(re.findall(rb"(?m)^\s*#\s*if", own)) != len(re.findall(rb"(?m)^\s*#\s*endif", own)):
            continue
        gap = b"\n" * own.count(b"\n")
        nerve = re.match(rb"\s*DEFINE_NERVE\((\w+)", first)
        if nerve:
            gap = b"DEFINE_NERVE_INSTANCE(" + nerve[1] + b")" + gap
        elif b"::" not in first.split(b"(")[0] and b"operator" not in first and b"(" in first and not first.startswith(b"DEFINE"):
            gap = first.split(b"{")[0].rstrip().replace(b"\n", b" ") + b";" + gap
        patches.append((node.start_byte, node.end_byte, gap))
    return apply(data, patches)


BASIC = {
    "unsigned long long": "u64", "long long": "s64", "unsigned long": "u32", "unsigned int": "u32", "unsigned short": "u16",
    "unsigned char": "u8", "signed char": "s8", "long": "s32", "short": "s16", "float": "f32", "double": "f64",
}


def spell(name):
    """A type as the compiler prints it, in the words of the game's source. "" when it has no plain spelling."""
    for long, short in BASIC.items():
        name = re.sub(rf"\b{long}\b", short, name)
    name = re.sub(r"\s*([*&])", r"\1", name).strip()
    if re.fullmatch(r"(const )?f32( ?\(\*\)\[4\]|\[3\]\[4\]| \[3\]\[4\])", name):
        return "MtxPtr"
    array = re.fullmatch(r"([^\[\]()]+?) ?\[\d*\]", name)
    if array:
        name = array[1] + "*"
    if re.search(r"[()\[\]@$]", name) or name in ("void", ""):
        return ""
    return name.replace("> >", "> >").replace(",", ", ").replace(",  ", ", ")


PROBE = "SearchProbe"


def probe(data, wanted):
    """The function with one wrong reference for each wanted (place, expression), and {line: expression}. Lines count from 0.

    `SearchProbe& p = (expression);` makes the compiler say the type of the expression in its error."""
    at = defaultdict(list)
    for place, code in wanted:
        at[place].append(code)
    out, lines, last, line = [], {}, 0, 0
    for place in sorted(at):
        out.append(data[last:place] + b"\nstruct SearchProbe { int z; };\n" if last == 0 else data[last:place] + b"\n")
        line += out[-1].count(b"\n")
        for code in at[place]:
            out.append(b"{ SearchProbe& p = (" + re.sub(r"\s+", " ", code).encode() + b"); }\n")
            lines[line] = code
            line += 1
        last = place
    return b"".join(out) + data[last:], lines


def read_probes(messages, lines):
    """{expression: type} from the messages of the compiler."""
    out = {}
    for part in messages.replace("\r", "").split("### ")[1:]:
        found = re.search(r"^#\s+(\d+): .*?\n#\s+Error:\s*\^\n(.*)", part, re.S | re.M)
        if not found or int(found[1]) not in lines:
            continue
        said = " ".join(l.lstrip("# ").strip() for l in found[2].split("\n") if l.startswith("#"))
        kind = re.search(r"'([^']+)' to '[^']*SearchProbe", said)
        if kind:
            out[squeeze(lines[int(found[1])])] = spell(kind[1])
    return {k: v for k, v in out.items() if v}


def headers(folder):
    return [path.read_text(errors="replace") for top in ("include", "libs") for path in sorted(Path(folder, top).rglob("*.h*"))]


class Inline(NamedTuple):
    """An inline function that only gives or sets something: `name(params) { return body; }`."""
    name: str
    params: tuple
    gives: bool
    body: object  # the expression, as a tree
    more: tuple = ()  # what the statements after the first one do


def read_inlines(texts):
    """The small inline functions of the headers, by name."""
    form = re.compile(r"\b([a-zA-Z_]\w*)\s*\(([^(){};]*)\)\s*(?:const)?\s*\{\s*(return\b)?\s*([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}")
    found = {}
    for source in texts:
        for name, params, gives, body in form.findall(re.sub(r"//[^\n]*|/\*.*?\*/", "", source, flags=re.S)):
            params = [p for p in params.split(",") if p.strip() not in ("", "void")]
            names = tuple(re.sub(r"=.*", "", p, flags=re.S).split()[-1].lstrip("*&") for p in params)
            body = body.strip()
            if len(params) < 4 and all(re.fullmatch(r"\w+", n) for n in names) and len(body) < 200 and "delete" not in body and "new " not in body:
                found[name, names, bool(gives), squeeze(body.replace("this->", ""))] = body.replace("this->", "")
    out = defaultdict(list)
    for (name, names, gives, _), code in found.items():
        # Each one alone: what the parser cannot read would swallow its neighbours.
        node = parse(f"void f() {{ {' '.join(code.split())} }}".encode()).children[0]
        body = node.child_by_field_name("body")
        inside = body.named_children if body and not node.has_error else []
        if inside and all(x.type in ("expression_statement", "if_statement") and x.named_children for x in inside) and not (gives and len(inside) > 1) and "return" not in text(body):
            first, *more = (x if x.type == "if_statement" else x.named_children[0] for x in inside)
            out[name].append(Inline(name, names, gives, first, tuple(more)))
    return out


def read_params(texts):
    """The names of the parameters of each function in the headers: {(name, count): names}.

    Two functions with one name and other parameters, such as `set`, say nothing."""
    # A name such as `value` does not say what a value holds.
    plain = r"(?:param|unk|arg|val|value|other|src|dst|ptr|data|tmp|local)_?[0-9A-F]*|[a-z]\d?_?"
    out = defaultdict(set)
    for source in texts:
        for name, params in re.findall(r"\b([A-Za-z_]\w*)\s*\(([^(){};]+)\)\s*(?:const)?\s*[;{=]", source):
            names = tuple(re.sub(r"=.*", "", p, flags=re.S).split()[-1].lstrip("*&") if len(p.split()) > 1 else "" for p in params.split(","))
            if all(re.fullmatch(r"[a-z]\w*", n) and not re.fullmatch(plain, n) for n in names):
                out[name, len(names)].add(names)
    return {k: next(iter(v)) for k, v in out.items() if len(v) == 1}


def count_words(folder):
    """How often the source files below `folder` use each word. A call counts as `word(`."""
    out = Counter()
    for path in Path(folder).rglob("*.cpp"):
        out.update(re.findall(r"[A-Za-z_]\w*\(?", path.read_text(errors="replace")))
    return out
