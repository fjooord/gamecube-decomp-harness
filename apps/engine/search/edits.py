"""Small source edits that a person would make. Each one has a cost: how far it is from what one writes first.

An edit is right when it gives the code of the original, so an edit here does not have to prove that the meaning stays.
It must look natural. Nothing here adds casts that do nothing, `volatile`, extra scopes, copies of a parameter or unused variables.
"""
import re
from collections import defaultdict
from functools import cached_property
from itertools import permutations
from typing import NamedTuple

import source
from source import GONE, above, squeeze, text, walk


class Edit(NamedTuple):
    cost: float
    label: str
    patches: tuple  # (start, end, new bytes) in the function
    where: int = 0  # which of the functions that search may edit
    adds: bool = False  # does it declare one variable more, or copy one more value?


WHOLE = {"int": 32, "s32": 32, "u32": 33, "s16": 16, "u16": 17, "u8": 9, "s8": 8, "bool": 9, "BOOL": 32, "short": 16, "long": 32, "char": 8, "size_t": 33}
REAL = {"f32", "f64", "float", "double"}
SIGNED = ("s32", "u32", "s16", "u16", "u8", "s8")
RANK = {"||": 3, "&&": 4, "|": 5, "^": 6, "&": 7, "==": 8, "!=": 8, "<": 9, ">": 9, "<=": 9, ">=": 9, "<<": 10, ">>": 10, "+": 11, "-": 11, "*": 12, "/": 12, "%": 12}
FLIP = {"<": ">", ">": "<", "<=": ">=", ">=": "<=", "==": "==", "!=": "!="}
OPPOSITE = {"<": ">=", ">": "<=", "<=": ">", ">=": "<", "==": "!=", "!=": "=="}
KEYWORDS = set("int long short char bool float double void if else for while do switch case default return this new delete class struct union enum operator".split())


def field(node, name):
    return node.child_by_field_name(name) if node else None


def rank(node):
    """How tightly an expression holds together, as C++ ranks its operators."""
    kind = node.type
    if kind == "binary_expression":
        return RANK.get(text(field(node, "operator")), 1)
    return {"comma_expression": 0, "assignment_expression": 1, "conditional_expression": 2, "cast_expression": 14, "unary_expression": 14,
            "pointer_expression": 14, "update_expression": 14, "new_expression": 14, "delete_expression": 14}.get(kind, 16)


def needed(node):
    """The lowest rank that can stand in the place of `node` without brackets."""
    up = node.parent
    if up.type == "binary_expression":
        return RANK.get(text(field(up, "operator")), 1) + (field(up, "right") == node)
    if up.type in ("field_expression", "subscript_expression", "call_expression") and up.named_children[0] == node:
        return 15
    if up.type in ("unary_expression", "pointer_expression", "cast_expression", "update_expression"):
        return 14
    return 3 if up.type == "conditional_expression" else 1


def fit(code, strength, node):
    return code if strength >= needed(node) else f"({code})"


def inner(node):
    while node and node.type in ("parenthesized_expression", "condition_clause") and len(node.named_children) == 1:
        node = node.named_children[0]
    return node


def short(node_or_text):
    s = " ".join((node_or_text if isinstance(node_or_text, str) else text(node_or_text)).split())
    return s if len(s) <= 60 else s[:57] + "..."


def assignment(statement, sign="="):
    """The assignment of a statement that is nothing else."""
    if statement and statement.type == "expression_statement" and statement.named_children:
        a = statement.named_children[0]
        if a.type == "assignment_expression" and (sign is None or text(field(a, "operator")) == sign):
            return a


def is_literal(node):
    node = inner(node)
    return node.type in ("number_literal", "true", "false", "null", "char_literal", "string_literal") or text(node) in ("nullptr", "NULL", "TRUE", "FALSE") \
        or (node.type == "unary_expression" and is_literal(field(node, "argument"))) or bool(re.fullmatch(r"[A-Z][A-Z0-9_]+", text(node)))


def calls(node):
    return [x for x in walk(node) if x.type == "call_expression"]


def changes_things(node):
    """Can the statement do more than set variables? Calls that only read are fine."""
    return any(not re.match(r"(?:.*(?:\.|->|::))?_?(get|is|has|check|SMS_?Get|abs|fabs|sqrt)", text(field(c, "function"))) for c in calls(node))


def written(node):
    """What a statement declares or assigns, as text."""
    out = set()
    for x in walk(node):
        if x.type == "assignment_expression":
            out.add(squeeze(text(field(x, "left"))))
        elif x.type == "update_expression":
            out.add(squeeze(text(field(x, "argument"))))
        elif x.type == "declaration":
            out |= {text(name_of(d)) for d in x.children_by_field_name("declarator") if name_of(d)}
    return out


def name_of(declarator):
    node = declarator
    while node and node.type != "identifier":
        node = field(node, "declarator") or (node.named_children[-1] if node.type in ("reference_declarator", "parenthesized_declarator") and node.named_children else None)
    return node


def independent(a, b):
    """Can two statements that follow each other change places?"""
    if changes_things(a) and changes_things(b):
        return False
    for x, y in ((a, b), (b, a)):
        there = squeeze(text(y))
        if any(re.search(rf"(?<![\w.>]){re.escape(w)}(?!\w)", there) for w in written(x)):
            return False
    return not any(x.type in ("return_statement", "break_statement", "continue_statement", "goto_statement", "labeled_statement") for s in (a, b) for x in walk(s))


class Variable(NamedTuple):
    name: str
    kind: str  # its type, as the source writes it, with the & or *
    node: object  # the declaration, or None for a parameter
    scope: object
    value: object  # what it starts with, or None
    uses: list


class Function:
    """One definition as text, with what the edits need to know about it."""

    def __init__(self, data, types, inlines):
        self.data, self.types, self.inlines = data, types, inlines
        root = source.parse(data)
        self.node = next((n for n in source.definitions(root)), None)
        self.body = field(self.node, "body")
        self.nodes = list(walk(self.body)) if self.body else []
        self.words = set(re.findall(r"\w+", data.decode("utf-8", "replace")))

    @cached_property
    def variables(self):
        uses = defaultdict(list)
        for n in self.nodes:
            if n.type == "identifier":
                uses[text(n)].append(n)
        out = []
        declarator = field(self.node, "declarator")
        while declarator and declarator.type != "function_declarator":
            declarator = field(declarator, "declarator") or (declarator.named_children[-1] if declarator.named_children else None)
        params = field(declarator, "parameters")
        for p in params.named_children if params else []:
            name = name_of(field(p, "declarator"))
            if name:
                kind = (p.text[: name.start_byte - p.start_byte]).decode().strip()
                out.append(Variable(text(name), kind, None, self.body, None, uses[text(name)]))
        for n in self.nodes:
            ds = n.children_by_field_name("declarator") if n.type == "declaration" else []
            if len(ds) != 1 or n.parent.type not in ("compound_statement", "for_statement", "case_statement"):
                continue
            name = name_of(ds[0])
            inside = field(ds[0], "declarator") if ds[0].type == "init_declarator" else ds[0]
            if not name or "[" in text(inside) or "(" in text(inside) or ds[0].type == "function_declarator":
                continue
            kind = squeeze_type(n.text[: name.start_byte - n.start_byte].decode())
            if re.search(r"\b(static|extern|volatile|register)\b", kind):
                continue
            mine = [u for u in uses[text(name)] if n.end_byte <= u.start_byte < n.parent.end_byte]
            out.append(Variable(text(name), kind, n, n.parent, field(ds[0], "value") if ds[0].type == "init_declarator" else None, mine))
        return out

    def variable(self, name):
        return next((v for v in self.variables if v.name == name), None)

    def type_of(self, node):
        node = inner(node)
        if node.type == "identifier" and self.variable(text(node)):
            return self.variable(text(node)).kind.replace("&", "").strip()
        if node.type == "number_literal":
            return "f32" if text(node)[-1:] in "fF" and "." in text(node) else "f64" if "." in text(node) else "int"
        return self.types.get(squeeze(text(node)), "")

    def blocks(self):
        for n in self.nodes:
            if n.type in ("compound_statement", "case_statement"):
                kids = [k for k in n.named_children if k.type != "comment"]
                if n.type == "case_statement" and field(n, "value"):
                    kids = kids[1:]
                yield n, kids

    def fresh(self, node, block):
        """A name for the value of an expression in `block`, from the member or function that gives it. "" when nothing gives one."""
        guesses = (*guess_names(node, self.types.get(squeeze(text(node)), "")), *self.role(node))
        names = [n for n in dict.fromkeys(guesses) if n and n not in KEYWORDS and not re.fullmatch(r"[a-z]?\d+", n)]
        return next((n for n in names if self.is_free(n, block)), next((n + "2" for n in names[:1] if n + "2" not in self.words), ""))

    def is_free(self, name, block):
        """Can a new variable of `block` have this name? Also when only blocks beside it use the name for their own variable."""
        if name not in self.words:
            return True
        beside = [v.scope for v in self.variables if v.name == name and v.node and (v.scope.end_byte <= block.start_byte or block.end_byte <= v.scope.start_byte)]
        uses = [n for n in self.nodes if n.type in ("identifier", "field_identifier") and text(n) == name]
        return bool(beside) and all(any(b.start_byte <= u.start_byte < b.end_byte for b in beside) for u in uses)

    def role(self, node):
        """A name from what the code does with a value: the parameter or the member that takes it."""
        up = node.parent
        while up and up.type == "parenthesized_expression":
            node, up = up, up.parent
        if up and up.type == "argument_list" and up.parent.type == "call_expression":
            name = parts_of(up.parent)[1].split("::")[-1]
            names = self.inlines.params.get((name, len(up.named_children)))
            if names:
                yield names[up.named_children.index(node)]
        elif up and up.type == "assignment_expression" and field(up, "right") == node:
            to = field(up, "left")
            yield from (n for n in guess_names(to, "") if not n.startswith("unk"))


def squeeze_type(kind):
    return re.sub(r"\s*([*&])\s*", r"\1", " ".join(kind.split()))


def low(name):
    """`mGroundHeight` -> `groundHeight`, `SMS_GetMarioPos` -> `marioPos`."""
    name = re.sub(r"^(?:SMS_?|MSG?|Ms|J3D|JKR|TV?|gp|g|s)(?=[A-Z])", "", name)
    name = re.sub(r"^(?:get|Get|calc|m)(?=[A-Z])", "", name)
    name = re.sub(r"^(?:mSL|SL)(?=[A-Z])", "", name)
    start = re.match(r"[A-Z]+(?=[A-Z][a-z])|[A-Z]+$|[A-Z]", name)
    return name[: start.end()].lower() + name[start.end():] if start else name


