"""The native MWCC port scores candidates, and stock MWCC decides each match.

Runs checkdiff.py on a small project with stand-ins for the external programs: a runner
that plays stock MWCC, a port that can misbehave, and an objdiff-cli that calls an object
exact when its bytes equal the target object.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

TOOLS = Path(__file__).resolve().parent
UNIT = "build/GALE01/src/melee/lb/unit.o"

# Both compilers log one line per run. The object is a function of the source text.
STOCK = """#!/bin/sh
echo stock >> "$COMPILE_LOG"
while [ $# -gt 0 ]; do case $1 in -c) src=$2;; -o) out=$2;; esac; shift; done
grep -q SYNTAX_ERROR "$src" && { echo "stock says no"; exit 2; }
sed 's/^/object of /' "$src" > "$out"
"""
PORT = STOCK.replace("echo stock >>", "echo port >>")
OBJDIFF = """#!/bin/sh
while [ $# -gt 0 ]; do case $1 in -1) target=$2;; -2) made=$2;; esac; shift; done
if cmp -s "$target" "$made"; then p=100.0; else p=90.0; fi
echo '{"left": {"symbols": [{"name": "fn", "match_percent": '$p'}]}}'
"""
MATCH, MISS = "matching source\n", "other source\n"


def write(path: Path, text: str, mode: int = 0o644) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    path.chmod(mode)
    return path


@pytest.fixture()
def project(tmp_path: Path):
    root = tmp_path / "checkout"
    write(root / "build.ninja", "rule mwcc_sjis\n  command = wibo sjiswrap.exe mwcceppc.exe $cflags -c $in -o $basedir\n"
          f"build {UNIT}: mwcc_sjis src/melee/lb/unit.c\n  mw_version = GC/1.2.5n\n  cflags = -O4,p\n")
    write(root / "objdiff.json", json.dumps({"units": [{"name": "main/melee/lb/unit", "base_path": UNIT,
          "target_path": "build/GALE01/obj/melee/lb/unit.o", "metadata": {"source_path": "src/melee/lb/unit.c"}}]}))
    write(root / "build/GALE01/report.json", json.dumps({"units": [{"name": "main/melee/lb/unit", "functions": [{"name": "fn"}]}]}))
    write(root / "build/GALE01/obj/melee/lb/unit.o", "object of " + MATCH)
    write(root / "build/compilers/GC/1.2.5n/mwcceppc.exe", "stock")
    write(root / "build/tools/sjiswrap.exe", "sjiswrap")
    env = dict(os.environ, ORCH_GAME_REPO_ROOT=str(root), COMPILE_LOG=str(tmp_path / "log"),
               MWCC_WIBO=str(write(tmp_path / "wibo", STOCK, 0o755)), OBJDIFF_CLI=str(write(tmp_path / "objdiff-cli", OBJDIFF, 0o755)),
               NINJA_COMPILE_CACHE_DIR=str(tmp_path / "cache"))

    def check(source: str, port: str | None = PORT, **extra: str):
        """(exit code, verdict line, compilers that ran)"""
        write(root / "src/melee/lb/unit.c", source)
        native = root / "build/compilers-fast/GC/1.2.5n/mwblood"
        native.unlink(missing_ok=True)
        if port is not None:
            write(native, port, 0o755)
        (tmp_path / "log").write_text("")
        run = subprocess.run([sys.executable, str(TOOLS / "checkdiff.py"), "--summary", "fn"], env={**env, **extra}, capture_output=True, text=True)
        return run.returncode, run.stdout.splitlines()[-1], (tmp_path / "log").read_text().split()

    return check


@pytest.mark.parametrize(
    ("source", "port", "extra", "code", "verdict", "ran"),
    [
        pytest.param(MISS, PORT, {}, 1, "fn: FAIL (90.00000%)", ["port"], id="the port alone scores a miss"),
        pytest.param(MATCH, PORT, {}, 0, "fn: PASS", ["port", "stock"], id="stock confirms a match"),
        pytest.param(MISS, PORT.replace("object of /' \"$src\"", "object of /' \"$MATCHING\""), {}, 1, "fn: FAIL (90.00000%)",
                     ["port", "stock"], id="stock refuses a false match"),
        pytest.param("SYNTAX_ERROR\n", PORT, {}, 1, "fn: ERROR (compile failed)", ["port"], id="the port alone rejects bad source"),
        pytest.param(MATCH, "#!/bin/sh\necho port >> \"$COMPILE_LOG\"\nexit 98\n", {}, 0, "fn: PASS", ["port", "stock"], id="the port is not sure"),
        pytest.param(MISS, "#!/bin/sh\necho port >> \"$COMPILE_LOG\"\nkill -SEGV $$\n", {}, 1, "fn: FAIL (90.00000%)", ["port", "stock"], id="the port crashes"),
        pytest.param(MISS, "not a program for this system", {}, 1, "fn: FAIL (90.00000%)", ["stock"], id="the port cannot run here"),
        pytest.param(MISS, None, {}, 1, "fn: FAIL (90.00000%)", ["stock"], id="no port installed"),
        pytest.param(MISS, PORT, {"MWCC_FAST_DISABLE": "1"}, 1, "fn: FAIL (90.00000%)", ["stock"], id="turned off"),
    ],
)
def test_checkdiff_verdict(project, tmp_path, source, port, extra, code, verdict, ran) -> None:
    extra = {**extra, "MATCHING": str(write(tmp_path / "matching.c", MATCH))}
    got_code, got_verdict, got_ran = project(source, port, **extra)
    assert (got_code, got_ran) == (code, ran)
    assert got_verdict.startswith(verdict)
