"""What the edits make of a function, and what they must never make. Run: python3 -m unittest, with tree-sitter on the path."""
import unittest

import edits
import source
import search

HEADERS = [
    "void broken() { MACRO(( }",
    "struct TActor { void wake() { if (mSleeps) { mSleeps = false; start(3); } } void startGoal(T* goal) { mGoal = goal; mTime = 3; } f32 getScale() const { return mScale; } void setSpeed(f32 speed) { mSpeed = speed; } bool checkFlag(u32 flag) const { return mFlags & flag; } };",
    "template <class T> inline T MsMax(T a, T b) { return a > b ? a : b; } inline TVec3& SMS_GetMarioPos() { return *gpMarioPos; } inline f32 SMS_GetMarioX() { return gpMarioPos->x; } void damage(f32 attackRadius, f32 height);",
    "void damage(f32, f32); void set(f32 radius, f32 height); void set(f32 width, f32 depth);",
]

WORDS = {"getScale(": 9, "mScale": 3}


def results(code, types=None):
    inlines = edits.Inlines(source.read_inlines(HEADERS), source.read_params(HEADERS), WORDS)
    f = edits.Function(code.encode(), {source.squeeze(k): v for k, v in (types or {}).items()}, inlines)
    return {" ".join(new.replace(source.GONE, b"").decode().split()): e for e, new in edits.all_edits(f)}


class Edits(unittest.TestCase):
    def assertMakes(self, code, wanted, types=None):
        self.assertIn(" ".join(wanted.split()), results(code, types))

    def test_forms(self):
        actor = {"mScale": "f32", "getScale()": "f32", "owner->mScale": "f32", "owner->getScale()": "f32", "SMS_GetMarioPos().x": "f32", "SMS_GetMarioX()": "f32", "gpMario->mPos": "TVec3"}
        for name, code, wanted in [
            ("two declarations", "void f() { int a = 1; int b = 2; g(a, b); }", "void f() { int b = 2; int a = 1; g(a, b); }"),
            ("a value used twice gets a name", "void f() { g(mScale * mScale); }", "void f() { f32 scale = mScale; g(scale * scale); }"),
            ("a getter for a member", "void f() { g(owner->mScale); }", "void f() { g(owner->getScale()); }"),
            ("a getter in all places", "void f() { g(owner->mScale); h(owner->mScale); }", "void f() { g(owner->getScale()); h(owner->getScale()); }"),
            ("a function in place of its statements", "void f() { owner->mGoal = p; owner->mTime = 3; h(); }", "void f() { owner->startGoal(p); h(); }"),
            ("a function with an if", "void f() { if (owner->mSleeps) { owner->mSleeps = false; owner->start(3); } h(); }", "void f() { owner->wake(); h(); }"),
            ("the larger one", "void f() { g(a.x > b.y ? a.x : b.y); }", "void f() { g(MsMax(a.x, b.y)); }"),
            ("a getter behind a getter", "void f() { g(SMS_GetMarioPos().x); }", "void f() { g(SMS_GetMarioX()); }"),
            ("the parameter gives the name", "void f() { damage(2.0f * mScale, 1.0f); }", "void f() { f32 attackRadius = 2.0f * mScale; damage(attackRadius, 1.0f); }"),
            ("compound assignment", "void f() { mScale -= 1.0f; }", "void f() { mScale = mScale - 1.0f; }"),
            ("brackets where a sum moves into a product", "void f(int a) { int b = a + 1; g(b * 2); }", "void f(int a) { g((a + 1) * 2); }"),
            ("a comparison of floats", "void f(f32 x) { if (x < mScale) g(); }", "void f(f32 x) { if (!(x >= mScale)) g(); }"),
            ("one statement for two members", "void f() { mA = 0; mB = 0; }", "void f() { mB = mA = 0; }"),
            ("a negated sum", "void f(f32 x) { g(-(-1.0f + x)); }", "void f(f32 x) { g(1.0f - x); }"),
            ("a reference to a pointer", "void f() { TVec3& p = gpMario->mPos; g(p.x, &p); }", "void f() { TVec3* p = &gpMario->mPos; g(p->x, p); }"),
            ("brackets go with the sum", "void f() { g((a.x - b.x) * 2); }", "void f() { f32 dx = a.x - b.x; g(dx * 2); }"),
            ("the name of a block beside", "void f() { if (a) { f32 scale = 1; g(scale); } else { g(mScale); } }", "void f() { if (a) { f32 scale = 1; g(scale); } else { f32 scale = mScale; g(scale); } }"),
            ("cases", "int f(int x) { switch (x) { case 0: return 1; case 1: return 2; } return 3; }", "int f(int x) { switch (x) { case 1: return 2; case 0: return 1; } return 3; }"),
        ]:
            with self.subTest(name):
                types = dict(actor)
                types.update({"MsMax(a.x, b.y)": "f32", "2.0f * mScale": "f32", "a.x - b.x": "f32"})
                self.assertMakes(code, wanted, types)

    def test_a_statement_never_passes_one_that_it_needs(self):
        made = results("void f() { int a = g(); int b = a + 1; h(b); }")
        self.assertFalse([m for m in made if "a + 1" in m and "g()" in m and m.index("a + 1") < m.index("g()")])

    def test_what_adds_a_variable_says_so(self):
        """A match of the stack frame must not come from a new variable."""
        def declared(code):
            return sum(n.type == "declaration" for n in source.walk(source.parse(code.encode())))
        code = "void f(T* list) { int a = g(mScale * mScale); a = h(a); for (int i = 0; i < 3; ++i) { k(list[i], a); } int b = a + 1; g(b); }"
        for new, e in results(code, {"mScale": "f32", "h(a)": "int", "list[i]": "T"}).items():
            self.assertEqual(e.adds, declared(new) > declared(code) or "a copy in place" in e.label, new)

    def test_no_tricks(self):
        """A copy of a parameter, a cast or a name without a meaning would match now and then. A person would not take it."""
        made = results("void f(int count, TActor* owner) { u8 left = count; if (owner) g(count, left, owner->unk10, 3); }", {"owner->unk10": "f32", "count": "int", "owner": "TActor*"})
        for m in made:
            self.assertNotRegex(m, r"= count;.*= count;|\((u8|s32|int|f32)\)|volatile|register|unk10 = |\{ \{")

    def test_a_name_never_comes_from_another_function(self):
        self.assertFalse([m for m in results("void f() { set(2.0f * mScale, 1.0f); }", {"2.0f * mScale": "f32"}) if "radius" in m or "width" in m])

    def test_one_value_has_one_spelling_in_a_statement(self):
        made = results("void f() { g(owner->mScale, 1, owner->mScale); }", {"owner->mScale": "f32", "owner->getScale()": "f32"})
        self.assertFalse([m for m in made if "getScale" in m and "mScale" in m.split("{", 1)[1].replace("= owner->mScale", "")])


