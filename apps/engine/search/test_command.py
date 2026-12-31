"""When and how the command ends, with small programs in the place of the compiler and the real check. Run as test_edits.py, on Linux."""
import json
import os
import select
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
CODE = "void f()\n{\n\tint a = 1;\n\tint b = 2;\n\tg(a, b);\n}\n"
# It plays measure, gc, unshare (which starts the real check) and clang-format. At the step $HANG it starts a child, tells the test and waits for ever.
FAKE = """#!%s
import json, os, pathlib, signal, subprocess, sys, tempfile
box = pathlib.Path(sys.argv[0]).parent
def note(pid):
    with open(box / "pids", "a") as f: f.write(f"{pid}\\n")
def step(name):
    if name == os.environ["HANG"]:
        note(subprocess.Popen(["sleep", "1000"]).pid)
        with open(box / "hangs", "w") as f: f.write("now")
        while True: signal.pause()
def say(**answer): print(json.dumps(answer), flush=True)
note(os.getpid())
name = os.path.basename(sys.argv[0])
if name == "clang-format":
    sys.stdout.write(sys.stdin.read())
elif name == "unshare":
    if os.environ["HANG"] == "no-userns":
        sys.exit("unshare: Operation not permitted")
    step("check")
    say(status="passed", reasons=[], score_before=90, score_after=100)
elif name == "gc":
    if sys.argv[1] == "check":
        assert "b = 2" in (box / "work/f.cpp").read_text()
        say(status="passed", reasons=[], score_before=90, score_after=100)
        sys.exit()
    step("score")
    say(results=[{"score": 95, "delta": 5}])
else:
    step("start")
    file = pathlib.Path(tempfile.mkdtemp()) / "f.cpp"
    say(source="f.cpp", file=str(file))
    better = 0
    for line in sys.stdin:
        ask = line.strip()
        step(ask)
        code = file.read_text()
        moved = 0 < code.find("b = 2") < code.find("a = 1")
        if ask == "types": say(text="")
        elif ask == "cut": say(same=True)
        else:
            better += moved or better > 0
            if better > 3: step("after a better try")
            match = moved and os.environ["HANG"] in ("", "check", "no-userns")
            say(why="", state="same" if match else "registers", gap=0, moves=0, wrong=0, differ=0 if match else 1 if moved else 5, names=[], lines=[], all_lines=[3, 4, 5], pasted=[], code=str(hash(code)))
""" % sys.executable


# Without the deadline a call hangs for ever, so this only has to be more than a busy machine needs.
LONG = 30


class Call:
    """One call of the command that hangs at a step."""

    def __init__(self, hang, seconds, private=False):
        self.folder = tempfile.TemporaryDirectory()
        box = Path(self.folder.name)
        for name in ("measure", "gc", "unshare", "clang-format"):
            (box / name).write_text(FAKE)
            (box / name).chmod(0o755)
        for name in ("work", "tmp"):
            (box / name).mkdir()
        (box / "work/f.cpp").write_text(CODE)
        os.mkfifo(box / "hangs")
        self.box, self.started = box, time.monotonic()
        env = os.environ | {"HANG": hang, "GC_TOOLS": str(box), "GC_WORK": str(box / "work"), "TMPDIR": str(box / "tmp"), "PATH": f"{box}:{os.environ['PATH']}"}
        env["GC_SEARCH_PRIVATE"] = "1" if private else "0"
        self.process = subprocess.Popen([sys.executable, HERE / "search.py", "--unit", "u", "--function", "f__Fv", "--seconds", str(seconds)], stdout=subprocess.PIPE, env=env, text=True)

    def wait(self):
        """Until the step is there."""
        hangs = os.open(self.box / "hangs", os.O_RDONLY | os.O_NONBLOCK)
        select.select([hangs], [], [], LONG)
        os.close(hangs)

    def end(self, seconds):
        """The answer, the time it took, and what is left: the processes that live and the files."""
        try:
            said = self.process.communicate(timeout=max(seconds - (time.monotonic() - self.started), 0.01))[0]
        except subprocess.TimeoutExpired:
            self.process.kill()
            said = self.process.communicate()[0]
        took = time.monotonic() - self.started
        left = self.alive() + [str(x) for x in (self.box / "tmp").iterdir()]
        for pid in self.alive():
            os.kill(pid, signal.SIGKILL)
        self.folder.cleanup()
        return json.loads(said or "{}"), took, left

    def alive(self):
        pids = [int(x) for x in (self.box / "pids").read_text().split()] if (self.box / "pids").exists() else []
        return [pid for pid in pids if Path(f"/proc/{pid}").exists()]


class Command(unittest.TestCase):
    def test_private_checkout_needs_no_user_namespace(self):
        said, _, left = Call("no-userns", 24, private=True).end(LONG)
        self.assertEqual((said["status"], said["score"], left), ("matched", 100, []))
        said, _, _ = Call("no-userns", 24).end(LONG)
        self.assertIn("Operation not permitted", said["error"])

    def test_a_match_that_passes_the_check(self):
        said, _, left = Call("", 24).end(LONG)
        self.assertEqual((said["status"], said["stopped"], said["score"], left), ("matched", None, 100, []))

    def test_the_time_ends_every_step(self):
        calls = {step: Call(step, 8) for step in ("start", "look", "types", "cut", "try", "check", "score")}
        for step, call in calls.items():
            with self.subTest(step):
                said, _, left = call.end(LONG)
                self.assertEqual((said.get("stopped"), left), ("time", []))
                self.assertEqual(said["status"], {"check": "refused", "score": "nearer"}.get(step, "nothing"))
                self.assertEqual(bool(said["patch"]), step in ("check", "score"))

    def test_sigterm_gives_the_best_so_far(self):
        for step, status in (("start", "nothing"), ("after a better try", "nearer"), ("check", "refused")):
            with self.subTest(step):
                call = Call(step, 24)
                call.wait()
                call.process.send_signal(signal.SIGTERM)
                sent = time.monotonic() - call.started
                said, took, left = call.end(sent + LONG)
                self.assertEqual((said.get("status"), said.get("stopped"), left), (status, "cancelled", []))
                self.assertLess(took - sent, LONG)
                self.assertEqual(call.process.returncode, 0)
                self.assertEqual(bool(said["patch"]), status != "nothing")


if __name__ == "__main__":
    unittest.main()
