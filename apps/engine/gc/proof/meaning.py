"""A second opinion on `stack_only`, written apart from gc: which instructions of two functions differ by what they do?

It reads the objects with stack_compare.py of the old harness, and says for each word what it refers to: a name, or the bytes of a constant.
As a program it shows a reader every row of a function where the text or the symbol differs, the game on the left: python3 meaning.py FOLDER_OF_STACK_COMPARE UNIT FUNCTION [UNIT FUNCTION...]
"""
import re, subprocess, sys

sc = None  # stack_compare, set by the caller


def width(w):
    op = w >> 26
    return {34: 1, 35: 1, 40: 2, 41: 2, 42: 2, 43: 2, 32: 4, 33: 4, 48: 4, 49: 4, 50: 8, 51: 8}.get(op, sys.maxsize)


def plain(name):
    """The name without the number of a class inside of a function, and without its length: both depend on the other functions of the file."""
    for m in re.finditer(r"(?=(\d+)(\w+\$)\d+(\w*?_cpp))", name):
        if int(m[1]) == m.end(3) - m.end(1):
            return name[: m.start(1)] + m[2] + m[3] + plain(name[m.end(3) :])
    return name


def thing(obj, section, at, depth=0, limit=sys.maxsize):
    """(name, what) of the thing at a place. `what` is the bytes of a constant without a name, with what its pointers point to."""
    sec = obj.sections[section]
    if sec.is_exec:
        f = obj.function_at(section, at)
        return (plain(f.name), at - f.start) if f else ("?", sec.name, at)
    for s in obj.symbols:
        if s.shndx == section and s.size and s.value <= at < s.value + s.size and s.type != sc.STT_SECTION:
            inside = at - s.value
            named = not re.match(r"[@.]|lbl_|jumptable_", s.name)
            numbered = re.fullmatch(r"(.+?)\$(?:\d+|localstatic\d+\$.*)|(@)\d+", s.name)
            if sec.type == sc.SHT_NOBITS:
                return ("static", numbered[1] or "@", s.name, inside) if numbered else (s.name, inside)
            if named and not numbered:
                return (plain(s.name), inside)
            size = min(s.size - inside, limit)
            data = sec.data[at : at + size].rstrip(b"\0")
            points = sorted((r.offset - at, target(obj, r, depth + 1)) for r in sec.relocs if at <= r.offset < at + size) if depth < 8 else ["deep"]
            return ("value", (numbered[1] if numbered else "") or "", data, tuple(points), sec.name if sec.name in (".data", ".sdata") else "")
    return ("?", sec.name, at)


def target(obj, r, depth=0, limit=sys.maxsize):
    s = r.sym
    if not 0 < s.shndx < len(obj.sections):
        m = re.fullmatch(r"(.+)\$localstatic\d+\$.*", s.name)
        return ("static", m[1], s.name, r.addend) if m else (plain(s.name), r.addend)
    return thing(obj, s.shndx, s.value + r.addend, depth, limit)


