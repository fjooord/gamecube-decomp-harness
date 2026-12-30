"""The other way to the same scores: real MWCC and objdiff-cli, called from here. Nothing of gc is used."""
import json, os, re, shlex, shutil, subprocess, tempfile

os.chdir("/work")
BUILD = re.sub(r"\$\n *", "", open("build.ninja").read())
UNITS = {u["name"]: u for u in json.load(open("objdiff.json"))["units"]}
REPORT = {u["name"]: {f["name"]: f.get("fuzzy_match_percent", 0) for f in u.get("functions", [])} for u in json.load(open("build/gc-base/report.json"))["units"]}


def edge(output):
    at = BUILD.index("\nbuild %s: " % output)
    text = BUILD[at + 1 : BUILD.index("\nbuild ", at + 1)]
    words = text.split("\n", 1)[0].split()
    value = lambda k: re.search(r"\n +%s = (.*)" % k, text).group(1)
    return words[2], words[3], value("mw_version") if "mw_version" in text else "", shlex.split(value("cflags")) if "cflags" in text else []


def is_c(unit):
    return UNITS[unit].get("base_path") and edge(UNITS[unit]["base_path"])[0] in ("mwcc", "mwcc_sjis")


def mwcc(output, folder, *more):
    rule, source, version, flags = edge(output)
    wrap = ["build/tools/sjiswrap.exe"] if "sjis" in rule else []
    run = subprocess.run(["build/tools/wibo", *wrap, f"build/compilers/{version}/mwcceppc.exe", *flags, "-c", source, *more], cwd=folder, capture_output=True, text=True, errors="replace")
    return run.returncode == 0


def scores(unit, obj):
    """The same settings as `objdiff-cli report`."""
    out = subprocess.run(["build/tools/objdiff-cli", "diff", "-1", UNITS[unit]["target_path"], "-2", obj, "-o", "-", "--format", "json", "-c", "functionRelocDiffs=none", "-c", "ppc.calculatePoolRelocations=false", "x"], capture_output=True).stdout
    return {s["name"]: s.get("match_percent", 0) for s in json.loads(out)["left"].get("symbols", []) if s.get("kind") == "SYMBOL_FUNCTION"}


def score_edit(unit, patch):
    """Scores of every function of `unit` with `patch` on a full copy of the sources, or None when it does not compile."""
    folder = tempfile.mkdtemp(prefix="real-", dir="/work/build")  # the same disk, so the copy shares its blocks
    try:
        subprocess.run(["cp", "-a", "--reflink=auto", "src", "include", "libs", folder], check=True)
        os.makedirs(f"{folder}/build/GMSJ01")
        for d in ("tools", "compilers"):
            os.symlink(f"/work/build/{d}", f"{folder}/build/{d}")
        subprocess.run(["cp", "-a", "build/GMSJ01/include", f"{folder}/build/GMSJ01/include"], check=True)
        # Without the ceiling, git finds the repo of /work, and skips every file outside this folder without a word.
        subprocess.run(["git", "apply", "--whitespace=nowarn", "-"], input=patch, text=True, cwd=folder, check=True, env={**os.environ, "GIT_CEILING_DIRECTORIES": "/work/build"})
        if "-prefix" in edge(UNITS[unit]["base_path"])[3] and not mwcc("/work/build/GMSJ01/include/SMS.mch", folder, "-o", "build/GMSJ01/include", "-precompile", "SMS.mch"):
            return None
        if not mwcc(UNITS[unit]["base_path"], folder, "-o", f"{folder}/out.o"):
            return None
        return scores(unit, f"{folder}/out.o")
    finally:
        shutil.rmtree(folder)


def gc(tool, *args):
    run = subprocess.run([tool, *args], capture_output=True, text=True)
    return json.loads(run.stdout)


def gc_test(tool, unit, function, patches, *more):
    """Each item of `patches` is a diff, or a dict with `patch` or `edits`."""
    with tempfile.NamedTemporaryFile("w", suffix=".json") as f:
        json.dump({"variants": [{"id": str(i), **(p if isinstance(p, dict) else {"patch": p})} for i, p in enumerate(patches)]}, f)
        f.flush()
        return gc(tool, "test", "--unit", unit, "--function", function, "--batch", f.name, *more)["results"]