def guess_names(node, kind):
    node = inner(node)
    if kind == "MtxPtr" and node.type != "call_expression":
        yield from (n for n in guess_names(node, "") if n)
        yield "mtx"
    if node.type == "call_expression":
        f = field(node, "function")
        last = text(field(f, "field")) if f.type == "field_expression" else text(f).split("::")[-1]
        if last == "get" and f.type == "field_expression":
            yield from guess_names(field(f, "argument"), "")
        elif re.match(r"(is|has|check)[A-Z]", last):
            yield last
        elif not re.search(r"[<(]", last):
            yield low(last)
    elif node.type == "field_expression":
        last, owner = text(field(node, "field")), field(node, "argument")
        if last in ("x", "y", "z", "r", "g", "b", "a", "value"):
            for name in guess_names(owner, ""):
                yield name + (last.upper() if last != "value" else "")
            if owner.type == "this":
                yield last
        elif not last.startswith("unk"):
            yield low(last)
            for name in guess_names(owner, "") if owner.type != "this" else ():
                yield name + low(last)[:1].upper() + low(last)[1:]
    elif node.type == "identifier":
        if not text(node).startswith("unk"):
            yield low(text(node))
    elif node.type == "subscript_expression":
        for name in guess_names(field(node, "argument"), ""):
            yield re.sub(r"(?<=[a-z])(?:List|Array|Tbl|Table|(?<!s)s)$", "", re.sub(r"ies$", "y", name))
    elif node.type in ("pointer_expression", "cast_expression"):
        yield from guess_names(field(node, "argument") or field(node, "value"), "")
    elif node.type == "binary_expression" and text(field(node, "operator")) == "-":
        ends = [re.search(r"(?:\.|->)([xyz])$", text(inner(field(node, s)))) for s in ("left", "right")]
        if all(ends) and ends[0][1] == ends[1][1]:
            yield "d" + ends[0][1]
            yield "diff" + ends[0][1].upper()
    if node.parent and node.parent.type == "subscript_argument_list" or (node.parent and node.parent.type == "subscript_expression" and field(node.parent, "argument") != node):
        yield "index"
    # A pointer or an object can carry the name of its class.
    owner = re.fullmatch(r"(?:const )?(?:\w+::)*(\w+?)(?:<.*>)?[*&]*", kind)
    if owner and kind and owner[1] not in WHOLE and owner[1] not in REAL and not owner[1].startswith("TVec") and owner[1] != "Vec":
        yield low(owner[1])


class Inlines:
    """The inline functions by name, and by the kind and one word of their body, to find those that a piece of code could call."""

    def __init__(self, found, params, words):
        self.by_name, self.params = found, params
        self.words = words  # how often the source files of the game use each word, and `word(` for a call
        self.by_shape = defaultdict(list)
        for many in found.values():
            for one in many:
                words = [text(x) for x in walk(one.body) if x.type in ("identifier", "field_identifier") and text(x) not in one.params]
                # `a > b ? a : b` has only its parameters.
                if words or one.body.type == "conditional_expression":
                    self.by_shape[one.body.type, max(words, key=len, default="")].append(one)
        # What a getter gives after all: `SMS_GetMarioX()` and `SMS_GetMarioPos().x` are both `gpMarioPos->x`.
        self.by_end = defaultdict(set)
        for many in found.values():
            for one in many:
                if one.gives and not one.params and not one.more:
                    self.by_end[self.end(one.body)].add(one.name)


    def rare(self, one, other):
        """0 when the game always writes `one` where it could write `other`, and 1 when it never does."""
        a, b = self.words.get(one, 0), self.words.get(other, 0)
        return b / (a + b) if a + b else 0

    def end(self, node, depth=0):
        """The code with the bodies of the getters in it, as far as they are clear."""
        code, patches = node.text, []
        if depth < 4:
            for call in walk(node):
                if call.type != "call_expression" or any(p[0] <= call.start_byte - node.start_byte < p[1] for p in patches):
                    continue
                owner, name, args = parts_of(call)
                bodies = {squeeze(text(o.body)) for o in self.by_name.get(name, ()) if o.gives and not o.params}
                if args or len(bodies) != 1:
                    continue
                one = next(o for o in self.by_name[name] if o.gives and not o.params)
                inside = self.end(one.body, depth + 1)
                if re.fullmatch(r"[&*]?\w+(?:(?:\.|->)\w+)*", inside):
                    sign = inside[0] if inside[0] in "&*" else ""
                    patches.append((call.start_byte - node.start_byte, call.end_byte - node.start_byte, (f"({sign}{owner}{inside[1:]})" if sign else owner + inside).encode()))
        code = squeeze(source.apply(code, patches).decode("utf-8", "replace"))
        return re.sub(r"\((\w+)\)", r"\1", re.sub(r"\(\*([\w.>-]+)\)\.", r"\1->", code))


def all_edits(f, frame=False):
    """Every edit of the function, the natural ones first. Two edits with the same result count once.

    With `frame` only the kinds that say something about the stack frame: the calls and the variables of the source. Many other edits,
    such as `if (isDead() != false)`, also take room there. They would match, and nobody wrote them."""
    out, seen, numbers = [], {f.data}, defaultdict(int)
    makers = (declaration_edits, later_edits, form_edits, inline_edits, block_edits, pointer_tests, vector_edits, vector_steps, assign_edits) if frame else (
        declaration_edits, statement_edits, later_edits, other_name_edits, value_edits, place_edits, form_edits, step_edits, operand_edits, pointer_edits, assign_edits,
        constant_edits, chain_edits, type_edits, inline_edits, block_edits, vector_edits, vector_steps, loop_edits, choice_edits, branch_edits)
    for e in sorted((e for make in makers for e in make(f)), key=lambda e: e.cost):
        spans = sorted(p[:2] for p in e.patches)
        if any(a[1] > b[0] for a, b in zip(spans, spans[1:])) or frame and ".value` in place of" in e.label:
            continue
        new = source.apply(f.data, e.patches)
        if new in seen:
            continue
        seen.add(new)
        numbers[e.label] += 1
        if numbers[e.label] > 1:
            e = e._replace(label=f"{e.label} ({numbers[e.label]})")
        out.append((e, new))
    return out


def swap_value(node, code, strength):
    """Other code in the place of a value. Brackets around it go when the new code needs none."""
    up = node.parent
    if up.type == "parenthesized_expression" and strength >= needed(up):
        return put(up, code)
    return put(node, fit(code, strength, node))


def put(node, code):
    return node.start_byte, node.end_byte, code.encode() if isinstance(code, str) else code


def before(node, code):
    return node.start_byte, node.start_byte, (code + " ").encode()


def gone(node):
    return node.start_byte, node.end_byte, GONE


def declaration_edits(f):
    """Declarations in another order."""
    return (e for e in order_edits(f) if e.label.startswith("declare "))


def statement_edits(f):
    """Statements in another order."""
    return (e for e in order_edits(f) if e.label.startswith("put "))


def order_edits(f):
    for block, kids in f.blocks():
        for i, s in enumerate(kids):
            if s.type.startswith("preproc"):
                continue
            is_plain = s.type in ("declaration", "expression_statement")
            for j in range(i - 1, max(i - 13, -1), -1):
                q = kids[j]
                if q.type.startswith("preproc") or not independent(q, s):
                    break
                far = i - j
                if s.type == q.type == "declaration" or (is_plain and far <= 4) or far == 1:
                    what = f"declare `{', '.join(sorted(written(s)))}`" if s.type == "declaration" else f"put `{short(s)}`"
                    where = f"`{', '.join(sorted(written(q)))}`" if q.type == "declaration" else f"`{short(q)}`"
                    yield Edit(1 + 0.05 * far + 0.5 * (s.type != "declaration"), f"{what} before {where}", (before(q, text(s)), gone(s)))


def later_edits(f):
    """A declaration right before its first use, or in the only block that uses it."""
    for v in f.variables:
        if not v.node or not v.uses or v.scope.type not in ("compound_statement", "case_statement"):
            continue
        kids = [k for k in v.scope.named_children if k.type != "comment"]
        at = kids.index(v.node)
        first = next((k for k in kids[at + 1:] if k.start_byte <= v.uses[0].start_byte < k.end_byte), None)
        if first is None:
            continue
        if kids.index(first) > at + 1:
            yield Edit(1.1, f"declare `{v.name}` right before its first use", (gone(v.node), before(first, text(v.node))))
        home = next((a for a in above(v.uses[0]) if a.type == "compound_statement" and all(a.start_byte < u.start_byte < a.end_byte for u in v.uses)), None)
        if home and home != v.scope:
            inside = next(k for k in home.named_children if k.type != "comment")
            yield Edit(1.3, f"declare `{v.name}` inside the block that uses it", (gone(v.node), before(inside, text(v.node))))


def other_name_edits(f):
    """Two names hold the same value: `mOwner = owner;` or `f32 x = mScale;`. Use the other one, in one place or in all."""
    same = [(v.node, v.name, v.value, v.scope) for v in f.variables if v.node and v.value and v.value.type not in ("argument_list", "initializer_list") and v.scope.type != "for_statement"]
    for block, kids in f.blocks():
        for s in kids:
            a = assignment(s)
            if a and field(a, "right").type in ("identifier", "field_expression") and not is_literal(field(a, "right")):
                same.append((s, squeeze(text(field(a, "left"))), field(a, "right"), block))
    for made, name, value, block in same:
        code = squeeze(text(value))
        if is_literal(value) or value.type not in ("identifier", "field_expression", "call_expression", "subscript_expression", "pointer_expression", "cast_expression"):
            continue
        for old, new in ((name, text(value)), (code, name)):
            strength = 16 if new == name else rank(value)
            spots = [x for x in f.nodes if made.end_byte <= x.start_byte < block.end_byte and x.type in ("identifier", "field_expression", "call_expression", "subscript_expression", "pointer_expression", "cast_expression")
                     and squeeze(text(x)) == old and not is_changed(x) and not (x.type == "identifier" and x.parent.type in ("init_declarator", "declaration"))][:8]
            # A long expression does not stand there twice.
            for x in spots if len(new) < 60 else ():
                yield Edit(1.6, f"use `{short(new)}` in place of `{short(old)}` in `{short(x.parent)}`", (put_value(x, new, strength),))
            if len(spots) > 1 and not (old == name and made.type == "declaration"):
                yield Edit(1.3, f"use `{short(new)}` in place of `{short(old)}` in {len(spots)} places", tuple(put_value(x, new, strength) for x in spots))


