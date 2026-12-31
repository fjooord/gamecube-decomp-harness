"""Run in the worker environment with its bundled C++ grammar."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "measure"))
try:
    import lines
except ModuleNotFoundError as exc:
    if exc.name not in ("tree_sitter", "tree_sitter_cpp"):
        raise
    lines = None


@unittest.skipUnless(lines, "needs the worker C++ grammar")
class Origins(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(directory.name)
        self.git("init", "-q")
        self.git("config", "user.name", "Engine")
        self.git("config", "user.email", "engine@example.invalid")

    def git(self, *args):
        return subprocess.check_output(["git", *args]).decode()

    def save(self, text):
        Path("sample.cpp").write_text(text)
        self.git("add", "sample.cpp")
        self.git("commit", "--allow-empty", "-qm", "snapshot")
        return self.git("rev-parse", "HEAD").strip()

    def tags(self, start, before, after):
        first = self.save(start)
        worker = self.save(before)
        self.save("// unrelated edit\n" + before)
        rev = self.save("// unrelated edit\n" + after)
        diff = self.git("diff", rev + "^", rev)
        with patch.object(lines, "START", first):
            rows = lines.origins(diff, rev + "^", rev)
        return [(diff.splitlines()[n - 1], tag) for n, tag in rows], worker

    def test_second_copy_of_a_real_line_is_not_a_restoration(self):
        start = "void f() {\n  reset();\n  work();\n}\n"
        twice = start.replace("  work();", "  work();\n  reset( );")
        self.assertEqual(self.tags(start, start, twice)[0], [])
        rows, worker = self.tags(start, twice, start)
        self.assertEqual(rows, [("-  reset( );", worker)])
        plain = start.replace("  work();", "  if (ready)\n  {\n    return;\n  }\n  else\n  work();")
        self.assertEqual(self.tags(plain, start, plain)[0], [("+  if (ready)", "people")])

    def test_restoration_ignores_only_spaces_and_tabs_and_names_the_actual_worker(self):
        original = "void A::emit() {\n  set(12);\n}\n"
        before = original.replace("set(12)", "get() = 12")
        tags, worker = self.tags(original, before, original.replace("set(12)", "set(\t12 )"))
        self.assertEqual(tags, [("-  get() = 12;", worker), ("+  set(\t12 );", "people")])

    def test_no_support_from_a_sibling_overload_or_another_class(self):
        old = "void A::f(int n) {\n  raw();\n}\nvoid A::f() {\n  get();\n}\nvoid B::f(int n) {\n  get();\n}\n"
        self.assertEqual(self.tags(old, old, old.replace("raw()", "get()"))[0], [])

    def test_no_guess_for_a_renamed_moved_or_ambiguous_definition(self):
        f = "void f() {\n  set();\n}\n"
        g = "void g() {\n  get();\n}\n"
        for start, current in [(f, f.replace("f()", "h()")), (f + g, g + f), (f + f, f)]:
            self.assertEqual(self.tags(start, current.replace("set()", "read()"), current)[0], [])

    def test_no_credit_for_the_same_expression_with_other_punctuation(self):
        old = "void f() {\n  set(12);\n}\n"
        self.assertEqual(self.tags(old, old, old.replace("set(12)", "set((12))"))[0], [])
