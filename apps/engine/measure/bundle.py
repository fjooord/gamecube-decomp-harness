"""Transfer an engine version between two copies of the same prepared game."""
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile

BASE = Path("build/gc-base")
BUILD = Path("build/GMSJ01")


def git(*args):
    return subprocess.check_output(["git", "-c", "pack.threads=1", *args])


def revision():
    head = git("rev-parse", "HEAD").decode().strip()
    if head != (BASE / "revision").read_text().strip():
        raise ValueError("Unexpected prepared revision")
    return head


def pack(original, output):
    start = (original / BASE / "revision").read_text().strip()
    end = revision()
    if start != git("-C", str(original), "rev-parse", "HEAD").decode().strip():
        raise ValueError("Wrong snapshot")
    git("merge-base", "--is-ancestor", start, end)
    # Include all changed objects, even those whose functions had unchanged
    # scores. Transfer each file once and populate both trees at the receiver.
    files = [BUILD / "report.json", Path(".ninja_deps"), Path(".ninja_log"), BASE / "inlines.tsv", BASE / "like.pickle"]
    for folder in (BUILD / "src", BUILD / "include"):
        files.extend(p for p in sorted(folder.rglob("*")) if p.is_file())
    changed = git("diff", "--no-renames", "--name-only", "-z", start, end).decode().split("\0")[:-1]
    times = {p: Path(p).stat().st_mtime_ns for p in changed}
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as archive:
        if start != end:
            archive.writestr("commits", git("bundle", "create", "-", "HEAD", "^" + start))
        for path in files:
            old = original / path
            if not path.is_file():
                continue
            if old.is_file() and old.read_bytes() == path.read_bytes():
                if old.stat().st_mtime_ns != path.stat().st_mtime_ns:
                    times[str(path)] = path.stat().st_mtime_ns
                continue
            archive.write(path)
            times[str(path)] = path.stat().st_mtime_ns
        archive.writestr("version", json.dumps(dict(start=start, end=end, times=times)))


def install(data):
    # Run before the worker starts and before mounting gc-base read-only.
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        version = json.loads(archive.read("version"))
        if revision() != version["start"] or git("status", "--porcelain"):
            raise ValueError("Start from a clean copy of the named snapshot")
        if version["start"] != version["end"]:
            with tempfile.NamedTemporaryFile() as bundle:
                bundle.write(archive.read("commits"))
                bundle.flush()
                git("bundle", "unbundle", bundle.name)
            git("checkout", "-q", "--detach", version["end"])
        for name, stamp in version["times"].items():
            path = Path(name)
            if path.is_absolute() or ".." in path.parts or not path.resolve().is_relative_to(Path.cwd()):
                raise ValueError("Invalid update path")
            if name in archive.namelist():
                archive.extract(name)
            os.utime(path, ns=(stamp, stamp))
            if path == BUILD / "report.json":
                shutil.copy2(path, BASE / "report.json")
            elif path.parts[0] in ("src", "include", "libs") or path.is_relative_to(BUILD / "src"):
                (BASE / path).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(path, BASE / path)
        (BASE / "revision").write_text(version["end"] + "\n")
        return revision()


if __name__ == "__main__":
    if sys.argv[1:] == ["install"]:
        print(install(sys.stdin.buffer.read()))
    elif len(sys.argv) == 3 and sys.argv[1] == "pack":
        pack(Path(sys.argv[2]), sys.stdout.buffer)
    else:
        sys.exit("Usage: bundle.py pack SNAPSHOT | bundle.py install")