def value_edits(f):
    """A name for a value: a member, a getter or an element that is read into a variable or a reference."""
    local = {v.name for v in f.variables}
    places = defaultdict(list)
    for n in f.nodes:
        if n.type not in ("field_expression", "call_expression", "subscript_expression", "identifier", "binary_expression", "pointer_expression", "cast_expression"):
            continue
        up = n.parent
        if n.type == "identifier" and (text(n) in local or up.type in ("qualified_identifier", "init_declarator", "declaration", "template_function")):
            continue
        if up.type == "call_expression" and field(up, "function") == n or is_literal(n) or any(a.type == "case_statement" and field(a, "value") == n for a in above(n)):
            continue
        # The address of a variable needs no name of its own.
        if n.type == "pointer_expression" and text(n)[0] == "&" and text(field(n, "argument")) in local:
            continue
        kind = f.types.get(squeeze(text(n)), "")
        if kind:
            places[squeeze(text(n))].append(n)
    for code, nodes in places.items():
        kind, n = f.types[code], nodes[0]
        # The innermost block that holds all of them, and each one alone.
        groups = {}
        for block, kids in f.blocks():
            inside = [x for x in nodes if block.start_byte < x.start_byte < block.end_byte]
            if len(inside) > 1:
                groups[tuple(x.start_byte for x in inside)] = (inside, kids)
            for k in kids:
                here = [x for x in inside if k.start_byte <= x.start_byte < k.end_byte]
                if len(here) > 1:
                    groups.setdefault(tuple(x.start_byte for x in here), (here, kids))
            for x in inside:
                groups[(x.start_byte,)] = ([x], kids)
        for inside, kids in groups.values():
            # One value must not have two spellings in one statement.
            if len(inside) < len(nodes) and {statement_of(x) for x in inside} & {statement_of(x) for x in nodes if x not in inside}:
                continue
            first = next((k for k in kids if k.start_byte <= inside[0].start_byte < k.end_byte), None)
            if first is None or first.type in ("case_statement",) or any(a.type == "for_statement" and a.end_byte <= first.end_byte and names_declared(a) & names_used(n) for x in inside for a in above(x)):
                continue
            name = f.fresh(n, first.parent)
            if name:
                yield from name_value(f, code, kind, name, inside, first)


def statement_of(node):
    return next((a for a in above(node) if a.type in ("expression_statement", "declaration", "return_statement", "condition_clause")), None)


def names_declared(loop):
    start = field(loop, "initializer")
    return written(start) if start and start.type == "declaration" else set()


def names_used(node):
    return {text(x) for x in walk(node) if x.type == "identifier"}


def name_value(f, code, kind, name, nodes, first):
    n = nodes[0]
    once = len(nodes) == 1
    up = n.parent
    if once and (up.type == "init_declarator" or up.type == "expression_statement" or (assignment(first) and field(assignment(first), "right") == n and field(assignment(first), "left").type == "identifier")):
        return
    is_set = [x.parent.type == "assignment_expression" and field(x.parent, "left") == x or x.parent.type == "update_expression" for x in nodes]
    under = [x.parent.type == "pointer_expression" and text(x.parent)[0] == "&" for x in nodes]
    place = n.type in ("field_expression", "subscript_expression", "identifier", "pointer_expression")
    times = "" if once else f", used {len(nodes)} times"
    cost = (1.5 if once else 1) + 0.5 * (n.type == "binary_expression") + 0.5 * (n.type == "identifier") + 0.7 * name.endswith("2")
    # Two variables for one value look odd.
    cost += 2 * any(v.value and squeeze(text(v.value)) == code and v.scope.start_byte <= first.start_byte < v.scope.end_byte for v in f.variables)
    base = kind.replace("const ", "")
    simple = base.endswith("*") or base in WHOLE or base in REAL or base == "MtxPtr" or (f.type_of(n) and re.fullmatch(r"E\w+", base))
    code = " ".join(text(n).split())

    def named(kind, value, label, more, use=name, strength=16):
        gap = "" if kind[-1] in "*&" else " "
        return Edit(cost + more, label, (before(first, f"{kind}{gap}{name} = {value};"), *(swap_value(x, use, strength) for x in nodes)), adds=True)

    if simple and not any(is_set) and not any(under):
        kind = base if not kind.endswith("*") else kind
        yield named(kind, code, f"keep `{short(code)}` in a variable `{name}`{times}", 0)
    if place and base in WHOLE | dict.fromkeys(REAL) and any(is_set):
        yield named(base + "&", code, f"keep `{short(code)}` in a reference `{name}`{times}", 1.5)
    if not simple:
        if not any(is_set):
            yield named(f"const {base}&", code, f"keep `{short(code)}` in a const reference `{name}`{times}", 0)
        if place or n.type == "call_expression":
            yield named(f"{base}&", code, f"keep `{short(code)}` in a reference `{name}`{times}", 0.3)
        if not any(is_set):
            yield named(base, code, f"copy `{short(code)}` into a variable `{name}`{times}", 1)
        if place:
            dots = [x.parent.type == "field_expression" and field(x.parent, "argument") == x for x in nodes]
            if all(d or u for d, u in zip(dots, under)):
                patches = [put(x.parent, name) if u else (x.start_byte, x.parent.children[1].end_byte, f"{name}->".encode()) for x, u in zip(nodes, under)]
                yield Edit(cost + 0.5, f"keep the address of `{short(code)}` in `{name}`{times}", (before(first, f"{base}* {name} = &{code};"), *patches), adds=True)
            elif not any(under):
                yield named(f"{base}*", f"&{code}", f"keep the address of `{short(code)}` in `{name}`{times}", 1.5, f"*{name}", 14)


def is_changed(use):
    """Does this use of a variable set it, or give its address away?"""
    n = use
    while n.parent.type == "field_expression" and field(n.parent, "argument") == n:
        n = n.parent
    up = n.parent
    return up.type == "assignment_expression" and field(up, "left") == n or up.type == "update_expression" or (up.type == "pointer_expression" and text(up)[0] == "&")


class Local(NamedTuple):
    """A variable of the function with its place: `kids` are the statements of its block, `at` its number there, or -1 in a loop head."""
    v: Variable
    base: str  # its type without const and &
    value: str  # what it starts with, or ""
    simple: bool  # a number, a flag or a pointer
    kids: list
    at: int
    changed: bool  # is it set after its declaration?

    @property
    def free(self):
        """Can the declaration stand apart from the value?"""
        return self.simple and "&" not in self.v.kind and not self.v.kind.startswith("const ")

    def declared(self):
        return f"{spaced(self.v.kind)}{self.v.name};"


def locals_of(f):
    for v in f.variables:
        if v.node:
            base = v.kind.replace("const ", "").rstrip("&")
            value = text(v.value) if v.value and v.value.type not in ("argument_list", "initializer_list") else ""
            kids = [k for k in v.scope.named_children if k.type != "comment"]
            at = kids.index(v.node) if v.scope.type != "for_statement" and v.node in kids else -1
            yield Local(v, base, value, base.endswith("*") or base in WHOLE or base in REAL, kids, at, any(is_changed(u) for u in v.uses))


def place_edits(f):
    """A variable that is declared in another place than the one where it gets its value, or together with it."""
    for x in locals_of(f):
        v, d = x.v, x.v.node
        if x.at >= 0 and x.value and x.free:
            # C style: the variable stands at the top, and gets its value later.
            for q in x.kids[: x.at + 1]:
                if q.type == "declaration" or q == x.kids[0]:
                    where = f"before `{short(q)}`" if q != d else "in its own line"
                    yield Edit(2.5, f"declare `{v.name}` {where} and set it later", (before(q, x.declared()), put(d, f"{v.name} = {x.value};")))
        if x.at >= 0 and x.free and v.scope != f.body:
            for q in above(d):
                if q.start_byte >= f.body.start_byte and q.type != "compound_statement" and q.parent.type == "compound_statement":
                    code = short(re.sub(r"[{].*", "", text(q), flags=re.S))
                    yield Edit(2.3, f"declare `{v.name}` outside, before `{code}`", (before(q, x.declared()), put(d, f"{v.name} = {x.value};") if x.value else gone(d)))
        if x.at >= 0 and x.simple and not v.value and v.uses:
            first = next((s for s in x.kids[x.at + 1:] if v.name in names_used(s)), None)
            a = assignment(first)
            if a and v.uses[0] == field(a, "left") and v.name not in names_used(field(a, "right")):
                yield Edit(1, f"declare `{v.name}` where it gets its value", (gone(d), put(first, f"{spaced(v.kind)}{text(a)};")))
        loop = v.scope
        if loop.type == "for_statement" and x.value and field(loop, "initializer") == d and loop.parent.type == "compound_statement":
            same = [o for o in f.variables if o.name == v.name and o.node and o.scope.type == "for_statement" and o.scope.parent == loop.parent]
            kids = [k for k in loop.parent.named_children if k.type != "comment"]
            for q in kids[: kids.index(loop) + 1]:
                if q.type != "declaration" and q != loop:
                    continue
                yield Edit(2, f"declare the counter `{v.name}` before `{short(q)}`", (before(q, x.declared()), put(d, f"{v.name} = {x.value};")))
                if len(same) > 1 and same[0] == v:
                    yield Edit(2, f"use one counter `{v.name}` for {len(same)} loops, declared before `{short(q)}`", (before(q, x.declared()), *(put(o.node, f"{v.name} = {text(o.value)};") for o in same)))


def form_edits(f):
    """A variable that goes away, or is a copy, a reference or const."""
    for x in locals_of(f):
        v, d = x.v, x.v.node
        if x.at >= 0 and x.value and v.uses and not x.changed:
            start = inner(v.value)
            plain = start.type in ("field_expression", "identifier", "subscript_expression") or (start.type == "call_expression" and not changes_things(start))
            if len(v.uses) == 1 or plain and len(x.value) < 60:
                strength = rank(start) if start == v.value else 16
                yield Edit(1.5 + 0.3 * (len(v.uses) > 1), f"write `{short(x.value)}` in place of `{v.name}`", (gone(d), *(put_value(u, x.value, strength) for u in v.uses)))
        if x.value and not x.simple:
            yield from other_form(f, v, x.base, x.value, x.changed)
        if x.value and x.simple and not x.changed:
            if "&" in v.kind and not v.kind.startswith("const "):
                yield Edit(1.5, f"make `{v.name}` a copy in place of a reference", (put(d, f"{spaced(x.base)}{v.name} = {x.value};"),), adds=True)


