# gc

One small Blood program that tests, keeps and checks code edits for a decompilation worker. It works on the game copy in `/work`. Each command prints one JSON object. Exit 0 is an answer, also a bad one. Exit 2 is a wrong call.

| Command | What it does | Compiler |
|---|---|---|
| `gc diff --function F [--rows 24]` | Scores the file as it is now and shows the rows that differ | Blood |
| `gc test --function F --batch FILE` | Scores up to many patches at once, best first. `/work` stays the same | Blood, and real MWCC again for each 100% |
| `gc why --function F` | Says which choice of the compiler makes the code differ, and what kind of edit changes it. See [why](../why/README.md) | the recorder |
| `gc keep --patch FILE` or `--edits FILE` | Puts one change into `/work`, all of it or nothing | none |
| `gc check --function F [--tries N]` | The final check against the base revision | real MWCC only |

`--unit U` names the file when a function is in more than one. `--jobs N` sets how many compiles run at once. Without it: 4, or the CPUs of the sandbox when that is less.

## An edit

A variant of `gc test` has an `id` and one of two forms. `gc keep --edits` takes a file with the second one.

```json
{"id": "a", "patch": "--- a/src/x.cpp\n+++ b/src/x.cpp\n@@ ..."}
{"id": "b", "edits": [{"path": "src/x.cpp", "old": "int a;", "new": "s32 a;"}]}
```

- `old` must be in the file exactly once. The error says how often it is there, and where, or which line is nearest.
- Edits run in order, so a later one sees what an earlier one wrote. An empty `old` makes a new file.
- Windows and normal line ends count as equal, and the file keeps its own.
- Every variant answers with `patch`, the diff from `/work`, also when it does not compile. It is null when the edit does not fit.
- `error_kind` is `edit` when the edit does not fit the file and `compile` when the compiler refuses the code. It is null when `gc` itself could not go on.
- `inside` says in one line what the edit changed in the compiler, seen from the original. See [why](../why/README.md). It is null when the file cannot be recorded or real MWCC made the object.
- `worse` names the functions that lose. A row with a `unit` is in another file that holds a changed header.
- `other_files` is there when an edit changes a header that other files hold. It says how many of them were compiled, such as `24 of 183 checked against the base`. The rest can still lose.
- `delta` is null and `worse` is empty when the file as it is now does not compile.

## How it works

- **Scores** come from `objdiff-cli`, with the settings of `objdiff-cli report`. So a score here is the score in the game's report. `objdiff-cli diff` has other settings, and gives 54 of the 12,881 functions a lower score.
- **Rows** have a `kind`: `insert` (only ours), `delete` (only the target), `replace`, `op`, `arg`, `symbol`, `constant`. The score does not count the last two: the instruction is the same, but it names another symbol or reads another value.
- **A variant** gets a folder of links into `/work`, with real copies of only the files that its patch changes. The counts in the `@@` lines of a patch may be wrong. When a patch changes a header of the precompiled header, that is made again too.
- **Other files:** when an edit of a header makes the function better or brings it to 100%, `gc test` also compiles other files that hold the header, also through another header. `ninja -t deps` knows them. Files that name what changed come first: the function or class around it, and the functions of the same header that call it. The search stops at the first file with a loss, or after 2.2 seconds for all variants of the call. An object that is the same as in the base cannot lose. The others are scored and compared with the report of the base, so a loss can also come from an edit that is already kept. A file that does not compile any more counts as a loss. A file with no matching code is not counted. The Blood compiler decides, and `gc check` stays the final word. It also sees lost data.
- **`stack_only`** says that the code is done: only distances from `r1` differ. Everything else is compared by what it does. A constant counts by its value and a variable or function by its name, because their places depend on the other functions of the file. A static table inside a function counts by its values too. `stack` holds the one rule, and [why](../why/README.md) uses the same.
- **Constants without a relocation:** the compiler can keep the start of all constants in one register. `follow` finds what each register holds on every way through the function, so `lfs f0,36(r31)` also counts by the value that it reads.
- **`gc check`** formats the changed files, looks for forbidden tricks, builds with ninja, compares every function and the matched data of every file with the base, compares the changed objects, and runs the game's own symbol check. It refuses an edit that only moves the stack frame, also at 100%, with [three exceptions](#what-a-stack-frame-can-prove): a getter, a temporary and a padding give the same frame, so the frame alone does not say what the authors wrote. The base is `/work/build/gc-base`, which `prepare-game.sh` makes. `prepare-game.sh` also prints the `podman run` options of a sandbox, which mount the base read-only.

