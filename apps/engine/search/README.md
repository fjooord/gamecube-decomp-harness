# search

Matches a function with small source edits, with no model, in about a minute. Or it says that it found nothing. It reads `/work` as it is now, never changes it, and prints one JSON object. The engine can call it before it starts a paid worker.

```sh
/opt/gc/search --unit mario/MoveBG/MapObjBianco --function bind__9TLeafBoatFv
```

```json
{"found": true, "unit": "mario/MoveBG/MapObjBianco", "function": "bind__9TLeafBoatFv", "source": "src/MoveBG/MapObjBianco.cpp",
 "before": {"state": "order", "gap": 2, "moves": 0, "differ": 1}, "state": "stack only",
 "labels": ["keep `mBodyRadius` in a variable `bodyRadius`, used 2 times"], "cost": 1.5,
 "edits": [{"path": "src/MoveBG/MapObjBianco.cpp", "old": "...", "new": "..."}],
 "patch": "--- a/src/MoveBG/MapObjBianco.cpp\n+++ b/src/MoveBG/MapObjBianco.cpp\n@@ ...", "tries": 223, "cut": true, "ms": 4900}
```

| Option | Meaning |
|---|---|
| `--seconds 60` | The longest time for the whole call, the real check included |
| `--jobs 4` | How many compiles run at once |
| `--no-check` | Leaves out the real check. For measurements only |

## The answer

| Field | Meaning |
|---|---|
| `found` | True only when `gc check` with real MWCC passed for exactly this patch |
| `patch`, `edits` | The change, for `git apply` and for `gc keep --edits` |
| `labels` | The edits in plain words. `cost` says how far they are from what one writes first: 1 is natural, each further edit adds its own cost and 1 |
| `state` | `same` or `stack only`. A difference of the stack frame counts as finished |
| `before` | What was wrong: `gap` instructions that only one side has, `moves` that the registers need, `differ` instructions with other registers |
| `best` | When nothing is found: the nearest try with its patch and `distance`, next to the distance at the start (`from`). It is a hint, not a result |
| `refused` | Matches that are not good enough, each with `reasons`, `labels` and `patch`. Either the real check said no, or the edits together cost more than 9 and nobody would write them. They are good hints for a worker |
| `tries`, `ms`, `cut` | Compiles, time, and if the short form of the file could be used |

Exit 0 is an answer. Exit 2 is a wrong call or a function that needs nothing, with `error`.

## How it works

1. It compiles the file once with the recorder of [why](../why/README.md). The source lines of the instructions tell which definition made the function, and which helpers of the same file the compiler pasted into it. Those helpers can be edited too.
2. It cuts the file down: the other functions go, their lines stay. When the function still gives the same code, all tries use the short file. That is about twice as fast. It works for 85% of the functions.
3. It asks the compiler for the type of every expression with one wrong compile: `SearchProbe& p = (expression);` makes it name the type in its error. So a new variable gets the right type, and a getter is only used where it exists.
4. `edits.py` makes the edits from the syntax tree, about 20 to 1,000 for a function. All are tried once.
5. Then it goes on from the tries that came nearest, with a second, third, up to a fifth edit. Edits that made the first text better come first. Those near a wrong line or on a variable that must move come before others.
6. After the first match it looks 3 more seconds for a more natural one, and leaves out every edit that the match does not need.
7. It formats the new code, and runs `gc check` on a second `/work` that lies over the first one in a mount namespace. The changes of the check stay in memory.

**The distance** is what the search makes smaller. While instructions differ, it counts them. When only registers differ, it uses the analysis of `why`: how many values must pick their register earlier or later.

## Which edits

Order of declarations and statements, a name for a value (from the member, the getter or the parameter that takes it), a value in place of a name, reference against copy or pointer, C style declarations, one variable for two uses or two for one, whole number types, order and groups of operands, `x -= y` against `x = x - y`, a getter or setter against the member, `set`, `add` and `sub` of vectors, loop forms, `if` against `?:`, early returns, `&&` against two ifs, the order of the cases.

Never: casts that do nothing, `volatile`, `register`, pragmas, a copy of a parameter, extra scopes, unused variables, names such as `tmp1`, or one value with two spellings in one statement.

A new edit is one generator in `edits.py`: it yields `Edit(cost, label, patches)`.

## Files

`search.py` is the command and the search. `edits.py` makes the edits. `source.py` finds the function, cuts the file and reads types and inline functions. `check.sh` starts the real check on the second `/work`. `measure.blood` and `main.blood` are the program `measure`, which compiles and compares. It uses the modules of [gc](../gc/README.md) and [why](../why/README.md): `image/build.sh` copies them next to it.

## Limits

- An inline function in a header is never changed. When its body is wrong, all functions that use it stay open.
- Only files of GC/1.2.5, as for `why`.
- The real check needs user namespaces in the sandbox (`unshare --user --mount`). Podman allows them by default.
- `gc check` counts stack offsets in the score. A match that trades two wrong registers for a wrong stack frame can score the same or less, and is then refused.
- A match proves that the code is the same. It does not prove that the authors wrote it so: often two forms give the same code.