def step_edits(f):
    """A value in two steps or in one, and one variable for two values or two for one."""
    for x in locals_of(f):
        v, d = x.v, x.v.node
        if x.at < 0 or not x.simple:
            continue
        sum_ = inner(v.value) if v.value else None
        if sum_ and sum_.type == "binary_expression" and x.free and text(field(sum_, "operator")) in ("+", "-", "*", "/", "|", "&"):
            one, sign, two = (text(inner(field(sum_, "left"))), text(field(sum_, "operator")), text(inner(field(sum_, "right"))))
            yield Edit(1.8, f"give `{v.name}` its value in two steps", (put(d, f"{spaced(v.kind)}{v.name} = {one}; {v.name} {sign}= {two};"),))
        follows = assignment(x.kids[x.at + 1], None) if x.value and x.at + 1 < len(x.kids) else None
        if follows and text(field(follows, "left")) == v.name and len(text(field(follows, "operator"))) == 2:
            sign, two = text(field(follows, "operator"))[0], field(follows, "right")
            code = f"{x.value if rank(v.value) >= RANK[sign] else f'({x.value})'} {sign} {text(two) if rank(two) > RANK[sign] else f'({text(two)})'}"
            yield Edit(1.5, f"give `{v.name}` its value in one step", (put(d, f"{spaced(v.kind)}{v.name} = {code};"), gone(x.kids[x.at + 1])))
        if x.value:
            for o in f.variables:
                if o.name != v.name and o.kind == v.kind and o.node and o.scope == v.scope and all(u.start_byte < d.start_byte for u in (o.node, *o.uses)):
                    yield Edit(3, f"use `{o.name}` again in place of `{v.name}`", (put(d, f"{o.name} = {x.value};"), *(put(u, o.name) for u in v.uses)))
        for s in x.kids[x.at + 1:]:
            a = assignment(s)
            if a and text(field(a, "left")) == v.name and v.name not in names_used(field(a, "right")) and any(u.end_byte < s.start_byte for u in v.uses):
                name, later = f.fresh(field(a, "right"), v.scope), [u for u in v.uses if u.start_byte > s.end_byte]
                if name and later:
                    yield Edit(2, f"give the second value of `{v.name}` its own variable `{name}`", (put(s, f"{spaced(v.kind)}{name} = {text(field(a, 'right'))};"), *(put(u, name) for u in later)), adds=True)


def spaced(kind):
    return kind if kind[-1] in "*&" else kind + " "


def put_value(use, value, strength):
    """`value` in the place of a variable. `(*p).x` becomes `p->x`, and `&p` of a reference to `*p` becomes `p`."""
    up = use.parent
    if value.startswith("*") and up.type == "field_expression" and up.children[1].type == ".":
        return use.start_byte, up.children[1].end_byte, (value[1:] + "->").encode()
    if value.startswith("&") and up.type == "field_expression" and up.children[1].type == "->":
        return use.start_byte, up.children[1].end_byte, (value[1:] + ".").encode()
    return swap_value(use, value, strength)


def other_form(f, v, base, value, changed):
    """An object as a copy, a reference or a pointer."""
    d = v.node
    if "&" not in v.kind:
        if not changed:
            yield Edit(1.2, f"make `{v.name}` a const reference in place of a copy", (put(d, f"const {base}& {v.name} = {value};"),))
        yield Edit(1.5, f"make `{v.name}` a reference in place of a copy", (put(d, f"{base}& {v.name} = {value};"),))
        yield Edit(1.5, f"declare `{v.name}` and then copy the value", (put(d, f"{base} {v.name}; {v.name} = {value};"),))
        yield Edit(1.5, f"write `{v.name}` with brackets", (put(d, f"{base} {v.name}({value});"),))
        return
    yield Edit(1.5, f"make `{v.name}` a copy in place of a reference", (put(d, f"{base} {v.name} = {value};"),), adds=True)
    if v.kind.startswith("const "):
        yield Edit(1.3, f"make `{v.name}` a reference that is not const", (put(d, f"{base}& {v.name} = {value};"),))
    elif not changed:
        yield Edit(1.3, f"make `{v.name}` a const reference", (put(d, f"const {base}& {v.name} = {value};"),))
    patches = []
    for u in v.uses:
        up = u.parent
        if up.type == "field_expression" and field(up, "argument") == u:
            patches.append((u.start_byte, up.children[1].end_byte, f"{v.name}->".encode()))
        elif up.type == "pointer_expression" and text(up)[0] == "&":
            patches.append(put(up, v.name))
        else:
            patches.append(put(u, fit(f"*{v.name}", 14, u)))
    address = value[1:] if value.startswith("*") else f"&{value}"
    yield Edit(2, f"make `{v.name}` a pointer in place of a reference", (put(d, f"{v.kind[:-1]}* {v.name} = {address};"), *patches))


def chain(node, signs):
    """`a + b - c` as [("+", a), ("+", b), ("-", c)]."""
    node_sign = text(field(node, "operator")) if node.type == "binary_expression" else ""
    if node_sign not in signs:
        return [(signs[0], node)]
    return chain(field(node, "left"), signs) + [(node_sign, field(node, "right"))]


def join(terms):
    first, *rest = terms
    return " ".join([first[1], *(f"{sign} {code}" for sign, code in rest)])


def operand_edits(f):
    """The operands of an expression in another order, or in other groups."""
    for n in f.nodes:
        if n.type != "binary_expression":
            continue
        sign, left, right, up = text(field(n, "operator")), field(n, "left"), field(n, "right"), n.parent
        code = short(n)
        if sign in FLIP and not is_literal(left) and (not is_literal(right) or sign not in ("==", "!=")):
            yield Edit(3 if up.type == "for_statement" else 2 if is_literal(right) else 1.2, f"write `{code}` the other way round", (put(n, f"{fit(text(right), rank(right), left)} {FLIP[sign]} {fit(text(left), rank(left), right)}"),))
        if sign in ("&&", "||"):
            yield Edit(1.5, f"exchange the two sides of `{code}`", (put(left, text(right)), put(right, fit(text(left), rank(left), right))))
        for signs in (("+", "-"), ("*", "/"), ("&",), ("|",), ("^",)):
            if sign not in signs or (up.type == "binary_expression" and text(field(up, "operator")) in signs and field(up, "left") == n):
                continue
            terms = [(s, text(t)) for s, t in chain(n, signs)]
            if any("\n" in t and "//" in t for _, t in terms) or len(terms) > 5 or any('"' in t for _, t in terms):
                continue
            orders = list(permutations(terms)) if len(terms) < 4 else [terms[:i] + [terms[i + 1], terms[i]] + terms[i + 2:] for i in range(len(terms) - 1)] + [terms[1:] + terms[:1], terms[-1:] + terms[:-1]]
            for order in orders:
                order = list(order)
                if order == terms or order[0][0] != signs[0]:
                    continue
                last = is_number(order[0][1]) and sign in ("+", "-", "&", "|")
                yield Edit(1 + 0.2 * (len(terms) > 2) + 0.8 * last, f"write `{code}` as `{short(join(order))}`", (put(n, join(order)),))
            if len(terms) == 3 and [s for s, _ in terms[1:]] != ["/", "/"] and signs[0] in "+*":
                for order in permutations(terms):
                    (s1, a), (s2, b), (s3, c) = order
                    if s1 != signs[0]:
                        continue
                    # a - b + c is a - (b - c), and a / b * c is a / (b / c)
                    back = s3 if s2 == signs[0] else signs[0] if s3 == signs[1] else signs[1]
                    yield Edit(2, f"group `{code}` as `{short(f'{a} {s2} ({b} {back} {c})')}`", (put(n, f"{a} {s2} ({b} {back} {c})"),))
        if inner(right) != right and inner(right).type == "binary_expression" and sign == text(field(inner(right), "operator")) and sign in "+*":
            yield Edit(1.5, f"take the brackets out of `{code}`", (put(right, text(inner(right))),))
        if sign == "/" and re.fullmatch(r"(2|4|8|16)\.0f", text(right)):
            yield Edit(1.8, f"multiply in `{code}` in place of the division", (put(n, f"{text(left)} * {1 / float(text(right)[:-1])}f"),))
        if sign == "*" and text(right) in ("0.5f", "0.25f", "0.125f"):
            yield Edit(1.8, f"divide in `{code}` in place of the multiplication", (put(n, f"{text(left)} / {1 / float(text(right)[:-1])}f"),))
        if sign in ("+", "-") and left.type == right.type == "binary_expression" and text(field(left, "operator")) == text(field(right, "operator")) == "*":
            for a, b in (("left", "right"), ("right", "left")):
                for c, d in (("left", "right"), ("right", "left")):
                    if text(field(left, a)) == text(field(right, c)):
                        yield Edit(2, f"take `{short(field(left, a))}` out of `{code}`", (put(n, fit(f"{text(field(left, a))} * ({text(field(left, b))} {sign} {text(field(right, d))})", 12, n)),))
        if sign in ("<", ">", "<=", ">=") and re.fullmatch(r"\d+", text(right)):
            more = int(text(right)) + {"<": -1, ">=": -1, ">": 1, "<=": 1}[sign]
            if more >= 0:
                other = {"<": "<=", "<=": "<", ">": ">=", ">=": ">"}[sign]
                yield Edit(1.8, f"write `{code}` with `{other}`", (put(n, f"{text(left)} {other} {more}"),))
        if text(right) == "0.0f" and sign == "!=" and up.type == "condition_clause":
            yield Edit(2, f"test `{short(left)}` without a comparison", (put(n, text(left)),))
        if text(right) == "0" and sign in (">", "!="):
            other = "!=" if sign == ">" else ">"
            yield Edit(1.8, f"write `{code}` with `{other}`", (put(n, f"{text(left)} {other} 0"),))