## What a stack frame can prove

Many edits make the same room, so a frame alone proves no source. `gc check` accepts an edit that moves only frames in three cases. `evidence` then says why.

### 1. The order of two declarations

In all 144 pairs of 96 finished functions, the variable that is declared later stands lower. So the frame shows the order when all of this is true:

- The edit changes only the order of declarations in one block. A declaration passes at most 3 other statements.
- Every function that gets better comes to 100%.
- In each of them, two variables that the code uses changed their order, and both stand where the original has them now.
- Every pair that changes its order holds a variable that the code uses. A variable that the optimizer removed only makes room, as a padding does.

For variables of a pasted function the order is the other way round, and the edit moves the frame of every caller. Such an edit needs case 2.

### 2. One change that many functions share

An inline function with a wrong body puts its bytes into every function that uses it. One change that puts them all right is hard to find by chance. The check compares the base, the edited object and the original in every function that the edit moves:

| Word | Meaning |
|---|---|
| right by place | A place that the code uses stood wrong in the frame. Now the whole function is that of the original |
| by the frame size only | It is right now, but only its size was wrong. Many edits do that, so it counts for nothing |
| nearer, farther | Fewer or more bytes are missing than before |
| against | A place that was right is wrong now |

The edit passes when all of this is true:

- **By chance it happens less than once in 50, after all tries.** Each separate change can be made to fit one function, so one function for each change is taken off. The others are a draw: a wrong edit puts each function that has a wrong place right with a chance of 2% to 10%, by the number of bytes. The result is multiplied by the tries.
- **Copies count once:** instances of one template, two functions with 80% of their code in common, and two methods with one name, the same missing bytes and 50% of their code in common.
- **Two different functions come right for each one against it.**
- **No finished function falls**, and no code gets worse.

A function that the edit changes in its own body does not count, because a worker can choose it. When the same replacement is made at every place of the game, nobody chose, and all functions count.

`--tries N` is the number of edits that were tested on this function so far, by all workers. `gc` does not count them. 0 counts as 1. Without the option it takes 200 and says so.

**Falls.** Next to such a proof, an unfinished function may get worse when the edit moves its frame and changes no instruction. Often two mistakes hid each other there. Such a function stands in `falls` and not in `worse`:

```json
{"unit": "mario/Enemy/enemy", "function": "zigzagToCurPathNode__11TSpineEnemyFffff", "from": 98.77742, "to": 98.73548, "bytes": 24, "lost_right_place": true}
```

`bytes` is how many more bytes are missing or too many. `lost_right_place` marks the ones against the edit. A function stands in only one of `better`, `worse` and `falls`. `falls` is always there, and is empty without a proof. `FALLS` in `shared.blood` turns it off. A finished function never goes there, and neither does one that the edit changes itself.

**How often a wrong edit passes.** The missing bytes of the 1,374 functions where only the frame is wrong were dealt out anew between them, 240 times, copies always together. Then every edit of an inline function that takes or gives 4 to 24 bytes was tried. All of them are wrong. 49,026 fit one function, and lose no finished one:

| Tries for one function | 1 | 5 | 20 | 50 to 1,000 |
|---|---|---|---|---|
| Passes after all tries | 0.14% | none | none | none |
| The same when each copy counts | 2.2% | 7% | 14% | 20% and more |

93% of the wrong edits that fit one function break a finished one, so they do not come that far.

A real case: `TPathNode::getPoint()` reads the field and not `getPosition()`. 11 functions come right by place, 6 without copies, 3 are against it and 19 fall by 1.59 points in all. After 20 tries a wrong edit does as well once in 68. It passes only together with the repair of the one finished function that falls.

