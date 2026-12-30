"""How long `gc test` takes for 1, 8 and 32 variants of one function, and what each part of it costs. Runs in a sandbox: python3 speed.py GC small|large"""
import json, os, statistics, subprocess, sys, tempfile, time

from real import UNITS, edge, gc_test

tool = sys.argv[1]
WORK = "/work"


def ms(run, times=7):
    took = []
    for _ in range(times):
        start = time.perf_counter()
        run()
        took.append((time.perf_counter() - start) * 1000)
    return statistics.median(took)


def quiet(*args, **more):
    return lambda: subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **more)


for size, unit, function in (("small", "mario/JSystem/JKernel/JKRExpHeap", "allocFromHead__10JKRExpHeapFUli"), ("large", "mario/Enemy/Koopa", "KoopaNeckCallBack__9@unnamed@FP7J3DNodei")):
    if size != sys.argv[2]:
        continue
    u = UNITS[unit]
    source = u["metadata"]["source_path"]
    first = open(source, encoding="utf-8").readline()
    patches = [f"--- a/{source}\n+++ b/{source}\n@@ -1 +1,2 @@\n+// variant {i}\n {first}" for i in range(32)]
    _, _, version, flags = edge(u["base_path"])
    env = {"MWBLOOD_ARGV0": "mwcceppc.exe", "MWBLOOD_SJIS": "1", "MWBLOOD_UNSURE": "1"}
    blood = os.path.join(os.path.dirname(os.path.realpath(tool)), "blood", version, "mwblood")
    parts = {
        "compile with Blood": ms(quiet(blood, *flags, "-c", source, "-o", "/tmp/speed.o", env=env)),
        "compile with real MWCC": ms(quiet("build/tools/wibo", "build/tools/sjiswrap.exe", f"build/compilers/{version}/mwcceppc.exe", *flags, "-c", source, "-o", "/tmp/speed-real.o")),
        "objdiff-cli": ms(quiet("build/tools/objdiff-cli", "diff", "-1", u["target_path"], "-2", "/tmp/speed.o", "-o", "/tmp/speed.json", "--format", "json", "-c", "functionRelocDiffs=none", "-c", "ppc.calculatePoolRelocations=false", function)),
        "start, read the project, find the file": ms(quiet(tool, "diff", "--function", "no such function")),
        "gc diff, all of it": ms(quiet(tool, "diff", "--unit", unit, "--function", function)),
    }
    quota, period = open("/sys/fs/cgroup/cpu.max").read().split()
    print(f"{size} file, {unit}, sandbox with {int(quota) // int(period)} CPU")
    for name, took in parts.items():
        print(f"  {took:7.1f} ms  {name}")
    for n in (1, 8, 32):
        took = ms(lambda: gc_test(tool, unit, function, patches[:n]), 3)
        print(f"  {took:7.1f} ms  gc test with {n} variants, {took / n:.1f} ms each")