def pointer_edits(f):
    """`&a[i]` against `a + i`, and the two sides of a distance."""
    for n in f.nodes:
        if n.type == "pointer_expression" and text(n)[0] == "&" and field(n, "argument").type == "subscript_expression":
            a = field(n, "argument")
            i = text(a)[len(text(field(a, "argument"))):].strip()[1:-1]
            yield Edit(1.4, f"write `{short(n)}` as a sum", (put(n, fit(f"{text(field(a, 'argument'))} + {i}", 11, n)),))
        elif n.type == "binary_expression" and text(field(n, "operator")) == "+" and f.type_of(field(n, "left")).endswith("*") and not is_number(text(field(n, "right"))):
            yield Edit(1.4, f"write `{short(n)}` as an address", (put(n, fit(f"&{fit(text(field(n, 'left')), rank(field(n, 'left')), field(n, 'left'))}[{text(field(n, 'right'))}]", 14, n)),))
        elif n.type == "call_expression":
            owner, name, args = parts_of(n)
            if len(args) == 1 and name in ("distance", "dot", "squareDistance", "squared") and owner:
                plain = owner[:-1] if owner.endswith(".") else f"*{owner[:-2]}"
                new = text(args[0])
                new = f"{new[1:]}->" if new.startswith("*") else f"{new if rank(args[0]) > 14 else f'({new})'}."
                yield Edit(1.3, f"exchange the two sides of `{short(n)}`", (put(n, f"{new}{name}({plain})"),))
            elif len(args) == 2 and re.search(r"(?i)dist|dot|max|min", name):
                yield Edit(1.3, f"exchange the two sides of `{short(n)}`", (put(args[0], text(args[1])), put(args[1], text(args[0]))))
        elif n.type == "binary_expression" and text(field(n, "operator")) == "+" and re.match(r"-[\d.]+f?$", text(field(n, "right"))):
            yield Edit(1.2, f"write `{short(n)}` with a minus", (put(n, f"{text(field(n, 'left'))} - {text(field(n, 'right'))[1:]}"),))
        elif n.type == "unary_expression" and text(n)[0] == "-" and inner(field(n, "argument")).type == "binary_expression" and text(field(inner(field(n, "argument")), "operator")) in "+-":
            terms = chain(inner(field(n, "argument")), ("+", "-"))
            turned = []
            for sign, t in terms:
                code = text(t)
                turned.append((sign, code[1:]) if code.startswith("-") else ("-" if sign == "+" else "+", code if rank(t) > 11 else f"({code})"))
            turned.sort(key=lambda x: x[0] == "-")
            if turned[0][0] == "+":
                yield Edit(1.3, f"take the minus into `{short(n)}`", (put(n, fit(join(turned), 11, n)),))
        elif n.type == "unary_expression" and text(n)[0] == "-":
            v, up = field(n, "argument"), n.parent
            if inner(v).type == "binary_expression" and text(field(inner(v), "operator")) in "*/" and v.type == "parenthesized_expression":
                yield Edit(1.5, f"write `{short(n)}` without brackets", (put(n, f"-{text(inner(v))}"),))
            if up.type == "binary_expression" and text(field(up, "operator")) in "*/" and field(up, "left") == n:
                yield Edit(1.8, f"put `{short(up)}` in brackets after the minus", (put(up, fit(f"-({text(v)} {text(field(up, 'operator'))} {text(field(up, 'right'))})", 14, up)),))
                if text(field(up, "operator")) == "*":
                    yield Edit(1.8, f"put the minus of `{short(up)}` on the other side", (put(up, f"{text(v)} * -{fit(text(field(up, 'right')), rank(field(up, 'right')), field(up, 'right'))}"),))


def chain_edits(f):
    """`a = b = 0;` against two assignments."""
    zero = ("0", "0.0f", "nullptr", "NULL", "false", "FALSE")
    for _, kids in f.blocks():
        for s, q in zip(kids, kids[1:] + [None]):
            a = assignment(s)
            if not a:
                continue
            to, value = text(field(a, "left")), field(a, "right")
            if value.type == "assignment_expression" and text(field(value, "operator")) == "=":
                first, last = text(field(value, "left")), text(field(value, "right"))
                yield Edit(1.3, f"write `{short(s)}` as two assignments", (put(s, f"{first} = {last}; {to} = {last};"),))
                yield Edit(1.5, f"write `{short(s)}` as two assignments, one from the other", (put(s, f"{first} = {last}; {to} = {first};"),))
            b = assignment(q)
            if b and (squeeze(text(value)) == squeeze(text(field(b, "right"))) or text(value) in zero and text(field(b, "right")) in zero):
                other = text(field(b, "left"))
                yield Edit(1.5, f"set `{short(to)}` and `{short(other)}` in one statement", (put(s, f"{to} = {other} = {text(field(b, 'right'))};"), gone(q)))
                yield Edit(1.5, f"set `{short(other)}` and `{short(to)}` in one statement", (put(s, f"{other} = {to} = {text(value)};"), gone(q)))


def is_number(code):
    return bool(re.fullmatch(r"-?[\d.]+[fF]?|0x[0-9A-Fa-f]+", code))


def assign_edits(f):
    """`x -= y` against `x = x - y`, and steps."""
    for n in f.nodes:
        code = short(n)
        if n.type == "assignment_expression":
            sign, left, right = text(field(n, "operator")), field(n, "left"), field(n, "right")
            to = text(left)
            if sign == "=" and right.type == "binary_expression" and text(field(right, "operator")) in ("+", "-", "*", "/", "|", "&", "^", "<<", ">>"):
                a, b, s = field(right, "left"), field(right, "right"), text(field(right, "operator"))
                if squeeze(text(a)) == squeeze(to):
                    yield Edit(1, f"write `{code}` with `{s}=`", (put(n, f"{to} {s}= {text(inner(b))}"),))
                elif squeeze(text(b)) == squeeze(to) and s in "+*|&^":
                    yield Edit(1, f"write `{code}` with `{s}=`", (put(n, f"{to} {s}= {text(inner(a))}"),))
            elif sign != "=" and len(sign) >= 2:
                s = sign[:-1]
                value = text(right) if rank(right) > RANK.get(s, 1) else f"({text(right)})"
                yield Edit(1, f"write `{code}` as `{short(f'{to} = {to} {s} {value}')}`", (put(n, f"{to} = {to} {s} {value}"),))
                if s in "+*|&^":
                    yield Edit(1.5, f"write `{code}` as `{short(f'{to} = {value} {s} {to}')}`", (put(n, f"{to} = {value} {s} {to}"),))
                if text(right) == "1" and s in "+-":
                    yield Edit(1, f"write `{code}` as `{s}{s}{short(left)}`", (put(n, f"{s}{s}{to}"),))
        elif n.type == "update_expression" and n.parent.type in ("expression_statement", "for_statement"):
            to, s = text(field(n, "argument")), text(field(n, "operator"))
            yield Edit(1.2, f"write `{code}` as `{short(to)} {s[0]}= 1`", (put(n, f"{to} {s[0]}= 1"),))
            yield Edit(1.8, f"write `{code}` as `{short(f'{to} = {to} {s[0]} 1')}`", (put(n, f"{to} = {to} {s[0]} 1"),))
            yield Edit(1, f"write `{code}` with `{s}` on the other side", (put(n, to + s if text(n).startswith(s) else s + to),))


def constant_edits(f):
    """Casts, constants and truth values."""
    for n in f.nodes:
        code = short(n)
        if n.type == "cast_expression":
            value, kind = field(n, "value"), text(field(n, "type"))
            if kind in WHOLE or kind in REAL:
                yield Edit(1.2, f"leave out the cast of `{code}`", (put(n, fit(text(value), rank(value), n)),))
            if kind in WHOLE:
                for other in SIGNED:
                    if WHOLE[other] != WHOLE[kind]:
                        yield Edit(2, f"cast to `{other}` in `{code}`", (put(field(n, "type"), other),))
        elif n.type == "number_literal" and re.fullmatch(r"\d+\.\d*[fF]", text(n)):
            yield Edit(2, f"write `{code}` as a double", (put(n, text(n)[:-1]),))
            if float(text(n)[:-1]).is_integer():
                yield Edit(2, f"write `{code}` as a whole number", (put(n, str(int(float(text(n)[:-1])))),))
        elif n.type == "number_literal" and re.fullmatch(r"\d+\.\d+", text(n)):
            yield Edit(1.2, f"write `{code}` as a float", (put(n, text(n) + "f"),))
        elif n.type == "number_literal" and re.fullmatch(r"\d", text(n)) and n.parent.type == "binary_expression" and "f32" in (f.type_of(field(n.parent, "left")), f.type_of(field(n.parent, "right"))):
            yield Edit(1.5, f"write `{short(n.parent)}` with a float constant", (put(n, text(n) + ".0f"),))
        elif n.type == "conditional_expression" and squeeze(text(field(n, "consequence")) + ":" + text(field(n, "alternative"))) in ("true:false", "TRUE:FALSE"):
            yield Edit(1.5, f"use `{short(field(n, 'condition'))}` itself as the value", (put(n, fit(text(field(n, "condition")), rank(field(n, "condition")), n)),))
        elif n.type == "return_statement" and n.named_children and inner(n.named_children[0]).type == "binary_expression" and text(field(inner(n.named_children[0]), "operator")) in (*FLIP, "&", "&&", "||"):
            for yes, no in (("true", "false"), ("TRUE", "FALSE")):
                yield Edit(1.8, f"return {yes} or {no} for `{short(n.named_children[0])}`", (put(n.named_children[0], f"{text(n.named_children[0])} ? {yes} : {no}"),))


# Two names for things that hold the same: the C struct of the SDK and the class of the game.
TWINS = (("Mtx", "TPosition3f", "TRotation3f"), ("Vec", "JGeometry::TVec3<f32>"), ("Quaternion", "JGeometry::TQuat4<f32>"), ("GXColor", "JUtility::TColor"))


def type_edits(f):
    """Another whole number type for a variable, `const`, or the class in place of the C struct."""
    for x in locals_of(f):
        if x.value and x.simple and not x.changed and not x.base.endswith("*"):
            if x.v.kind.startswith("const "):
                yield Edit(1.5, f"make `{x.v.name}` not const", (put(x.v.node, text(x.v.node).replace("const ", "", 1)),))
            elif "&" not in x.v.kind:
                yield Edit(2, f"make `{x.v.name}` const", (before(x.v.node, "const"),))
    for v in f.variables:
        for twins in TWINS:
            for other in twins if v.node and v.kind in twins else ():
                if other != v.kind:
                    yield Edit(2, f"make `{v.name}` a `{other}` in place of `{v.kind}`", (put(field(v.node, "type"), other),))
        if not v.node or v.kind.replace("const ", "") not in WHOLE:
            continue
        kind, spot = v.kind.replace("const ", ""), field(v.node, "type")
        truth = {"BOOL": "bool", "bool": "BOOL"}.get(kind)
        for other in SIGNED + ((truth,) if truth else ()):
            if WHOLE[other] != WHOLE[kind] or other == truth:
                # A flag is a flag: the other kind of flag is more natural than a number.
                yield Edit(1.5 if other == truth or not truth else 2.5, f"make `{v.name}` a `{other}` in place of `{kind}`", (put(spot, other),))


