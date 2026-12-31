"""The smaller promises of the contract: wrong calls, `gc keep`, new files, and real MWCC when Blood gives no answer. Runs in a sandbox: python3 others.py GC"""
import concurrent.futures, json, os, shutil, subprocess, sys, tempfile

from real import gc, gc_test

tool = sys.argv[1]
UNIT, FUNCTION, SOURCE = "mario/JSystem/JKernel/JKRExpHeap", "allocFromHead__10JKRExpHeapFUli", "libs/JSystem/src/JKernel/JKRExpHeap.cpp"
first = open(SOURCE, encoding="utf-8").readline()
status = lambda: subprocess.run(["git", "status", "--porcelain"], capture_output=True, text=True).stdout
bad = 0


def show(name, ok, got):
    global bad
    bad += not ok
    print("ok " if ok else "BAD", name, "" if ok else str(got)[:700])


run = subprocess.run([tool, "test", "--function", FUNCTION], capture_output=True, text=True)
show("a wrong call exits 2 with an error", run.returncode == 2 and run.stdout.startswith('{"error":'), run)

now = gc(tool, "diff", "--function", FUNCTION)
new = f"--- /dev/null\n+++ b/libs/JSystem/include/brand/new.hpp\n@@ -0,0 +1 @@\n+#define NEW 1\n--- a/{SOURCE}\n+++ b/{SOURCE}\n@@ -1 +1,2 @@\n+#include <brand/new.hpp>\n {first}"
broken = f"--- a/{SOURCE}\n+++ b/{SOURCE}\n@@ -1 +1,2 @@\n+int x = NEW;;;)\n {first}"
got = {r["id"]: r for r in gc_test(tool, UNIT, FUNCTION, [new, broken, "no diff", new.replace("+#include", "+// #include")])}
show("a patch that adds a file in a new folder", got["0"]["score"] == now["score"] and got["0"]["delta"] == 0, got["0"])
show("a patch that does not compile gives the compiler's words", got["1"]["score"] is None and "JKRExpHeap.cpp" in got["1"]["error"], got["1"])
show("text that is no patch gives an error for that variant only", got["2"]["score"] is None and "unified diff" in got["2"]["error"] and got["3"]["score"] == now["score"], got["2"])
show("/work is the same afterwards", status() == "", status())

with concurrent.futures.ThreadPoolExecutor(16) as pool:
    together = list(pool.map(lambda _: gc_test(tool, UNIT, FUNCTION, [new])[0], range(96)))
show("96 calls on the same file, 16 at once, all give the same answer", {(r["score"], r["delta"], r["error"]) for r in together} == {(now["score"], 0, None)}, {(r["score"], r["delta"], r["error"]) for r in together})

# Edits as plain text.
text = [
    {"edits": [{"path": SOURCE, "old": first, "new": f"#include <brand/new.hpp>\n{first}"}, {"path": "libs/JSystem/include/brand/new.hpp", "old": "", "new": "#define NEW 1\n"}]},
    {"edits": [{"path": f"/work/{SOURCE}", "old": first, "new": f"int x = NEW;;;)\n{first}"}]},
    {"edits": [{"path": SOURCE, "old": first.replace("#include", "#inclvde"), "new": ""}]},
    {"edits": [{"path": SOURCE, "old": "#include", "new": "// #include"}]},
    {"edits": [{"path": "src/none.cpp", "old": "a", "new": "b"}]},
    {"edits": [{"path": "../etc/passwd", "old": "a", "new": "b"}]},
    {"patch": new, "edits": [{"path": SOURCE, "old": first, "new": ""}]},
    {"patch": new.replace(first, "another line\n")},
]
got = {r["id"]: r for r in gc_test(tool, UNIT, FUNCTION, text)}
edit_error = lambda r, *words: r["error_kind"] == "edit" and r["score"] is None and r["patch"] is None and all(w in r["error"] for w in words)
show("text edits, with a new file: scored, and the diff comes back", got["0"]["score"] == now["score"] and "+++ b/libs/JSystem/include/brand/new.hpp" in got["0"]["patch"] and "+#include <brand/new.hpp>" in got["0"]["patch"], got["0"])
show("a text edit that does not compile is a compile error, with its diff", got["1"]["error_kind"] == "compile" and "+int x = NEW;;;)" in got["1"]["patch"], got["1"])
show("a text that is not there names the nearest line", edit_error(got["2"], "found 0 times", "nearest is line 1", first.strip()), got["2"])
show("a text that is there more than once says how often", edit_error(got["3"], f"found {open(SOURCE, encoding='utf-8').read().count('#include')} times", "at the lines 1,"), got["3"])
show("a file that is not there, or not below /work", edit_error(got["4"], "no file src/none.cpp") and edit_error(got["5"], "below /work"), (got["4"], got["5"]))
show("both forms at once, and a diff with a wrong line, are edit errors too", edit_error(got["6"], "not both") and edit_error(got["7"], "does not apply"), (got["6"], got["7"]))
show("/work is the same afterwards", status() == "", status())