class Source(unittest.TestCase):
    def test_types_come_from_the_errors_of_the_compiler(self):
        said = "### mwcceppc.exe Compiler:\r\n#    7: { SearchProbe& p = (mPos); }\r\n#   Error:                        ^\r\n#   cannot convert\r\n#   'JGeometry::TVec3<float>' to\r\n#   'TNerve::SearchProbe'\r\n" \
               "### mwcceppc.exe Compiler:\r\n#    8: { SearchProbe& p = (nothing); }\r\n#   Error:                 ^\r\n#   undefined identifier 'nothing'\r\n"
        self.assertEqual(source.read_probes(said, {7: "mPos", 8: "nothing"}), {"mPos": "JGeometry::TVec3<f32>"})

    def test_cut_keeps_the_lines_and_what_the_function_needs(self):
        code = b"static int a(int x)\n{\n\treturn x;\n}\nvoid T::b()\n{\n\ta(1);\n}\ninline int c() { return 2; }\nint d()\n{\n\treturn c();\n}\n"
        root = source.parse(source.mask(code))
        target = source.find_function(root, "d__Fv", [12])
        small = source.cut(code, root, [target])
        self.assertEqual(small.count(b"\n"), code.count(b"\n"))
        self.assertIn(b"static int a(int x);", small)
        self.assertNotIn(b"T::b", small)
        self.assertIn(b"return c();", small)

    def test_code_that_the_build_switches_off_is_not_read(self):
        code = b"#if defined(VERSION_GMSP01) || 0\nint f(\n#else\nint f(int x)\n#endif\n{ return 1; }\n"
        self.assertEqual(len(source.definitions(source.parse(source.mask(code)))), 1)


class Patch(unittest.TestCase):
    def test_edits_fit_once_and_give_the_new_file(self):
        for name, old, new in (("two places with equal lines", "a\nx = 1;\nb\nx = 1;\nc\nd\n", "a\nx = 1;\nb\nx = 2;\nc\nD\n"),
                               ("a line that moves up is there twice in between", "a\nb\nc\nd\n", "c\na\nb\nd\n")):
            with self.subTest(name):
                done = old
                for e in search.make_edits("f.cpp", old, new):
                    self.assertEqual(done.count(e["old"]), 1)
                    done = done.replace(e["old"], e["new"])
                self.assertEqual(done, new)


if __name__ == "__main__":
    unittest.main()