def is_member(name):
    return bool(re.match(r"m[A-Z]|unk[0-9A-F]|[a-z]\w*$", name))


def parts_of(call):
    """The object with its `.` or `->`, the name and the arguments of a call."""
    g, args = field(call, "function"), field(call, "arguments")
    name = text(field(g, "field")) if g.type == "field_expression" else text(g)
    return text(g)[: -len(name)] if g.type == "field_expression" else "", name, args.named_children if args else []


def unfold(call, one):
    """What an inline function does, written in place of its call. "" when that is not simple."""
    owner, _, args = parts_of(call)
    if len(args) != len(one.params) or one.more or one.body.type == "if_statement":
        return ""
    given, patches, start = dict(zip(one.params, args)), [], one.body.start_byte
    for x in walk(one.body):
        if x.type != "identifier":
            continue
        name = text(x)
        if name in given:
            new = fit(text(given[name]), rank(given[name]), x) if x != one.body else text(given[name])
        elif x.parent.type == "qualified_identifier" or not is_member(name):
            continue
        else:
            new = owner + name
        patches.append((x.start_byte - start, x.end_byte - start, new.encode()))
    return source.apply(one.body.text, patches).decode("utf-8", "replace")


def bare(node):
    """A block of one statement is that statement."""
    while node.type == "compound_statement" and len(node.named_children) == 1:
        node = node.named_children[0]
    return node


def same_shape(want, node, params, bound):
    """Is `node` what the inline body `want` does? Fills `bound` with the parameters, and with the object under ""."""
    node, want = bare(inner(node)), bare(inner(want))
    if want.type == "identifier":
        name = text(want)
        if name in params:
            return bound.setdefault(name, node) is node or squeeze(text(bound[name])) == squeeze(text(node))
        if node.type == "field_expression" and text(field(node, "field")) == name:
            owner = text(node)[: -len(name)]
        elif node.type == "identifier" and text(node) == name:
            owner = ""
        else:
            return False
        return squeeze(bound.setdefault("", owner)) == squeeze(owner)
    if want.type != node.type or len(want.named_children) != len(node.named_children):
        return False
    if not want.named_children:
        return squeeze(text(want)) == squeeze(text(node))
    signs = [[text(c) for c in x.children if not c.is_named] for x in (want, node)]
    return signs[0] == signs[1] and all(same_shape(a, b, params, bound) for a, b in zip(want.named_children, node.named_children))


def inline_forms(f, n):
    """(cost, label, new code, does it give a value) for a call that can be its body, or code that an inline function does."""
    up = n.parent
    if n.type == "call_expression":
        owner, name, args = parts_of(n)
        for one in f.inlines.by_name.get(name, ()):
            code = unfold(n, one)
            # A constant of another class is not known here.
            if code and not re.search(r"\bthis\b|\b__", code) and (one.gives or not re.search(r"\b[A-Z][A-Z0-9_]{3,}\b", text(one.body))):
                strength = rank(one.body)
                # A member in place of its getter is common. The inside of a longer function is not.
                yield (1.2 if one.body.type in ("identifier", "field_expression") else 1.8) + 0.2 * len(args), f"write `{short(code)}` in place of `{short(n)}`", fit(code, strength, n) if one.gives else code, one.gives
    if n.type == "identifier" and (f.variable(text(n)) or up.type in ("qualified_identifier", "init_declarator", "declaration")):
        return
    if up.type == "call_expression" and field(up, "function") == n or up.type == "assignment_expression" and field(up, "left") == n or up.type == "update_expression":
        return
    if n.type in ("field_expression", "call_expression", "pointer_expression") and up.type != "expression_statement":
        whole = f.inlines.end(n)
        for cut in [0] + [m.end() for m in re.finditer(r"\.|->", whole)]:
            for name in sorted(f.inlines.by_end.get(whole[cut:], ())):
                code = f"{whole[:cut]}{name}()"
                if code != squeeze(text(n)):
                    yield 1.1, f"call `{name}()` in place of `{short(n)}`", code, True
    for word in {text(x) for x in walk(n) if x.type in ("identifier", "field_identifier")} | {""}:
        kinds = ("identifier",) if n.type == "field_expression" else (n.type,)
        for one in [o for kind in {n.type, *kinds} for o in f.inlines.by_shape.get((kind, word), ()) if not o.more]:
            bound = {}
            if not same_shape(one.body, n, one.params, bound) or any(p not in bound for p in one.params):
                continue
            if one.gives == (up.type == "expression_statement"):
                continue
            code = f"{bound.get('', '')}{one.name}({', '.join(text(bound[p]) for p in one.params)})"
            yield 1 + 0.2 * len(one.params), f"call `{one.name}()` in place of `{short(n)}`", code, one.gives


def block_edits(f):
    """The call of an inline function in place of the statements that it stands for."""
    def does(s):
        return s if s.type == "if_statement" else s.named_children[0] if s.type == "expression_statement" and s.named_children else None
    for _, kids in f.blocks():
        for i, s in enumerate(kids):
            first = does(s)
            for word in {text(x) for x in walk(first) if x.type in ("identifier", "field_identifier")} if first else ():
                for one in f.inlines.by_shape.get((first.type, word), ()):
                    count, bound = len(one.more) + 1, {}
                    mine = [does(k) for k in kids[i : i + count]]
                    if count == 1 and first.type != "if_statement" or len(mine) < count or not all(mine):
                        continue
                    if all(same_shape(a, b, one.params, bound) for a, b in zip((one.body, *one.more), mine)) and all(p in bound for p in one.params):
                        code = f"{bound.get('', '')}{one.name}({', '.join(text(bound[p]) for p in one.params)});"
                        yield Edit(1 + 0.2 * len(one.params), f"call `{one.name}()` in place of the {count} statements from `{short(s)}` on", (put(s, code), *(gone(k) for k in kids[i + 1 : i + count])))


def inline_edits(f):
    """The call of a small inline function in place of the code that it stands for, and the other way."""
    spots = defaultdict(dict)
    for n in f.nodes:
        if n.type not in ("call_expression", "identifier", "field_expression", "binary_expression", "pointer_expression", "subscript_expression", "conditional_expression",
                          "assignment_expression", "unary_expression"):
            continue
        for cost, label, code, gives in inline_forms(f, n):
            # The compiler said that there is such a function or member, and that it can be used here.
            if not gives or squeeze(code) in f.types or squeeze(code)[1:-1] in f.types:
                # Two rules can find the same call.
                spots[squeeze(text(n)), squeeze(code)].setdefault(n.start_byte, (cost, label, n, code))
    for many in (list(places.values()) for places in spots.values()):
        cost, label, n, code = many[0]
        ours, new = (re.findall(r"\w+(?:\()?", c)[-1] for c in (text(n), code))
        cost += f.inlines.rare(new, ours)
        if len(many) > 1:
            yield Edit(cost, f"{label} in {len(many)} places", tuple(put(n, code) for _, _, n, code in many))
        # One value must not have two spellings in one statement, and even in two statements it looks odd.
        statements = defaultdict(list)
        for _, _, n, code in many:
            place = statement_of(n)
            statements[place.start_byte if place else n.start_byte].append((n, code))
        for some in statements.values() if len(statements) > 1 or len(many) == 1 else ():
            yield Edit(cost + 1.2 * (len(many) > 1), label + (f" in {len(some)} places of one statement" if len(some) > 1 else ""), tuple(put(n, code) for n, code in some))


def vector_edits(f):
    """x, y and z one by one, with `set`, or as one copy."""
    for _, kids in f.blocks():
        for i, s in enumerate(kids):
            three = [assignment(k, None) for k in kids[i : i + 3]]
            if len(three) == 3 and all(three):
                to, by = [text(field(a, "left")) for a in three], [text(field(a, "right")) for a in three]
                signs = {text(field(a, "operator")) for a in three}
                owner = to[0][:-2]
                if to == [owner + "." + c for c in "xyz"] and len(signs) == 1:
                    rest = (gone(kids[i + 1]), gone(kids[i + 2]))
                    other = by[0][:-2]
                    same = by == [other + "." + c for c in "xyz"]
                    sign = signs.pop()
                    if sign == "=":
                        yield Edit(1, f"set `{owner}` with one `set`", (put(s, f"{owner}.set({', '.join(by)});"), *rest))
                    if same and sign in ("=", "+=", "-="):
                        yield Edit(1, f"write `{owner} {sign} {other}` in place of x, y and z", (put(s, f"{owner} {sign} {other};"), *rest))
            a = assignment(s, None)
            if a and text(field(a, "operator")) in ("=", "+=", "-=") and re.search(r"\bT?Vec3?\b", f.type_of(field(a, "left"))):
                to, by, sign = text(field(a, "left")), field(a, "right"), text(field(a, "operator"))
                plain = by.type in ("identifier", "field_expression")
                if sign == "=":
                    yield Edit(1.3, f"use `set` for `{short(a)}`", (put(s, f"{to}.set({text(by)});"),))
                elif sign == "+=":
                    yield Edit(1.3, f"use `add` for `{short(a)}`", (put(s, f"{to}.add({text(by)});"),))
                else:
                    yield Edit(1.3, f"use `sub` for `{short(a)}`", (put(s, f"{to}.sub({text(by)});"),))
                if plain:
                    yield Edit(1.8, f"write `{short(a)}` for x, y and z", (put(s, " ".join(f"{to}.{c} {sign} {text(by)}.{c};" for c in "xyz")),))
            if s.type == "expression_statement" and s.named_children and s.named_children[0].type == "call_expression":
                c = s.named_children[0]
                g, args = field(c, "function"), field(c, "arguments").named_children
                if g.type == "field_expression" and text(field(g, "field")) in ("set", "add", "sub") and g.children[1].type == ".":
                    owner, does = text(field(g, "argument")), {"set": "=", "add": "+=", "sub": "-="}[text(field(g, "field"))]
                    if len(args) == 3 and does == "=":
                        yield Edit(1.5, f"set x, y and z of `{owner}` one by one", (put(s, " ".join(f"{owner}.{x} = {text(v)};" for x, v in zip("xyz", args))),))
                    if len(args) == 1:
                        yield Edit(1, f"write `{short(c)}` with `{does}`", (put(s, f"{owner} {does} {text(args[0])};"),))
                        if args[0].type in ("identifier", "field_expression"):
                            yield Edit(1.8, f"write `{short(c)}` for x, y and z", (put(s, " ".join(f"{owner}.{x} {does} {text(args[0])}.{x};" for x in "xyz")),))
            if s.type == "declaration":
                d = field(s, "declarator")
                name = name_of(d)
                if d and d.type == "init_declarator" and field(d, "value").type == "argument_list" and name:
                    kind, args = text(field(s, "type")), text(field(d, "value"))
                    if "Vec" in kind:
                        yield Edit(1.5, f"declare `{text(name)}` first and then use `set`", (put(s, f"{kind} {text(name)}; {text(name)}.set{args};"),))
                elif d and d.type == "identifier" and i + 1 < len(kids) and "Vec" in text(field(s, "type")):
                    call = re.fullmatch(rf"{re.escape(text(d))}\.set(\(.*\));", text(kids[i + 1]), re.S)
                    if call:
                        yield Edit(1.2, f"give `{text(d)}` its value in the declaration", (put(s, f"{text(field(s, 'type'))} {text(d)}{call[1]};"), gone(kids[i + 1])))


