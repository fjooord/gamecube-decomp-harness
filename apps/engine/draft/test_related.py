import unittest

from related import direct_calls, observations, pages, site


class Related(unittest.TestCase):
    def test_direct_calls_require_a_named_relative_branch_with_link(self):
        words = [0x48000001, 0x48000000, 0x48000003, 0x38630000, 0x48000001, 0x48000001]
        refs = {0: ("call", 0), 1: ("jump", 0), 2: ("absolute", 0), 3: ("data", 0),
                4: ("offset", 8), 5: (9, 0)}
        scoped = {i: ((name, 1), offset) for i, (name, offset) in refs.items()}
        self.assertEqual(direct_calls((words, scoped)), {("call", 1)})

    def test_compiler_decisions_are_scoped_to_the_caller(self):
        observed = list(observations(["H 12 0 1 pasted inc 2", "H 12 1 1 pasted add 5", "H 13 0 0 virtual stop 4",
                                      "E 4 A", "H 1 0 3 not-inline wait 3", "E 8 B"]))
        self.assertEqual(observed, [("A", [("inc", 12, 0, True), ("add", 12, 1, True)]),
                                    ("B", [("wait", 1, 0, False)])])
        self.assertIsNone(site(["obj.recount();"], "count", 1))
        self.assertEqual(site(["obj.count();"], "count", 1)["line"], 1)

    def test_ambiguous_symbols_other_file_statics_and_refuted_helpers_stay_out(self):
        import json
        def keys(path):
            return {("inc", ""): {"depth": 1}, ("fake", ""): {"depth": 0}, ("private", path): {"depth": 0}}
        fs = {(u, f): {"file": u, "matched": u != "a"}
              for u, f in [("a", "A"), ("a", "bad"), ("b", "B"), ("b", "dup"), ("c", "dup")]}
        rows = [("a", {"A": 1}, {"A": {("dup", 1), ("B", 1), ("A", 1)}}, {"A": keys("a"), "bad": keys("a")}, {}),
                ("b", {"B": 1, "dup": 2}, {"B": {("A", 1)}}, {"B": keys("b")}, {}),
                ("c", {"dup": 2}, {}, {}, {})]
        results = {(u, s): json.loads(text) for u, s, text in pages(fs, rows, {("fake", "")})}
        target = results["a", "A"]
        self.assertEqual([r["symbol"] for r in target["callers"]], ["B"])
        self.assertEqual([r["symbol"] for r in target["callees"]], ["B"])
        self.assertEqual([r["inline"] for r in target["sharedInlines"]], ["inc"])
        self.assertEqual(target["sharedInlines"][0]["examples"][0]["symbol"], "B")
        self.assertFalse(results["b", "B"]["sharedInlines"])
        self.assertTrue(results["b", "B"]["recorded"])
        self.assertFalse(results["b", "dup"]["recorded"])

    def test_deterministic_limit_with_total_and_matched_peers_first(self):
        import json
        fs = {("u", str(i)): {"file": "f", "matched": i == 6} for i in range(7)}
        calls = {str(i): {("0", 1)} for i in range(1, 7)}
        rows = list(pages(fs, [("u", {"0": 1}, calls, {}, {})], set()))
        result = json.loads(rows[0][2])
        self.assertEqual(result["callerCount"], 6)
        self.assertEqual(len(result["callers"]), 4)
        self.assertEqual(result["callers"][0]["symbol"], "6")

    def test_global_reference_cannot_bind_to_another_objects_local_function(self):
        import json
        fs = {(u, f): {"file": u, "matched": True} for u in ("a", "b") for f in ("caller", "local")}
        rows = [("a", {"caller": 1}, {"caller": {("local", 1)}}, {}, {}),
                ("b", {"local": 0, "caller": 1}, {"caller": {("local", 0)}}, {}, {})]
        result = {(u, s): json.loads(text) for u, s, text in pages(fs, rows, set())}
        self.assertEqual(result["a", "caller"]["callees"], [])
        self.assertEqual([r["unit"] for r in result["b", "local"]["callers"]], ["b"])