# A header that other files hold. The worker's own file defines MINE, so only the others see the bad line.
report = json.load(open("build/gc-base/report.json"))["units"]
good = next(f["name"] for f in next(u for u in report if u["name"] == UNIT)["functions"] if f.get("fuzzy_match_percent") == 100)
HEADER = "libs/JSystem/include/JSystem/JKernel/JKRHeap.hpp"
mine = {"path": SOURCE, "old": first, "new": f"#define MINE\n{first}"}
guard = open(HEADER, encoding="utf-8").read().split("\n")[0] + "\n"
header = lambda line: {"edits": [mine, {"path": HEADER, "old": guard, "new": f"{line}\n{guard}"}]}
got = {r["id"]: r for r in gc_test(tool, UNIT, good, [header("#ifndef MINE\nint broken = ;\n#endif"), header("// nothing"), {"edits": [mine]}])}
show("a header edit that breaks other files: it names one, with its unit", got["0"]["score"] == 100 and got["0"]["worse"] and all(w["unit"] != UNIT for w in got["0"]["worse"]) and "stopped" in got["0"]["other_files"], got["0"])
some, total = (int(n) for n in got["1"].get("other_files", "0 of 0").split()[:3:2])
show("a header edit that hurts nothing: it says how many files it compiled", got["1"]["worse"] == [] and 0 < some <= total, got["1"])
show("an edit of no header says nothing about other files", got["2"]["score"] == 100 and "other_files" not in got["2"], got["2"])
show("/work is the same afterwards", status() == "", status())


def keep(form, content):
    with tempfile.NamedTemporaryFile("w", newline="") as f:
        f.write(content)
        f.flush()
        return gc(tool, "keep", form, f.name)


clean = lambda: subprocess.run("git checkout -q HEAD -- . && git clean -qfd", shell=True, check=True)
half = keep("--edits", json.dumps({"edits": [{"path": SOURCE, "old": first, "new": ""}, {"path": SOURCE, "old": "not there", "new": ""}]}))
show("gc keep --edits is all or nothing", half["kept"] is False and half["error_kind"] == "edit" and status() == "", (half, status()))

# One of the eight files with Windows line ends.
WINDOWS = "libs/JSystem/src/JStage/JSGCamera.cpp"
was = open(WINDOWS, "rb").read()
lines = was.decode().split("\r\n")
change = {"path": WINDOWS, "old": "\n".join(lines[:3]) + "\n", "new": "\n".join(lines[:3]) + "\n// one\n// two\n"}
want = was.replace("\r\n".join(lines[:3]).encode() + b"\r\n", "\r\n".join(lines[:3]).encode() + b"\r\n// one\r\n// two\r\n", 1)
kept = keep("--edits", json.dumps([change]))
show("a file with Windows line ends keeps them", kept == {"kept": True, "files": [WINDOWS]} and open(WINDOWS, "rb").read() == want, kept)
clean()
unit = next(u for u in report if u["name"] == "mario/JSystem/JStage/JSGCamera")
tried = gc_test(tool, unit["name"], unit["functions"][0]["name"], [{"edits": [change]}])[0]
kept = keep("--patch", tried["patch"] or "")
show("and its diff from gc test fits gc keep --patch", tried["score"] is not None and kept["kept"] and open(WINDOWS, "rb").read() == want, (tried, kept))
clean()
try:
    open("build/gc-base/revision", "a").close()
    show("the base is read-only", False, "it opened for writing")
except OSError as e:
    show("the base is read-only", True, e)

# The same gc beside compilers that crash, refuse or are missing.
for name, script in (("asks for real MWCC (98)", "exit 98"), ("crashes", "kill -SEGV $$"), ("is missing", None)):
    folder = tempfile.mkdtemp()
    shutil.copy(tool, folder)
    if script:
        os.makedirs(f"{folder}/blood/GC/1.2.5")
        with open(f"{folder}/blood/GC/1.2.5/mwblood", "w") as f:
            f.write(f"#!/bin/sh\n{script}\n")
        os.chmod(f"{folder}/blood/GC/1.2.5/mwblood", 0o755)
    r = gc_test(f"{folder}/gc", UNIT, FUNCTION, [new])[0]
    show(f"Blood {name}: real MWCC decides, with the same score", r["score"] == now["score"] and r["decided_by"] == "real", r)

with tempfile.NamedTemporaryFile("w", suffix=".patch") as f:
    f.write(new.rstrip("\n"))
    f.flush()
    kept = gc(tool, "keep", "--patch", f.name)
    show("gc keep puts a patch into /work", kept == {"kept": True, "files": ["libs/JSystem/include/brand/new.hpp", SOURCE]} and SOURCE in status(), kept)
    again = gc(tool, "keep", "--patch", f.name)
    show("gc keep refuses a patch that does not apply", again.get("kept") is False and "does not apply" in again["error"] and again["error_kind"] == "edit", again)
sys.exit(bool(bad))
