"""What accessor finds in the code, and what it makes of the answers of the compiler. Run as test_edits.py. No compiler is needed."""
import unittest
from types import SimpleNamespace

import accessor
from accessor import Game, Mistake, find_accessor, find_member, find_sites, judge, places_of, read_mistakes, replaced, world

HEADER = b"""class TBase { public: int mState; };
class TFoo : public TBase {
public:
	void run();
	int getState() const { return mState; }
	const TVec& getPos() const { return mPos; }
	void setPos(const TVec& pos) { mPos = pos; }
	int getBoth() const { return mState + 1; }
	TVec getVel() const { return mVel; }
	TVec mPos;
	TVec mVel;
};
struct TVec { float x; float length() const; void set(float x); };
class TBar { public: int mState; void run(); };
extern TFoo* gpFoo;
"""
CODE = b"""void TFoo::run() { mState = 1; if (mState && gpFoo->mState) { other->mPos = mPos; } }
void TBar::run() { mState = 2; }
void ff(TFoo* foo)
{
	foo->mPos = foo->mPos;
	foo->mPos.x = 1.0f;
	g(foo->mPos.x, foo->getState());
	foo->mState += 2;
	foo->mVel.set(foo->mVel.length());
}
"""


def game():
    return Game({"include/Foo.hpp": HEADER, "src/foo.cpp": CODE})


def sites(member, name, reverse=False, own=False, body=""):
    g = game()
    m = find_member(g, member)
    return [(s.old, s.new, s.why) for s in find_sites(g, m, find_accessor(g, m, member, name, body), member, reverse, own)]


class Sites(unittest.TestCase):
    def test_a_getter_goes_to_the_reads_through_another_object(self):
        found = sites("TFoo::mPos", "getPos")
        self.assertEqual([s for s in found if not s[2]], [("foo->mPos", "foo->getPos()", "")] * 2)
        self.assertEqual({w for _, _, w in found}, {"", "the own class", "it is written here"})

    def test_a_member_of_a_base_class_and_not_of_another_class(self):
        found = sites("TFoo::mState", "getState", own=True)
        # `getBoth` and `run` read it, and `run` writes it. `foo->mState += 2` writes it too. The state of TBar is another one.
        self.assertEqual([s[0] for s in found if not s[2]], ["mState", "mState", "gpFoo->mState"])
        self.assertEqual([s[0] for s in found if s[2]], ["mState", "foo->mState"])

    def test_a_copy_is_no_place_to_write_to(self):
        self.assertEqual(sites("TFoo::mVel", "getVel"), [("foo->mVel", "foo->getVel()", "it is written here"), ("foo->mVel", "foo->getVel()", "")])

    def test_a_setter(self):
        self.assertEqual([s for s in sites("TFoo::mPos", "setPos") if not s[2]], [("foo->mPos = foo->mPos", "foo->setPos(foo->mPos)", "")])

    def test_the_member_in_place_of_the_getter(self):
        self.assertEqual(sites("TFoo::mState", "getState", reverse=True), [("foo->getState()", "foo->mState", "")])

    def test_a_global_with_an_accessor_that_is_made_up(self):
        found = sites("gpFoo", "SMSGetFoo", body="TFoo* SMSGetFoo() { return gpFoo; }")
        self.assertEqual(found, [("gpFoo", "SMSGetFoo()", "the own class")])

    def test_wrong_calls(self):
        for member, name in (("TFoo::mNone", "getState"), ("TNone::mState", "getState"), ("TFoo::mState", "getNone"), ("TFoo::mState", "getBoth")):
            with self.subTest(member + name), self.assertRaises(accessor.Wrong):
                sites(member, name)


MISTAKES = r"""[1/2] MWCC build/GMSJ01/src/foo.o
### mwcceppc.exe Compiler:
#      In: include\Foo.hpp
#    From: src\foo.cpp
# ---------------------
#       4: int getState() const { return mState; }
#   Error:                               ^^^^^^
#   undefined identifier 'mState'
### mwcceppc.exe Compiler:
#    File: src\foo.cpp
# ---------------------
#       7: g(foo->getPos().x, foo->getState());
#   Error:                               ^
#   function call does
#   not match
"""


