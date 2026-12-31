# search

Matches a function with small source edits and no model, or says how near it came. The engine runs it before a worker gets the function. It reads `/work` as it is now, never changes it, and prints one JSON object.

```sh
/opt/gc/search --unit mario/MoveBG/MapObjBianco --function bind__9TLeafBoatFv
```

| Option | Meaning |
|---|---|
| `--seconds 24` | The time for the whole call, the real check and the answer included. See [The time](#the-time) |
| `--cores 1` | 1 or 2. A hard limit for the command and all that it starts, the real check too |
| `--no-check` | Leaves out the real check. For measurements only |

## The answer

| Field | Meaning |
|---|---|
| `status` | `matched`: `gc check` with real MWCC passed for exactly this patch. `refused`: the code matches, but the check said no or did not finish, or the edits are too many for one that a person would make. `nearer`: no match, but the patch brings the code nearer. `nothing` |
| `patch`, `edits` | The best change, for `git apply` and for `gc keep --edits` |
| `score_before`, `score` | From `gc check`, or from `gc test` when the check did not run |
| `before`, `after` | What differs without and with the patch, in words |
| `helped` | The edits that helped, in words: first those of the patch (`in_patch`), then others that bring the code nearer alone, each with its `effect` |
| `reasons` | Why a match is `refused` |
| `stopped` | `time`: the time ended in the middle of a step. `cancelled`: SIGTERM came. The answer is then the best so far. Else `null` |
| `text` | All of this as text for a model that goes on with the function |
| `cost` | How far the patch is from what one writes first. 1 is natural. Each further edit adds its own cost and 1, and above 9 the match is refused |

A match can leave a difference in the stack frame. `after` says so. Exit 0 is an answer. Exit 2 is a wrong call, with `error`.

## The time

One deadline covers every step, from the first compile to the answer. When it comes, the command kills all processes that it started, removes their files and prints the best so far. SIGTERM does the same at once. A match whose real check did not finish is `refused`, never `matched`.

Of the 24 s, the last 4 are kept back: 1 s to leave out needless edits, 2 s for the real check, 1 s for the answer. The check gets 0.75 s of the last one too when the patch is already written. It took 1.0 to 1.5 s for 12 functions on one core, and the patch of the longest file 0.7 s. On a machine with too much other work a check took up to 5.7 s. A match that comes late can then be `refused`. A call of less than 8 s keeps back half of its time in the same parts, so below about 3 s the check often does not finish. `--no-check` keeps back 2 s.

## How it works

1. It compiles the file once with the recorder of [why](../why/README.md). The source lines of the instructions tell which definition made the function, and which helpers of the same file the compiler pasted into it. Those helpers can be edited too.
2. It cuts the file down: the other functions go, their lines stay. When the function still gives the same code, all tries use the short file. That is about twice as fast.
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

## Is an accessor real?

A getter or setter that the authors wrote holds at every place where the game uses it. One that brings a single function nearer can be made up. `accessor` puts it at every place in `src`, `include` and `libs`, builds the whole game with real MWCC and says what became of all functions. It changes nothing in `/work`.

```sh
/opt/gc/accessor --member gpMarDirector --with SMSGetMarDirector
/opt/gc/accessor --member gpMap --with SMSGetMap --body 'TMap* SMSGetMap() { return gpMap; }'
```

| Option | Meaning |
|---|---|
| `--member TFoo::mBar` | The member, or a global variable |
| `--with getBar` | The getter or setter. It must only give or set the member |
| `--body '...'` | Its code, when the game does not have it. The answer then says `invented` |
| `--reverse` | Put the member in the place of the accessor |
| `--own` | Also change the methods of the class itself. Without it they stay, because a class reads its own members as they are |
| `--jobs 4` | Compiles at once |

| Field | Meaning |
|---|---|
| `verdict` | `holds`, `exceptions`, `refuted` or `no evidence`. `text` says it in words |
| `sites` | Every place, whether it `changed`, and `why` not |
| `better`, `worse` | The functions that move against the game as it is, with their scores. `frame_only`: the code is the same and only the stack frame differs |
| `reached_100`, `lost_100` | Those of them that reach or lose 100% |
| `for`, `against` | The functions that decide the verdict |
| `left_out` | How many more would be in `for` or `against`, but they or a header that they use changed since people wrote them. Null when the game has no `build/gc-base/people` to compare with, and then all count |
| `patch` | The change, for `git apply` |

**The verdict** compares two games: one with the accessor at every place, one with the member at every place. So it is the same for an accessor that the game already uses. A function speaks for the accessor when its code is nearer to the original with it. It speaks against it when its code is nearer with the member, or when it is at 100% with the member and only its frame gets worse. Other frames count for nothing, because many edits move them. A function that this run changed counts for nothing too, or a worker's fake would speak for its own accessor. That is one with other lines than people wrote, or with another score than it had then. It stays in `better` and `worse`.

`holds` means that no function speaks against it, `refuted` that one does. A class sometimes reads a member itself although a real accessor exists. With 10 functions for it on each one against it, the verdict is `exceptions`. `SMSGetMarDirector()` is such a case, with 28 against 2. Read `against` before you use one like that.

Known accessors, on the game of December 2026:

| Accessor | Better, worse | For, against | Verdict |
|---|---|---|---|
| `SMSGetMap()`, made up | 7, 58 | 4, 57 | `refuted` |
| `SMSGetMarioParticleManager()`, made up | 6, 80 | 6, 80 | `refuted` |
| `TPlacement::getPosition()` | 31, 236 | 6, 215 | `refuted` |
| `TLiveActor::setVelocity()` | 0, 1 | 0, 1 | `refuted` |
| `SMSGetMarDirector()` | 3, 2 | 28, 2 | `exceptions` |
| `TFlagManager::getInstance()` | 0, 0 | 30, 2 | `exceptions` |
| `TLiveActor::getGroundPlane()` | 0, 0 | 13, 1 | `exceptions` |
| `TMarDirector::getConsole()` | 0, 0 | 3, 0 | `holds` |
| `TLiveActor::getVelocity()` | 2, 1 | 0, 0 | `no evidence` |

It took 6 to 47 s for these with 3 jobs, and up to 2 minutes for a member of a template that most files use. The compiler decides which places are of the class: the command gives the member another name in its declaration and reads the errors. A private member is opened for all, because every class of the original may have read it. Then the patch holds that change too.

**Accessors do not explain the wrong frames.** In 1,365 functions only the frame differs from the original, and 869 of them have a place that the code uses at a wrong distance. These become exact when an accessor stands at every place:

| Accessors | Change a place in the game | Exact by place | Exact by the frame size only |
|---|---|---|---|
| `holds` | 37 of 241 | 2 | 5 |
| `exceptions` | 6 of 14 | 0 | 4 |
| `refuted`, as a control | 121 of 145 | 10 | 6 |

The wrong accessors do better than the true ones, so a frame that comes right with an accessor is no sign that the authors wrote it.

Not covered: accessors that convert the value or take an index. `accessor` says so.

## Files

`search.py` is the command and the search. `edits.py` makes the edits. `source.py` finds the function, cuts the file and reads types and inline functions. `accessor.py` is the command of the next section. `twin.sh` lays the second `/work` over the first one, and `check.sh` starts the real check in it. The files `test_*.py` are the tests, and run in the image build. `measure.blood` and `main.blood` are the program `measure`, which compiles and compares. It uses the modules of [gc](../gc/README.md) and [why](../why/README.md): `image/build.sh` copies them next to it.

## Proof

`proof/run.sh GAME OPEN` runs the command on a list of open functions, prints a table and compares the game before and after. [proof/results.txt](proof/results.txt) has the numbers of the full run.

## Limits

- A function where only the stack frame differs is left alone. `text` says so.
- An inline function in a header is never changed. When its body is wrong, all functions that use it stay open.
- Only files of GC/1.2.5, as for `why`.
- The real check needs user namespaces in the sandbox (`unshare --user --mount`). Podman allows them by default.
- `gc check` counts stack offsets in the score. A match that trades two wrong registers for a wrong stack frame can score the same or less, and is then refused.
- A match proves that the code is the same. It does not prove that the authors wrote it so: often two forms give the same code.
