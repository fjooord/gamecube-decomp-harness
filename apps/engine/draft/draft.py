#!/usr/bin/env python3
"""draft --unit U --function F: what the original does at the C level that our source does not. Prints one JSON object.

It decompiles the original object and our object with the same decompiler (m2c) and compares the two texts.
Lines that differ only in register or stack names are left out.
"""
import argparse
import difflib
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import like

GAME = Path(os.environ.get("GAME", "/work"))
M2C = Path(os.environ.get("M2C", "/opt/gc/m2c"))
VERSION = "GMSJ01"
FULL_BELOW = 95.0
MAX_LINES = 200


def run(*command, cwd=GAME, timeout=60):
    return subprocess.run(command, cwd=cwd, capture_output=True, text=True, errors="replace", timeout=timeout)


def compile_ours(base, folder):
    """The file as it is now, next to the build and not into it. The recorder also tells the line of each instruction."""
    recorded = like.record(base, folder, folder / "notes")
    if recorded:
        return recorded, None
    line = run("ninja", "-t", "commands", "-s", base).stdout.split(" && ")[0]
    command = shlex.split(line)
    if "-o" not in command:
        return None, f"no build command for {base}"
    command[command.index("-o") + 1] = str(folder)
    made = run(*command)
    out = folder / Path(base).name
    return (out, None) if out.exists() and not made.returncode else (None, (made.stdout + made.stderr)[-900:])


def instructions(asm, function):
    """The original's instructions as text, in order."""
    body = re.search(rf'^\.fn "?{re.escape(function)}"?, .*\n((?:.*\n)*?)\.endfn', asm.read_text(), re.M)
    return [" ".join(l.split("*/", 1)[1].split()) for l in (body[1].split("\n") if body else []) if l.startswith("/*")]


def disassemble(obj, folder, name):
    out = folder / f"{name}.s"
    made = run("build/tools/dtk", "elf", "disasm", str(obj), str(out))
    if made.returncode:
        raise RuntimeError(f"dtk: {(made.stdout + made.stderr)[-300:]}")
    text = out.read_text()
    # m2c knows a jump table by its name. MWCC numbers it like a string.
    for table in re.findall(r'^\.obj "(@\d+)", local\n\s*\.rel ', text, re.M):
        text = text.replace(f'"{table}"', f"jtbl_{table[1:]}")
    out.write_text(text)
    return out


def decompile(asm, function):
    made = run(sys.executable, "-m", "m2c.main", "--valid-syntax", "--no-casts", "-t", "ppc-mwcc-c++",
               "--function", function, str(asm), cwd=M2C)
    start = [m.start() for m in re.finditer(rf"^[^\n;]*{re.escape(function)}\([^\n]*\{{$", made.stdout, re.M)]
    if not start:
        return None, " ".join((made.stdout + made.stderr).split())[:300]
    return made.stdout[start[-1]:], None


VARIABLE = r"(?:temp|var|phi)_(?:[rf]\d+|ctr|cr\d_\w+|ret|lr|xer\w*)(?:_\d+)*|sp[0-9A-F]+|saved_reg_\w+"
DECLARATION = re.compile(rf"^    [\w:<>, \*]+?[ \*](?:{VARIABLE})(?:\[[^\]]*\])*;(?:\s*/\*.*\*/)?$")


def lines(text):
    """Readable lines: without declarations, and without the numbers that MWCC gives strings and statics."""
    text = re.sub(r"(\w)\$\d+", r"\1", text)
    text = re.sub(r"\.\.\.\w+\.0(?: \+ 0x[0-9A-F]+)?|(?<!\w)@\d+(?: \+ 0x[0-9A-F]+)?", "@", text)
    text = re.sub(r"M2C_FIELD\((\w+), [^,()]+(?:\([^()]*\)[^,()]*)*, (?:0x)?([0-9A-F]+)\)", r"\1->unk\2", text)
    return [l.rstrip() for l in text.split("\n") if l.strip() and not DECLARATION.match(l)]