class Compiler(unittest.TestCase):
    def test_what_it_says(self):
        a, b = read_mistakes(MISTAKES)
        self.assertEqual((a.path, a.line, a.before, a.after), ("include/Foo.hpp", 4, "int getState() const { return ", "mState; }"))
        self.assertEqual((b.path, b.line, b.says), ("src/foo.cpp", 7, "function call does not match"))

    def test_the_site_of_a_mistake(self):
        g = game()
        m = find_member(g, "TFoo::mPos")
        found = [s for s in find_sites(g, m, find_accessor(g, m, "TFoo::mPos", "getPos", ""), "TFoo::mPos", False, False) if not s.why]
        data, places = replaced(CODE, [(s, s.new) for s in found])
        line = "g(foo->getPos().x, foo->getState());"
        for before in ("g(foo->", "((sizeof(foo->"):  # as it is written, and as a macro shows it
            wrong = accessor.Mistake("src/foo.cpp", 7, before, line[len("g(foo->") :], "")
            self.assertEqual([s.line for s in places_of(wrong, places, data)], [7])


class Twin:
    """A second /work without a compiler. It refuses each line that holds one of `mistakes`, {a word: what the compiler says}."""

    def __init__(self, first, mistakes):
        self.first, self.texts, self.mistakes = first, {}, mistakes

    def objects_for(self, paths):
        return ["foo.o"] if paths else []

    def write(self, texts):
        self.texts = texts

    def compile(self, objects):
        text = self.texts.get("src/foo.cpp", self.first["src/foo.cpp"]).decode().split("\n") if objects else []
        public = b"public: int mState;" in self.texts.get("include/Foo.hpp", b"")
        return [Mistake("src/foo.cpp", i + 1, line[: line.index(word)], line[line.index(word) :], says) for i, line in enumerate(text) for word, says in self.mistakes.items() if word in line and not (public and "private" in says)], objects

    def format(self, texts):
        return texts

    def build(self, texts, keep):
        if not texts:
            raise AssertionError("the game as it is was built again, and ninja keeps the report of the game before it")
        return "built"


class World(unittest.TestCase):
    def test_without_a_place_to_change_it_is_the_game_as_it_is(self):
        texts = {"include/Foo.hpp": HEADER + b"class TOther { public: int getState(); };\n", "src/foo.cpp": b"void f(TOther* other) { g(other->getState()); }\n"}
        self.assertEqual(world(CALL, texts, Twin(texts, {"getState__site": "undefined identifier 'getState__site'"}), "member"), ([], {}, None))

    def test_a_private_member_is_opened(self):
        header = b"class TFoo { int mState; public: int getState() { return mState; } };\n"
        texts = {"include/Foo.hpp": header, "src/foo.cpp": b"void f(TFoo* foo) { g(foo->getState()); }\n"}
        sites, files, scores = world(CALL, texts, Twin(texts, {"->mState": "illegal access to protected/private member"}), "member")
        self.assertEqual(([(s.new, s.why) for s in sites], scores), ([("foo->mState", "")], "built"))
        self.assertIn(b"public: int mState; private:", files["include/Foo.hpp"])


CALL = SimpleNamespace(member="TFoo::mState", accessor="getState", body="", own=False)


def change(old, new, frame_only=False):
    return {"from": old, "to": new, "frame_only": frame_only}


class Verdict(unittest.TestCase):
    def test_verdicts(self):
        better, worse = change(90, 95), change(95, 90)
        for want, up, down in (("holds", [better], []), ("refuted", [better], [worse]), ("refuted", [], [change(100, 99.9, True)]), ("no evidence", [change(99.9, 100, True)], [change(99.9, 99.8, True)]),
                               ("exceptions", [better] * 10, [worse]), ("refuted", [better] * 9, [worse]), ("no evidence", [], [])):
            with self.subTest(want):
                self.assertEqual(judge(up, down)[0], want)


if __name__ == "__main__":
    unittest.main()
