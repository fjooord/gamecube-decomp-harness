"""The smaller promises of the contract: wrong calls, `gc keep`, new files, and real MWCC when Blood gives no answer. Runs in a sandbox: python3 others.py GC"""
import os, shutil, subprocess, sys, tempfile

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
    show("gc keep refuses a patch that does not apply", again.get("kept") is False and "does not apply" in again["error"], again)
sys.exit(bool(bad))