### 3. One edit that puts many places of one function right

It takes 3 or more wrong places, at least 2 more than the edit has separate changes. The function must be right then. The chance is the product of how often such a number of bytes is missing in the game, 25% for +4 down to 1% for a rare one. The most common ones are left out, one for each further change. It counts the tries as above.

## Fakes that `gc check` finds

The rules of the game, in its `AGENTS.md`, call some code fake on sight. `fakes` looks for it in the lines that the edit adds. What the base has just as often, for example in a line that moved, is not new.

| Lint | In `reasons`, so the edit is refused | In `warnings`, a fact for the judge |
|---|---|---|
| A getter for a field of the own class or of a base class, on `this` | People read the field itself in more than 4 of 5 methods | People call this getter more often, such as `getMActor()`, or the instructions prove it |
| An accessor that the table "Known accessor verdicts" of `docs/AGENT_MATCHING_TIPS.md` calls fake or refuted | On `this`, and each refuted one | A fake one on another object, such as `actor->getPosition()`: it can explain a real instruction |
| A getter where the same function still reads that member of that object itself | never | always |
| A local that nothing reads, or a last store to a local that nothing reads after it | The value has no call | The value has a call, which the game can need |
| `const MtxPtr& m = ...`, a reference to a value that fits a register | always | never |

- Each sentence has the file and the line. For an own getter it also says in how many methods people read the field, and in how many they call the getter.
- `warnings` never changes `status`.
- **Instructions can prove an own getter.** Before it refuses one, `gc check` builds the file of the function once more with real MWCC, with the field in place of the getter at all its new places, in headers too. When more instructions of the function differ from the original then, the getter becomes a warning, and the sentence says how many. A place in the stack does not count. It stays refused when only the stack frame changes, when nothing changes, or when the file does not compile with the field. Each getter is tried alone. Another function of the file proves nothing for this one.
- Such a proof says that the field itself is wrong there. A named local can give the same instructions, so the judge still reads the code.
- A getter is a method in a class with the body `return mX;`, `return &mX;`, `return mX.y;` or `return mX[0];`. A virtual one does not count.
- There is no type check. The class of an object comes from its declaration in the function, or from the fields of that name. When it stays unknown, there is no warning. A store before a loop, in a loop or to a variable whose address is taken is never called dead.
- The counts come from the newest upstream revision, `PEOPLE` in `fakes.blood`, which `gc check` takes out of the git history of `/work`. The base of a shared game also holds matches of workers, and they do not count. When the history does not have that revision, `warnings` says so and an own getter is only a warning. Raise `PEOPLE` by hand, and only to a revision of github.com/doldecomp/sms. `gc people` prints it for `like.py`, which makes the index of the people's code.

[proof/results.txt](proof/results.txt) has how often each lint hits code that people wrote.

## Files

`main` reads the call. `project` reads objdiff.json, build.ninja and the report. `build` makes the link folders and compiles. `score` runs objdiff. `elf`, `follow` and `stack` compare objects word by word. `edit` replaces text. `test` holds diff, test and keep. `others` looks for losses in other files after a header edit. `check`, `tricks`, `fakes` and `prove` hold the final check, and `shared` what the frames of all functions prove together.

## Build and test

Blood 0.0.26 for Linux x86-64, with clang 16 and `ld.lld`. The image build does it all, unit tests included:

```sh
apps/engine/image/build.sh
```

While you work on it, use the first stage of the image: `STAGE=build IMAGE=gc-build apps/engine/image/build.sh`, then run `blood check`, `blood test` and `blood build --release --lto thin -o gc` in it. Without `ld.lld`, Blood leaves link-time optimization out and does not say so.

## Proof

`proof/run.sh GAME OLD_GAME` runs everything in the real image in about a minute. [proof/results.txt](proof/results.txt) is its last output. `proof/real.py` gets the expected scores with real MWCC and objdiff-cli, without gc. `proof/meaning.py` is a second opinion on `stack_only` in Python. It also prints both sides of a function for a reader.
