#!/usr/bin/env python3
"""A fixed answer in the form of why, for engine integration tests only."""
import json
import sys

args = sys.argv
assert args[args.index("--unit") + 1] == "demo"
print(json.dumps(dict(function=args[args.index("--function") + 1], source="value.txt", state="registers", differ=2,
                      choice="register", value="the variable `x`", original_needs="a higher number than the variable `y`",
                      proved=True, edit="Declare the first one before the second one."), separators=(",", ":")))