def vector_steps(f):
    """`d = a - b` as `d = a; d -= b`, or as `d.sub(a, b)`."""
    for _, kids in f.blocks():
        for i, s in enumerate(kids):
            a, d = assignment(s), field(s, "declarator") if s.type == "declaration" else None
            if d and d.type == "init_declarator":
                to, value, kind = name_of(d), field(d, "value"), text(field(s, "type"))
            elif a:
                to, value, kind = field(a, "left"), field(a, "right"), ""
            else:
                continue
            if to is None or not re.search(r"\bT?Vec3?\b", kind or f.type_of(to)) or "&" in text(d) or "const" in text(s)[:6]:
                continue
            name, start = text(to), f"{kind} {text(to)}; " if kind else ""
            value = value.named_children[0] if value.type == "argument_list" and len(value.named_children) == 1 else value
            if value.type == "binary_expression" and text(field(value, "operator")) in ("+", "-", "*"):
                one, two, sign = text(field(value, "left")), text(field(value, "right")), text(field(value, "operator"))
                yield Edit(1.4, f"write `{short(s)}` in two steps", (put(s, f"{kind} {name} = {one}; {name} {sign}= {two};"),))
                both = f"{two}, {one}" if sign == "*" else f"{one}, {two}"
                yield Edit(1.4, f"write `{short(s)}` with a function of the vector", (put(s, f"{start}{name}.{ {'+': 'add', '-': 'sub', '*': 'scale'}[sign] }({both});"),))
            q = assignment(kids[i + 1], None) if i + 1 < len(kids) else None
            if q and text(field(q, "left")) == name and text(field(q, "operator")) in ("+=", "-=", "*=") and value.type != "argument_list":
                sign, two = text(field(q, "operator"))[0], text(field(q, "right"))
                both = f"{two}, {text(value)}" if sign == "*" else f"{text(value)}, {two}"
                yield Edit(1.4, f"join `{short(s)}` and `{short(q)}`", (put(s, f"{kind} {name} = {text(value)} {sign} {two};"), gone(kids[i + 1])))
                yield Edit(1.4, f"join `{short(s)}` and `{short(q)}` with a function of the vector", (put(s, f"{start}{name}.{ {'+': 'add', '-': 'sub', '*': 'scale'}[sign] }({both});"), gone(kids[i + 1])))


def block(node):
    """The statements of a branch without its braces, or None when it is not simple text."""
    code = text(node).strip()
    return code[1:-1].strip() if node.type == "compound_statement" else code


def opposite(cond):
    """`!cond`, in the ways that one writes it."""
    c = inner(cond)
    code = text(c)
    if c.type == "unary_expression" and code.startswith("!"):
        return [text(inner(field(c, "argument")))]
    if c.type == "binary_expression" and text(field(c, "operator")) in OPPOSITE:
        turned = f"{text(field(c, 'left'))} {OPPOSITE[text(field(c, 'operator'))]} {text(field(c, 'right'))}"
        return [turned, f"!({code})"]
    return [f"!{code}" if rank(c) > 14 else f"!({code})"]


def loop_edits(f):
    for n in f.nodes:
        if n.type not in ("for_statement", "while_statement", "do_statement"):
            continue
        cond, body, code = field(n, "condition"), field(n, "body"), short(re.sub(r"\{.*", "", text(n), flags=re.S))
        test = text(inner(cond)) if cond else ""
        inside = block(body)
        if n.type == "for_statement":
            start, step = field(n, "initializer"), field(n, "update")
            first = text(start).rstrip(";") + ";" if start else ""
            if test and "continue" not in inside and n.parent.type == "compound_statement":
                if not (start and start.type == "declaration" and len([v for v in f.variables if v.node == start or v.name in written(start)]) > 1):
                    more = text(step) + ";" if step else ""
                    yield Edit(3, f"write `{code}` as a while loop", (put(n, f"{first} while ({test}) {{ {inside} {more} }}"),))
                    yield Edit(3.5, f"write `{code}` as a do loop", (put(n, f"{first} do {{ {inside} {more} }} while ({test});"),))
            c = inner(cond) if cond else None
            if c and c.type == "binary_expression" and text(field(c, "operator")) in ("<", "!=") and step and "++" in text(step):
                other = "!=" if text(field(c, "operator")) == "<" else "<"
                yield Edit(1.5, f"write `{short(c)}` with `{other}`", (put(field(c, "operator"), other),))
            if start and start.type == "declaration" and step and "++" in text(step) and len(written(start)) == 1:
                yield from walk_array(f, n, body, step, code)
        elif n.type == "while_statement":
            kids = n.parent.named_children
            at = kids.index(n)
            last = body.named_children[-1] if body.type == "compound_statement" and body.named_children else None
            if last and last.type == "expression_statement" and "continue" not in inside and n.parent.type == "compound_statement":
                rest = body.text[1 : last.start_byte - body.start_byte].decode().strip()
                step = text(last).rstrip(";")
                yield Edit(2, f"write `{code}` as a for loop", (put(n, f"for (; {test}; {step}) {{ {rest} }}"),))
                if at and (assignment(kids[at - 1]) or kids[at - 1].type == "declaration"):
                    yield Edit(1.8, f"write `{code}` as a for loop with its start", (gone(kids[at - 1]), put(n, f"for ({text(kids[at - 1])} {test}; {step}) {{ {rest} }}")))
            yield Edit(3, f"write `{code}` as a do loop", (put(n, f"do {{ {inside} }} while ({test});"),))
        else:
            yield Edit(2.5, f"write the do loop until `{short(test)}` as a while loop", (put(n, f"while ({test}) {{ {inside} }}"),))


def walk_array(f, loop, body, step, code):
    """`array[i]` in a loop as a pointer that steps along."""
    counter = next(iter(written(field(loop, "initializer"))))
    spots = defaultdict(list)
    for x in walk(body):
        if x.type == "subscript_expression" and squeeze(text(x)).endswith(f"[{counter}]"):
            spots[squeeze(text(field(x, "argument")))].append(x)
    for array, nodes in spots.items():
        kind = f.types.get(squeeze(text(nodes[0])), "")
        name = f.fresh(nodes[0], loop.parent)
        if kind and name and loop.parent.type == "compound_statement":
            yield Edit(2.5, f"step a pointer `{name}` along `{array}` in `{code}`",
                       (before(loop, f"{kind}* {name} = {array};"), put(step, f"{text(step)}, ++{name}"), *(put(x, fit(f"*{name}", 14, x)) for x in nodes)), adds=True)


def choice_edits(f):
    """`?:` as if and else, and the cases of a switch."""
    for n in f.nodes:
        if n.type == "switch_statement":
            yield from switch_edits(n)
        if n.type != "conditional_expression":
            continue
        c, yes, no = (field(n, k) for k in ("condition", "consequence", "alternative"))
        for other in opposite(c):
            yield Edit(1.8, f"turn `{short(n)}` round", (put(n, f"{other} ? {text(no)} : {text(yes)}"),))
        up, s = n.parent, n.parent.parent
        test = f"if ({text(inner(c))})"
        if up.type == "return_statement":
            yield Edit(1.5, f"write `{short(n)}` as an if with two returns", (put(up, f"{test} return {text(yes)}; return {text(no)};"),))
        elif assignment(s) == up and up.type == "assignment_expression":
            to = text(field(up, "left"))
            yield Edit(1.5, f"write `{short(n)}` as if and else", (put(s, f"{test} {to} = {text(yes)}; else {to} = {text(no)};"),))
        elif up.type == "init_declarator" and s.parent.type == "compound_statement":
            v = f.variable(text(name_of(up)))
            if v and "&" not in v.kind and "const" not in v.kind:
                yield Edit(1.8, f"write `{short(n)}` as if and else", (put(s, f"{spaced(v.kind)}{v.name}; {test} {v.name} = {text(yes)}; else {v.name} = {text(no)};"),))


def branch_edits(f):
    """The forms of an if."""
    for n in f.nodes:
        c = inner(field(n, "condition")) if n.type == "if_statement" else None
        if c is None or c.type == "declaration":
            continue
        yield from test_edits(f, c)
        if field(n, "alternative"):
            yield from else_edits(n, c)
        else:
            yield from nest_edits(n, c)
            yield from early_edits(f, n, c)


def else_edits(n, c):
    yes, other = field(n, "consequence"), field(n, "alternative")
    no, code = other.named_children[-1], short(c)
    for turned in opposite(c):
        yield Edit(1.5, f"turn if and else of `{code}` round", (put(n, f"if ({turned}) {{ {block(no)} }} else {{ {block(yes)} }}"),))
    a, b = (assignment(x) or assignment(x.named_children[0] if x.type == "compound_statement" and len(x.named_children) == 1 else None) for x in (yes, no))
    if a and b and text(field(a, "left")) == text(field(b, "left")):
        to = field(a, "left")
        yield Edit(1.5, f"set `{short(to)}` with `?:` for `{code}`", (put(n, f"{text(to)} = {text(c)} ? {text(field(a, 'right'))} : {text(field(b, 'right'))};"),))
        yield Edit(1.8, f"set `{short(to)}` first and change it if `{code}`", (put(n, f"{text(b)}; if ({text(c)}) {text(a)};"),))
    if leaves(yes) and n.parent.type == "compound_statement":
        braces = ((no.start_byte, no.start_byte + 1, b""), (no.end_byte - 1, no.end_byte, b"")) if no.type == "compound_statement" else ()
        yield Edit(1, f"leave out the else after `{code}`", ((other.start_byte, no.start_byte, GONE), *braces))
    if no.type == "if_statement":
        yield from chain_to_switch(n)