def references(obj, fn):
    """word index -> what it refers to, and the bits that only hold a place. Follows a register that holds the start of the constants."""
    words, relocs, out = sc._function_words(obj, fn), obj.relocs_by_word(fn.section), {}
    bases = {}
    for i, w in enumerate(words):
        for r in relocs.get(fn.start + 4 * i, []):
            what = target(obj, r, limit=width(w))
            start = r.type in (4, 6) and 0 < r.sym.shndx < len(obj.sections) and not obj.sections[r.sym.shndx].is_exec and r.sym.value + r.addend == 0
            out[i] = (("start", obj.sections[r.sym.shndx].name, what, r.sym.name.startswith("...")) if start else what, sc.RELOC_FIELD_MASK[r.type], r.type)
            if r.type == 4 and w >> 26 == 14 and (w >> 21) & 31 >= 14:
                bases.setdefault((w >> 21) & 31, []).append((i, r))
    for reg, made in bases.items():
        changes = [i for i, w in enumerate(words) if writes(w, reg)]
        for at, r in made:
            end = min((i for i in changes if i > at), default=len(words))
            # The register holds that address up to its next change, unless a branch from elsewhere comes in between.
            if len(changes) > 1 and any(at < i + d // 4 < end and not at <= i <= end for i, d in jumps(words)):
                continue
            inside = 0 < r.sym.shndx < len(obj.sections)
            for i in range(at + 1, min(end + 1, len(words))):
                w = words[i]
                op = w >> 26
                if i in out or (w >> 16) & 31 != reg:
                    continue
                if op == 14 or 32 <= op <= 55:
                    off = r.addend + sc._sext(w & 0xFFFF, 16)
                    out[i] = (thing(obj, r.sym.shndx, r.sym.value + off, limit=width(w)) if inside else (r.sym.name, off), 0xFFFF, 0)
    return words, out


def jumps(words):
    return [(i, sc._branch_disp(w)[0]) for i, w in enumerate(words) if not w & 1 and sc._branch_disp(w)]


def writes(w, reg):
    """Does the instruction give the register a new value?"""
    op, d, a = w >> 26, (w >> 21) & 31, (w >> 16) & 31
    if op == 46:
        return d <= reg
    if op in (7, 8, 12, 13, 14, 15, 32, 33, 34, 35, 40, 41, 42, 43):
        return d == reg or (op in (33, 35, 41, 43) and a == reg)
    if 20 <= op <= 29 or op in (37, 39, 45, 49, 51, 53, 55):
        return a == reg
    if op == 31:
        xo = (w >> 1) & 0x3FF
        if xo in (24, 26, 28, 60, 124, 284, 316, 412, 444, 476, 536, 792, 824, 922, 954):
            return a == reg
        return d == reg and xo not in (0, 32, 151, 183, 215, 247, 407, 439, 467, 535, 567, 599, 631, 661, 662, 663, 695, 725, 727, 759, 918, 983)
    return False


class Statics:
    """The numbers of static variables depend on the rest of the file: here the first one of a kind that a function uses is number 1."""

    def __init__(self):
        self.seen = {}

    def __call__(self, what):
        if what and what[0] == "start":
            return (*what[:2], self(what[2]), what[3])
        if what and what[0] == "static":
            names = self.seen.setdefault(what[1], [])
            if what[2] not in names:
                names.append(what[2])
            return ("static", what[1], names.index(what[2]) + 1, what[3])
        return what


def same(a, b):
    if a and b and a[0] == "start" and b[0] == "start" and (a[3] or b[3]) and a[1] == b[1]:
        return True  # ours names the start of all constants: every read from there is compared on its own
    a, b = (x[2] if x and x[0] == "start" else x for x in (a, b))
    return a == b


def differences(ours, f, theirs, g):
    """[(index, our reference, their reference, "code" or "stack")]"""
    (xs, rx), (ys, ry) = references(ours, f), references(theirs, g)
    if len(xs) != len(ys):
        return [(min(len(xs), len(ys)), len(xs), len(ys), "code")]
    out, sx, sy = [], Statics(), Statics()
    for i, (x, y) in enumerate(zip(xs, ys)):
        (a, m, k), (b, n, q) = rx.get(i, (None, 0, None)), ry.get(i, (None, 0, None))
        a, b = sx(a), sy(b)
        mask = ~(m | n) & 0xFFFFFFFF
        if not same(a, b) or k != q:
            out.append((i, a, b, "code"))
        elif x & mask != y & mask:
            out.append((i, a, b, "stack" if not (m | n) and sc.stack_word_pair(x, y) and not (x >> 26 in (12, 13) and (sc.carry_live(xs, i) or sc.carry_live(ys, i))) else "code"))
    return out


def text(what):
    if not what:
        return ""
    if what[0] == "start":
        return f"start of {what[1]}: {text(what[2])}"
    if what[0] == "value":
        data = what[2]
        plain = data.decode("latin-1") if len(data) > 3 and all(32 <= c < 127 for c in data) else "0x" + (data.hex() or "0")
        return f"{what[1]}[{plain[:34]}]" + (f" + {len(what[3])} pointers" if what[3] else "")
    if what[0] == "static":
        return f"{what[1]}$ no. {what[2]}+{what[3]}"
    return f"{what[0]}+{what[1]}" if what[1] else str(what[0])


def show(unit, name):
    side = []
    for d in ("obj", "src"):
        path = f"build/GMSJ01/{d}/{unit.split('/', 1)[1]}.o"
        obj = sc.ElfObject.from_path(path)
        fn = obj.keyed_functions()[name]
        run = subprocess.run(["build/binutils/powerpc-eabi-objdump", "-d", "-M", "gekko", "--no-show-raw-insn", f"--start-address={fn.start}", f"--stop-address={fn.start + fn.size}", "-j", fn.section.name, path], capture_output=True, text=True).stdout
        lines = [re.sub(r"\s+", " ", re.sub(r"[0-9a-f]+ <.*?(\+0x[0-9a-f]+)?>", r"\1", l.split(":\t")[1])).strip() for l in run.splitlines() if re.match(r" *[0-9a-f]+:\t", l)]
        names = {(o - fn.start) // 4: r[0].sym.name for o, r in obj.relocs_by_word(fn.section).items() if fn.start <= o < fn.start + fn.size}
        side.append((obj, fn, lines, references(obj, fn)[1], Statics(), names))
    (theirs, g, a, ra, sa, na), (ours, f, b, rb, sb, nb) = side
    diff = {d[0]: d[3] for d in differences(ours, f, theirs, g)}
    print(f"===== {unit} {name}: {len(a)} instructions, {sum(v == 'stack' for v in diff.values())} differ in the stack, {sum(v == 'code' for v in diff.values())} in code")
    for i, (x, y) in enumerate(zip(a, b)):
        p, q = (f"{names.get(i, '')} {text(st(refs.get(i, (None,))[0]))}" for names, st, refs in ((na, sa, ra), (nb, sb, rb)))
        if x != y or p != q or diff.get(i) == "code":
            print(f"{i:5} {diff.get(i, 'same'):5} {x:30} {p:52} | {y:30} {q}")


if __name__ == "__main__":
    sys.path.insert(0, sys.argv[1])
    import stack_compare as sc  # noqa: F811

    for unit, name in zip(sys.argv[2::2], sys.argv[3::2]):
        show(unit, name)