def key(line):
    """What a line says, without the names and types that m2c only guesses."""
    line = re.sub(rf"\b(?:{VARIABLE})\b", "_", re.sub(r"\b(loop|block)_\d+", r"\1", line))
    line = re.sub(r"\bstruct __vt__[\w<>,]+ \*+", "", line)
    line = re.sub(r"\bvtable([0-9A-F]+)\b", r"unk\1", line)
    return re.sub(r"^[^\s(][^(]*?[ *](?=[\w@<>,$]+\()", "", line).strip()


def compare(original, ours):
    a, b = lines(ours), lines(original)
    changes, renamed = [], 0
    for tag, a1, a2, b1, b2 in difflib.SequenceMatcher(None, [key(l) for l in a], [key(l) for l in b], autojunk=False).get_opcodes():
        if tag == "equal":
            renamed += sum(x != y for x, y in zip(a[a1:a2], b[b1:b2]))
        else:
            changes.append({"ours": a[a1:a2], "original": b[b1:b2]})
    return changes, renamed


def draft(unit_name, function):
    units = {u["name"]: u for u in json.loads((GAME / "objdiff.json").read_text())["units"]}
    unit = units.get(unit_name)
    if not unit or not unit.get("target_path") or not unit.get("base_path"):
        raise LookupError(f"no unit {unit_name} with a source file")
    report = json.loads((GAME / f"build/{VERSION}/report.json").read_text())
    score = next((f.get("fuzzy_match_percent", 0.0) for u in report["units"] if u["name"] == unit_name
                  for f in u.get("functions", []) if f["name"] == function), None)
    answer = {"function": function, "unit": unit_name, "built_score": score, "from": "m2c"}
    with tempfile.TemporaryDirectory() as tmp, ThreadPoolExecutor(2) as pool:
        tmp = Path(tmp)
        first = pool.submit(lambda: decompile(disassemble(unit["target_path"], tmp, "original"), function))
        ours, trouble = None, None
        obj, compiler = compile_ours(unit["base_path"], tmp)
        if obj:
            ours, trouble = decompile(disassemble(obj, tmp, "ours"), function)
        original, failed = first.result()
        similar = []
        if obj and (tmp / "notes").exists():
            similar = like.find(unit_name, function, unit["metadata"]["source_path"], GAME / unit["target_path"], obj, tmp / "notes",
                                instructions(tmp / "original.s", function))
    if original is None:
        return answer | {"like": similar, "changes": None, "draft": None, "note": f"m2c cannot read the original: {failed}"}
    changes, renamed = compare(original, ours) if ours else (None, 0)
    if compiler:
        note = f"Our file does not compile, so there is nothing to compare: {compiler}"
    elif ours is None:
        note = f"Our object has no readable copy of this function. It can be inlined into its callers. {trouble}"
    elif changes:
        note = "Each change shows our lines and the original's lines."
    else:
        note = (f"Both say the same at the C level. {renamed} lines differ only in register or stack names. "
                "Look at the order of statements, declarations, temporaries, and what is inlined.")
    if similar:
        note += " `like` shows matched code of this game that makes instructions the original has here and ours does not."
    if not like.INDEX.exists():
        note += f" The prepared game has no index of the code that people wrote ({like.INDEX.relative_to(GAME)}), so `like` is not looked up."
    more = 0
    while changes and len(changes) > 1 and sum(len(c["ours"]) + len(c["original"]) for c in changes) > MAX_LINES:
        changes.pop()
        more += 1
    text = lines(original)
    if changes and (score or 0) >= FULL_BELOW:
        text = None
    elif len(text) > MAX_LINES:
        text = text[:MAX_LINES] + [f"... {len(text) - MAX_LINES} more lines"]
    if similar:
        answer["like"] = similar
    return answer | {"changes": changes, "more_changes": more, "names_only": renamed, "note": note, "draft": "\n".join(text) if text else None}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--unit", required=True)
    parser.add_argument("--function", required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(draft(args.unit, args.function), ensure_ascii=False))
    except LookupError as error:
        print(json.dumps({"error": str(error)}))
        sys.exit(2)
    except (RuntimeError, subprocess.TimeoutExpired) as error:
        print(json.dumps({"error": str(error)[:600]}))