def nest_edits(n, c):
    """One if with `&&` or `||` against two."""
    cond, yes, code = field(n, "condition"), field(n, "consequence"), short(c)
    tests = [t for _, t in chain(c, ("&&",))]
    for i in range(1, len(tests)):
        one, two = (" && ".join(text(t) for t in part) if len(part) > 1 else text(inner(part[0])) for part in (tests[:i], tests[i:]))
        label = f"write `{code}` as two ifs" + (f", the second one from `{short(tests[i])}` on" if len(tests) > 2 else "")
        yield Edit(1.8, label, (put(n, f"if ({one}) {{ if ({two}) {{ {block(yes)} }} }}"),))
    only = yes.named_children[0] if yes.type == "compound_statement" and len(yes.named_children) == 1 else yes
    if only.type == "if_statement" and not field(only, "alternative"):
        both = f"{fit_and(c)} && {fit_and(inner(field(only, 'condition')))}"
        yield Edit(1, f"write the two ifs of `{code}` as one with `&&`", (put(n, f"if ({both}) {{ {block(field(only, 'consequence'))} }}"),))
    if not leaves(yes) or n.parent.type != "compound_statement":
        return
    q = next(iter(following(n)), None)
    if q and q.type == "if_statement" and not field(q, "alternative") and squeeze(block(yes)) == squeeze(block(field(q, "consequence"))):
        d = inner(field(q, "condition"))
        yield Edit(1.3, f"join the tests `{code}` and `{short(d)}` with `||`", (put(cond, f"({text(c)} || {text(d)})"), gone(q)))
    if c.type == "binary_expression" and text(field(c, "operator")) == "||":
        one, two = (text(inner(field(c, side))) for side in ("left", "right"))
        yield Edit(1.5, f"write `{code}` as two ifs", (put(n, f"if ({one}) {text(yes)} if ({two}) {text(yes)}"),))


def following(n):
    kids = [k for k in n.parent.named_children if k.type != "comment"]
    return kids[kids.index(n) + 1:]


def early_edits(f, n, c):
    """An early return or continue against a block, and two returns against one."""
    yes, code = field(n, "consequence"), short(c)
    if n.parent.type != "compound_statement":
        return
    after = following(n)
    if not after and n.parent.parent == f.node and yes.type == "compound_statement":
        yield Edit(1.8, f"return early when not `{code}`", (put(n, f"if ({opposite(c)[0]}) return; {block(yes)}"),))
    if not after or not leaves(yes):
        return
    rest = f.data[after[0].start_byte : after[-1].end_byte].decode()

    def instead(cost, label, new):
        return Edit(cost, label, ((n.start_byte, after[-1].end_byte, new.encode()),))

    back = re.sub(r"\s+", " ", block(yes))
    if back in ("return;", "continue;"):
        for turned in opposite(c):
            yield instead(1.8, f"put what follows `{code}` inside the if", f"if ({turned}) {{ {rest} }}")
    elif len(after) == 1 and after[0].type == "return_statement" and re.fullmatch(r"return .*;", back) and after[0].named_children:
        a, b = back[7:-1], text(after[0].named_children[0])
        yield instead(1.5, f"return with `?:` for `{code}`", f"return {text(c)} ? {a} : {b};")
        if (a.lower(), b.lower()) in (("true", "false"), ("1", "0")):
            yield instead(1.2, f"return `{code}` itself", f"return {text(c)};")
        if (a.lower(), b.lower()) in (("false", "true"), ("0", "1")):
            yield instead(1.2, f"return the opposite of `{code}`", f"return {opposite(c)[0]};")
        for turned in opposite(c):
            yield instead(1.3, f"exchange the two returns at `{code}`", f"if ({turned}) {{ return {b}; }} return {a};")
    else:
        yield Edit(1.8, f"put what follows `{code}` into an else", ((after[0].start_byte, after[-1].end_byte, f"else {{ {rest} }}".encode()),))


def fit_and(node):
    return text(node) if rank(node) >= 4 else f"({text(node)})"


def leaves(node):
    last = node.named_children[-1] if node.type == "compound_statement" and node.named_children else node
    return last.type in ("return_statement", "break_statement", "continue_statement")


def test_edits(f, c):
    """`if (p)` against `if (p != nullptr)`, for each part of a condition."""
    if c.type == "binary_expression" and text(field(c, "operator")) in ("&&", "||"):
        yield from test_edits(f, inner(field(c, "left")))
        yield from test_edits(f, inner(field(c, "right")))
        return
    code, kind = text(c), f.type_of(c)
    if c.type in ("identifier", "field_expression", "call_expression", "subscript_expression"):
        zero = "nullptr" if kind.endswith("*") else "false" if kind == "bool" else "0"
        yield Edit(1.2 if kind.endswith("*") else 1.5, f"compare `{short(c)}` with {zero}", (put(c, f"{code} != {zero}"),))
        if kind in WHOLE and kind not in ("bool", "BOOL"):
            yield Edit(1.6, f"write `{short(c)}` with `> 0`", (put(c, f"{code} > 0"),))
        if kind in ("bool", "BOOL", "u8", "int"):
            yield Edit(2, f"compare `{short(c)}` with true", (put(c, f"{code} == {'true' if kind == 'bool' else 'TRUE'}"),))
    elif c.type == "unary_expression" and code.startswith("!"):
        inside = field(c, "argument")
        kind = f.type_of(inside)
        yield Edit(1.2 if kind.endswith("*") else 1.5, f"compare `{short(inside)}` with 0", (put(c, f"{text(inside)} == {'nullptr' if kind.endswith('*') else 'false' if kind == 'bool' else '0'}"),))
    elif c.type == "binary_expression" and text(field(c, "right")) in ("0", "nullptr", "NULL", "false", "FALSE") and text(field(c, "operator")) in ("==", "!="):
        left = field(c, "left")
        code = text(left) if rank(left) > 14 else f"({text(left)})"
        yield Edit(1, f"test `{short(left)}` without a comparison", (put(c, code if text(field(c, "operator")) == "!=" else f"!{code}"),))
    if c.type == "binary_expression" and text(field(c, "operator")) in ("<", ">", "<=", ">="):
        yield Edit(2, f"write `{short(c)}` with `!`", (put(c, opposite(c)[1].replace(code, opposite(c)[0])),))
    if c.type == "binary_expression" and text(field(c, "right")) in ("true", "TRUE") and text(field(c, "operator")) == "==":
        yield Edit(1, f"test `{short(field(c, 'left'))}` without a comparison", (put(c, text(field(c, "left"))),))


def pointer_tests(f):
    """`if (find())` against `if (find() != nullptr)`, only for pointers and numbers. Nobody writes `isDead() != false`."""
    for n in f.nodes:
        c = inner(field(n, "condition")) if n.type in ("if_statement", "while_statement") else None
        for e in test_edits(f, c) if c else ():
            code = e.patches[0][2].decode()
            if "without a comparison" in e.label:
                bool_like = ("false", "true", "FALSE", "TRUE")
                if not any(f.data[e.patches[0][0] : e.patches[0][1]].decode().endswith(w) for w in bool_like):
                    yield e
            elif code.endswith("nullptr"):
                yield e
            elif code.endswith(("!= 0", "== 0")) and re.sub(r" [!=]= 0$", "", code).endswith(")"):
                yield e._replace(cost=2)


def switch_edits(n):
    """Two cases in the other order. Only cases that end with break or return."""
    body = field(n, "body")
    cases = [k for k in body.named_children if k.type == "case_statement"]
    ends = [bool(k.named_children) and leaves(k.named_children[-1]) for k in cases]
    for i in range(len(cases) - 1):
        if ends[i] and ends[i + 1] and (i == 0 or ends[i - 1]):
            a, b = cases[i], cases[i + 1]
            yield Edit(1.5, f"exchange `{short(text(a).split(':')[0])}` and `{short(text(b).split(':')[0])}`", (put(a, text(b)), put(b, text(a))))


def chain_to_switch(n):
    """`if (x == 1) .. else if (x == 2) ..` as a switch."""
    parts, node, subject = [], n, None
    while node and node.type == "if_statement":
        c = inner(field(node, "condition"))
        if c.type != "binary_expression" or text(field(c, "operator")) != "==" or not is_literal(field(c, "right")):
            return
        if subject not in (None, squeeze(text(field(c, "left")))):
            return
        subject = squeeze(text(field(c, "left")))
        parts.append((f"case {text(field(c, 'right'))}:", field(node, "consequence")))
        other = field(node, "alternative")
        node = other.named_children[-1] if other and other.named_children else None
    if node:
        parts.append(("default:", node))
    if len(parts) > 1 and not any("break;" in text(b) for _, b in parts):
        body = " ".join(f"{name} {block(b)}{'' if leaves(b) else ' break;'}" for name, b in parts)
        yield Edit(1.8, f"write the ifs on `{short(subject)}` as a switch", (put(n, f"switch ({subject}) {{ {body} }}"),))


def wanted_probes(f):
    """The expressions whose type the edits need, each with the statement that it stands in: (place, code)."""
    # The first place is for the type of the probe itself.
    out, seen = [(f.body.start_byte + 1, "0")], set()
    for n in f.nodes:
        if n.type not in ("field_expression", "call_expression", "subscript_expression", "identifier", "binary_expression", "pointer_expression", "conditional_expression", "unary_expression"):
            continue
        up = n.parent
        if is_literal(n) or f.variable(text(n)) or (up.type == "call_expression" and field(up, "function") == n) or up.type in ("qualified_identifier", "declaration"):
            continue
        codes = dict.fromkeys(c for c in (squeeze(text(n)), *(squeeze(x[2]) for x in inline_forms(f, n) if x[3])) if c not in seen)
        spot, loops = n, []
        while spot.parent and spot.parent.type not in ("compound_statement", "case_statement"):
            spot = spot.parent
            loops.append(spot)
        if spot.parent is None or spot.type == "case_statement" or any(x.type == "for_statement" and names_declared(x) & names_used(n) for x in loops):
            continue
        if spot.parent.type == "case_statement" and field(spot.parent, "value") == spot:
            continue
        seen.update(codes)
        out.extend((spot.start_byte, code) for code in codes)
    return out
