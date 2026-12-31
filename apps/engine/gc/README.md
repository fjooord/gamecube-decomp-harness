# gc

One small Blood program that tests, keeps and checks code edits for a decompilation worker. It works on the game copy in `/work`. Each command prints one JSON object. Exit 0 is an answer, also a bad one. Exit 2 is a wrong call.

| Command | What it does | Compiler |
|---|---|---|
| `gc diff --function F [--rows 24]` | Scores the file as it is now and shows the rows that differ | Blood |
| `gc test --function F --batch FILE` | Scores up to many patches at once, best first. `/work` stays the same | Blood, and real MWCC again for each 100% |
| `gc form --batch FILE --unit U ...` | Says [which text of one inline function](#which-text-of-an-inline-function-is-right) fits the files that paste it | Blood |
| `gc why --function F` | Says which choice of the compiler makes the code differ, and what kind of edit changes it. See [why](../why/README.md) | the recorder |
| `gc keep --patch FILE` or `--edits FILE` | Puts one change into `/work`, all of it or nothing | none |
| `gc errors --base A.o --edit B.o --target T.o` | Counts the [wrong code](#wrong-code-is-counted-apart-from-the-frame) of each function in two objects of one file | reads the objects |
| `gc check --function F [--tries N] [--support TEXT] [--allow FILE] [--log FILE] [--fact NAME] [--parts or --no-parts]` | The final check against the base revision | real MWCC only |

`gc --help` prints all options and ends with 0. A wrong call ends with 2. `--unit U` names the file when a function is in more than one. `--jobs N` sets how many compiles run at once. Without it: 4, or the CPUs of the sandbox when that is less.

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
- **`gc check`** formats the changed files, looks for forbidden tricks, builds with ninja, compares every function and the matched data of every file with the base, compares the changed objects, gives each shared change its [own vote](#each-shared-change-has-its-own-vote), and runs the game's own symbol check. It refuses an edit that only moves the stack frame, also at 100%, with [four exceptions](#what-a-stack-frame-can-prove) or with `--support`: a getter, a temporary and a padding give the same frame, so the frame alone does not say what the authors wrote. The base is `/work/build/gc-base`, which `prepare-game.sh` makes. `prepare-game.sh` also prints the `podman run` options of a sandbox, which mount the base read-only.

## What a stack frame can prove

Many edits make the same room, so a frame alone proves no source. `gc check` accepts an edit that moves only frames in four cases. `evidence` then says why.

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
- **Copies count once:** instances of one template, two functions with 80% of their code in common, and two methods with one name, the same missing bytes and 50% of their code in common. The last rule needs an edit that only moves their frames.
- **Two different functions come right for each one against it.**
- **No finished function falls**, and no code gets worse, except for [small falls](#small-falls-by-code) and [falls that a person allowed](#falls-that-a-person-allowed).

A function that the edit changes in its own body does not count, because a worker can choose it. It counts when nobody chose: the edit puts the same expression in the place of another one everywhere in `src`, `include` and `libs`, and none is left. One place left refuses that. A single name and a declaration are no expressions, because a filler that two functions share would count. A function that only returns the old expression is another name for it and may keep it. A function where the edit changes more than that still does not count. `evidence` names both expressions and the number of places.

`--tries N` is the number of edits that were tested on this function so far, by all workers. `gc` does not count them. 0 counts as 1. Without the option it takes 200 and says so.

**Falls.** Next to such a proof, an unfinished function may get worse when the edit moves its frame and changes no instruction. Often two mistakes hid each other there. Such a function stands in `falls` and not in `worse`:

```json
{"unit": "mario/Enemy/enemy", "function": "zigzagToCurPathNode__11TSpineEnemyFffff", "from": 98.77742, "to": 98.73548, "bytes": 24, "change": "frame", "lost_right_place": true}
```

`bytes` is how many more bytes are missing or too many. `change` is `frame` here, and `code` for a [small fall by code](#small-falls-by-code). `lost_right_place` marks the ones against the edit. A function stands in only one of `better`, `worse` and `falls`. `falls` is always there. Without a proof it holds only [falls that a person allowed](#falls-that-a-person-allowed). `FALLS` in `shared.blood` turns it off. A finished function goes there only when a person allowed it. One that the edit changes itself does not fall by its frame.

**How often a wrong edit passes.** The missing bytes of the 1,374 functions where only the frame is wrong were dealt out anew between them, 240 times, copies always together. Then every edit of an inline function that takes or gives 4 to 24 bytes was tried. All of them are wrong. 49,026 fit one function, and lose no finished one:

| Tries for one function | 1 | 5 | 20 | 50 to 1,000 |
|---|---|---|---|---|
| Passes after all tries | 0.14% | none | none | none |
| The same when each copy counts | 2.2% | 7% | 14% | 20% and more |

93% of the wrong edits that fit one function break a finished one, so they do not come that far.

A real case: `TPathNode::getPoint()` reads the field and not `getPosition()`. 11 functions come right by place, 6 without copies, 3 are against it and 19 fall by 1.59 points in all. After 20 tries a wrong edit does as well once in 68. It passes only together with the repair of the one finished function that falls.

### 3. One edit that puts many places of one function right

It takes 3 or more wrong places, at least 2 more than the edit has separate changes. The function must be right then. The chance is the product of how often such a number of bytes is missing in the game, 25% for +4 down to 1% for a rare one. The most common ones are left out, one for each further change. It counts the tries as above.

### 4. One text, counted over the whole game

The rules above count only functions with a wrong place. Many frames differ from the original only in their size, and a wrong text fixes one of those easily. But a wrong text almost never fixes many different ones and spoils none. So a changed inline function, or a getter at all places that read its field, is proved when all of this is true:

- At least 6 families of open functions become exact, by place or by size, in at least 2 files.
- No finished function falls, and no open one whose frame changes its size ends up larger than in the original.
- At least 3 finished functions could have fallen: another body of the same text moves their frames.
- The chance of one wrong body with so many families, times all bodies that were tried for this text, is under 1 in 100.

**A family:** a function that has another one of the list pasted in, at any depth, does not count, because it gets right through that one. Copies count once. The compiler's own record says what it pastes.

| Families | 6 | 7 | 8 | 9 | 10 | 11 | 12 |
|---|---|---|---|---|---|---|---|
| Chance of one wrong body | 0.36% | 0.18% | 0.091% | 0.044% | 0.024% | 0.013% | 0.008% |
| Most bodies tried | 2 | 5 | 10 | 22 | 41 | 76 | 124 |

These chances come from 4,000 games in which the missing bytes of all open functions were dealt out anew, copies together, so every change in them is wrong. Of 441 real texts with a wrong body that can reach 3 families, none passes with 3 or more.

A static function belongs to its own file, so one with the same name in another file is another function. A global one has one name in the whole game: when a function pastes it, that counts in every file.

`--log FILE` has the bodies that tools tried, one JSON object on each line: `path`, `class`, `name`, `body`, `exact`, `falls` and `frame_falls`, the finished functions that fall by their frame only. `path` is `callers` for a getter at the places that read the field, and `class` can be left out. A tool writes the line before it runs the body, so `exact` and `falls` can be missing. The file must come from the machine that ran the tools, not from a patch or a worker. A missing file or one without a line is a wrong call.

Without a line for the text there is no such proof. The body of the patch is one more try when the log does not have it, and a new getter inside of a text counts as a body of that text. The log has it only when a line for the same function holds the whole body, with every shared function that the patch changes for this text. A line for a part of it is another body. When the patch also changes the head, for example a parameter, the line must hold the head too.

The count proves that something is missing in this text. It does not prove the words, so `evidence` says that, and it lists the bodies that were tried with their counts. A real case, on the game at 03a1a59c: `TMapObjBase::isState()` with the field in a local first makes 13 functions in 6 files exact, 11 families. 46 bodies were tried, and at least 6 of them do as well. On a later game the same text is refused, because a function that was finished since then falls.

[proof/whole_game.jsonl](proof/whole_game.jsonl) has the hardest wrong texts of that measurement, and `proof/whole_game.py` runs them again.

### Each shared change has its own vote

Two changes in one patch would speak for each other: the functions that one puts right hide the ones that the other breaks. And a change that only moves frames could ride along with a repair of the code. So the check takes each shared change out of the patch alone, leaves all others in, and builds the files that can feel it once more.

A shared change is an inline function or another part of a header or a `.tpp`, a function of a source file that is pasted into others, or a replacement at every place of the game. Two functions are two changes, also when they have one name in different classes or with other parameters. `operator=` and `operator-` are two names. A declaration and its definition are one change, also when they stand in two files. An edit inside a normal function is no shared change, and neither is a helper that only the edited function calls. A forward declaration, an `#include`, a name of an enum and a comment are none either.

Some changes cannot go out alone, because the rest does not compile without them. Then what needs the change goes out with it: the callers of a new function, and what the compiler names in its first error, at most 6 times. This has a direction. When `canJump` calls `getGraph`, `canJump` goes out with `getGraph`, but `getGraph` stays when `canJump` goes. A change always goes as a whole, with all its places.

| Without the change | Then |
|---|---|
| Some code is farther from the original, and only this change explains it | It is proved by code and needs no vote |
| Some code is farther, but it can be what went out with it that the code needs | It needs its own vote, and the reason names the others |
| Only frames change | It needs its own vote, with the limits of case 2 |
| A size of the linker map is wrong without it, and only this change explains it | It is [proved by the map](#the-size-in-the-linker-map) and needs no vote |
| Nothing changes | No vote, and one sentence in `evidence` |

- **A function speaks for the one change that it needs.** When it also needs another change of frames, it counts for none until that one has passed. A change that the code proves does not stand in the way.
- **One failed vote refuses the patch.** The reason names the change with its counts, then those that passed. With two or more changes the votes decide, and not the counts of the whole patch.
- **The falls that a passed change makes go to `falls`,** also when the patch has better code.
- **A proof by code counts for the change that the code needs.** When several go out together, `gc` takes each of the others out alone too. Only the wrong instructions that they do not explain count for this one. So a getter does not pass because another shared function that calls it is a repair.
- **When it is not clear which one the code needs, none is proved.** The same holds for a change that still does not compile without its rest after 6 steps. This can refuse a right patch. Then send the changes one by one, or with `--support`.
- **Two changes count as one** when neither compiles without the other. `evidence` says so.
- **With `--support`,** each vote has the limits of the next section. A change that puts no function right and breaks none then goes to the judge, with a sentence that says so.

It runs only when a function becomes exact or falls by its frame alone, and when there is a shared change in a patch with better code, or two of them in a patch that only moves frames.

Of 56 real patches that pass all other checks, the votes refuse 3. One is `BOOL isInvisibleParticle()`, which rode along with a repair of the code. In another one, `getParam()` and `getDamageHeight()` are new and stand in the same statement. The code needs one of them, and either will do: with one alone `init` becomes exact, and with both its frame is too big.

**What it cannot see:** when one changed statement of a normal function holds both a repair of the code and the call of a new getter, both go out together. Without the getter the statement does not compile, so no test can part them. Then the repair proves the getter too.

A real case: a patch with `getSaveParam2()`, `getPoint()` and three small changes. Code proves the first one. `getPoint()` passes with 7 different functions against 2, and its 13 falls of 0.99 points are allowed. In another patch `getPoint()` stood next to an accessor for `gpMarioAddress`. Together they had 14 against 4 and passed. Alone it has 7 against 4 and fails.

### Parts that only a frame supports

A repair of the code must not speak for a change beside it that only moves a stack frame. The votes cover shared changes. But most changes stand inside of one normal function: a named local, `s32` in place of `int`, a getter. So when a patch passes, or when only its frames refuse it, `gc check` takes it apart once more. A part is one change with all its places, such as a local and its uses, a new inline function and its calls, or a replacement that was made at every place of the game. Each part goes out alone, all others stay, and the files that moved are built again, with every function of the changed source files.

`frame_parts` names each part without which no instruction, size of the map, symbol or data gets worse, and only frames move:

```json
{"id": "3f9a1c02", "file": "src/Enemy/pakkun.cpp", "line": 1031, "hunk": "--- a/src/Enemy/pakkun.cpp\n...", "exact": ["execute__20TNervePakkunWaitCFP24TSpineBase<10TLiveActor>"], "moves": 1, "same_edit_proved_in": []}
```

- `id` comes from the file and the changed words, so it stays the same on a newer game. No two parts of one check have the same.
- `hunk` is a diff of this part alone, at most 2,000 characters. `exact` are the functions that are at 100% only with it, and `moves` is how many functions get another frame.
- `evidence` starts with a sentence for each part. `status` does not change: the caller must ask the judges for a fact outside of the frame.
- A part that one of the rules above proves is not in the list. One that passes only with `--support` is. A proof belongs to one function: two functions that change side by side in one hunk are two changes, and each needs its own.
- Larger groups go out first: all changes of a function, those that stand close together, and those of one hunk. When such a group moves only frames, it is one part. Four similar new locals can be laid next to the old lines with a shift, and then each of them looks as if the code needs it.
- Some parts do not compile when they go out alone. The compiler then says which others must go too, and each of those goes back when it can. Only what gets worse with the part itself out counts for it, so a neighbour cannot prove it. A part that shows nothing of its own goes with the neighbour that code proves.
- A change with more places can be needed by code in one function and only move the frame in another, such as the second call of a new getter. Then the second function has a row of its own, and `same_edit_proved_in` names up to 3 functions where code needs the same edit.
- `parts_measured` is true when each change was looked at, so an empty list means that there is none. It is false for a patch that is refused for another reason, and for one without a changed source. A measurement that cannot end makes the whole check fail with an error. `--no-parts` leaves all this out, and then `parts_measured` is false.

`--parts` adds `parts`, a row for every change of the patch, with `id`, `file`, `line`, `hunk`, `proves` and `effect`:

| `effect` | Without the part |
|---|---|
| `code` | Some instruction is farther from the original. `proves` names up to 3 of these functions |
| `map` | A size of the linker map, the data or the order of the functions is worse |
| `frame` | Only stack frames move |
| `unproved` | Instructions change and none is farther, or nobody can tell because the patch never compiles |
| `kept` | Only stack frames move, of open functions that the whole patch leaves as they were. This happens next to a changed shared function. Such a part is not in `frame_parts` |
| `none` | The objects stay the same |

Each change stands in exactly one part. Comments and blanks are in none.

### The size in the linker map

The linker took many small functions out of the game, because each caller has them pasted in. The map still lists them, with their size: `UNUSED 00006c canJumpToNode__11TEnemyMarioCFv`. A body of ours with another size is wrong. This is a proof outside of every stack frame.

`gc check` compares these sizes in every file whose object changed. `sizes` has a row for each function whose size changed:

| `state` | Meaning | Then |
|---|---|---|
| `repaired` | The size is right now, and a function of the original shows the code of the body | It speaks for the edit like better code. `status` is `passed`, also when no score moves |
| `unproved` | The size is right now, but no function shows the code, for example because nobody calls it | Nothing |
| `lost` | It was right, and now it is not | The edit is refused |
| `wrong` | It had another size than the map, and still has | Nothing |
| `new` | An inline function of the base that got an own copy. Its size is always right | Nothing |

A row has `unit`, `function`, `map`, `before`, `now`, `state` and `callers`, at most 5 functions of the original that show the code. `evidence` has a sentence for each repaired one. `before` or `now` is null when the object has no such function.

- **Who pastes a function:** `gc check` compiles the file once more with `-inline off`. A call that is only there was pasted.
- **To show the code,** a caller must have no wrong instruction at all, or it has at least half of the body at one place, with all its instructions. There, one in ten can use other registers. No caller may have more wrong instructions than before.
- **It is a proof for this body only.** The check uses every caller that shows the repaired body in the same object, even beyond the five listed. A repaired value counts only for its reader in that object. A header can move a frame in a different function. Such a gain needs its own [vote](#each-shared-change-has-its-own-vote) or an independent frame proof.
- **It proves nothing** when a size gets lost, the code of some function gets worse, or a finished function falls that is not [allowed to](#falls-that-a-person-allowed).

**How strong it is:** 5,781 small wrong rewrites of 989 bodies that have the right size today. 3,293 of them change the code of the body.

| | Share |
|---|---|
| The size stays right | 27%, so the size alone proves nothing |
| The size stays right and a caller shows the code | 18 texts, 0.5% |
| The same for bodies up to 0x30 bytes | 1 of 275, so small ones are not easier |
| Right bodies that a caller shows | 94% |

The 18 are two statements in the other order, `mMActor` against `getMActor()`, or `int` against `s32`. The size proves the code of a body, and not which accessor it goes through: of 1,160 rewrites that only move frames, 74% would pass.

**What it cannot see:** two changes inside one body. When one gives the size and the other only moves frames, both pass.

### What a function uses

The report compares instructions and skips what they point to. So a function at 100% can load 200 where the game has 100, or ask for the wrong state of an enemy: `TTamaNoko::isCollidMove()` had `TNerveTamaNokoSleep` where the game has `TNerveTamaNokoDown`.

`gc check` reads the objects for this. It takes each function whose instructions are all right, places in the stack aside, and compares every number, string, table, variable and call with the original. A constant counts by the bytes that the instruction reads, so its place in the pool and its made-up name do not count. `values` has a row for each one that the edit changed:

| `state` | Meaning | Then |
|---|---|---|
| `repaired` | It is the one of the original now | It speaks for the edit like better code. `status` is `passed`, also when no score moves |
| `lost` | It was the one of the original before | The edit is refused |
| `wrong` | The edit made the instructions right, or put in something else, and it is still not the one of the original | A warning. At 100% the edit is refused |

A row has `unit`, `function`, `original`, `before`, `now` and `state`. `before` is null when an instruction of the function was wrong before the edit.

- A repaired value proves only itself. When the frame of the same function moves too, or another function gets exact by its frame, that needs [its own proof](#what-a-stack-frame-can-prove).
- `lost` also works in a function with wrong instructions, as long as the edit changes only what its instructions use. When the edit changes the instructions of an unfinished function as well, `values` has no row for it, and only the warning under "A wrong value in an unfinished function" can tell.

In the game at a100887be, 12,458 functions have the right instructions and 11,063 of them are at 100%. 6 of those used something wrong that changes how the game plays, all in text that people wrote. Of 88 wrong numbers, names and strings put into functions at 99.6% or more, the check refuses all 86 that change the object.

### A wrong variable

A line can use the wrong variable, and only its place in the stack shows it. In an unfinished function many places are wrong anyway, because the frame is moved as a whole. But each variable of ours still stands for one variable of the original. So `gc check` compares the places in the instructions that agree with the original, where at least five in a row agree. When one place of ours stands for two of the original, or two of ours for one, `warnings` gives the places and the numbers of the instructions.

It warns only about what the edit mixes up, or what shows for the first time because more instructions agree. A variable that is missing or too much gives the same picture, so this never changes `status`.

In the game at a100887be, 10 of the 1,395 unfinished functions with the right instructions have such a place. Of 1,500 wrong variables put into the game, 51 leave all instructions right, and the check warns about 50 of these. A variable that lives in a register has no place in the stack, so the check cannot see that one.

### A wrong value in an unfinished function

`values` needs a function whose instructions are all right. In any other function whose instructions the edit changes, `gc check` looks at the places where at least five right instructions stand in a row. When one of these uses a number, a string or a name that the original does not use there, `warnings` gives both and the number of the instruction. This never changes `status`.

A wrong value that stood there before the edit gets the warning too, because an edit can turn a condition around and leave its two sides where they were. One edit did that in `TNerveBGDie`: the instructions got better, and the two fights against the boss had swapped their cameras.

Of 71 wrong numbers put into real patches that the check passes, it warns about 63. The 90 real patches themselves get no such warning. A wrong value with fewer than five right instructions around it stays silent, and so do jump tables, because the code that they point to still moves.

### Tables that no code uses

An array that nothing reads is refused as padding, and an unused static as a trick. But the original keeps the tables of functions that the linker threw away. `TModelShadow::TModelShadow()` is one of these, and its file still holds two tables of four floats.

A table with plain numbers is allowed when the edit puts its bytes at a place in the data of the file where the original has one thing with the same bytes, and the base did not have them there. `evidence` names each such table. A wrong number, another order or an array without values is refused as before, and `gc` cannot read names of an enum, pointers or structs in a table.

Such a table moves the data behind it to its original address. It can explain a higher score only in the object that contains the table. If a function changes in another way, including through a header, the rest of the patch needs independent proof.

### With support from outside the frame

`--support TEXT` is for an edit with a proof that `gc` cannot see. The text must name it: a symbol of the linker map, a file and line of the people's revision 15ffa7ee, or the fillers that go out. An empty text is a wrong call.

- The text is the first sentence of `evidence`. `gc` does not judge it. The judge must look it up in the tree.
- If the patch contains a verified table, size repair or value repair, the note and its named fact can describe that repair alone. They stay in `evidence`. The separate frame checks use their normal limits without support.
- The chance no longer decides. `evidence` still gives it, and says "The frame alone does not prove this edit" when it is too high.
- At least one function must come right by place, in the whole patch. Two must for each one against it. Here the functions that the edit changes itself count too.
- Everything else stays: finished functions, lints, the symbol check.

**Only the engine passes it, for an import.** A worker is root in its sandbox, so a worker's own answer with `--support` proves nothing.

**A named fact.** `--fact` goes with `--support` and names something outside of the patch that `gc` can look up: a symbol of the linker map, such as `setBckFromIndex__6MActorFi`, or a place in the people's revision, such as `include/Enemy/PathNode.hpp:50`. Free words, a part of a name, an address and an empty line are a wrong call. `evidence` then quotes the fact.

Beside such a fact, a shared text needs only 3 [families](#4-one-text-counted-over-the-whole-game) over the whole game, and no second file. The other conditions stay: none falls, no frame gets too big, and at least 3 finished functions could have fallen. The limit for the tries does not hold here. None of the 441 wrong texts with 3 families passes this. For a text whose finished users cannot fall, about 1 in 30 would, so that condition must stay.

- The fact and the frames are two different things, and the judges must see that the fact speaks for this text. A name of the map says `int` or `long` for one parameter. In 10 of 171 cases the text beside it uses the other type for the same value, and in 1 of 7 where finished functions decide. `evidence` says so.
- The frame alone does not prove such a change, so it also stands in `frame_parts`, and the sentence in `evidence` ends with "unless the named fact speaks for it".
- `MActorAnmBase::getCurAnmIdx()` was known when this rule was made. It returns `s32`, and three names of the map take the index as `int`. With `int`, 7 functions of one file become exact, 3 families.

### Falls that a person allowed

`--allow FILE` lets the named functions fall a little by their frame, finished ones too:

```json
[{"unit": "mario/Enemy/bossgesso", "function": "doAttackShoot__10TBossGessoFv", "to": 99.96, "change": "frame"}]
```

- A function of the list that falls goes from `worse` to `falls`, and its row gets `"approved": true`. It must fall by its frame only, and its score may end at most 0.05 below `to`.
- A listed fall by code, or one below that limit, refuses the edit as before. The reason says which of the two it is.
- The function still counts against the edit in the votes, and an edit without a proof stays refused.
- A repaired size, value or name still proves the edit when every finished function that falls is on the list and falls by its frame. With one other among them it proves nothing. Unfinished functions follow their own rules, and a change beside the repair that only moves frames still stands in `frame_parts`.
- A fall that another rule already lets through has no `approved`.
- A name that the report of the base does not have is a wrong call, and so is another `change` than `frame`. A listed function that does not fall does nothing. Other fields are ignored.

A worker's own answer with `--allow` proves nothing, as with `--support`.

## Small falls by code

A repair of shared code can show a second mistake in another function. So an unfinished function may lose a little, also in its code, when the edit has a proof of its own. These functions stand in `falls` with `change` `code`, `bytes` 0 and `lost_right_place` false. `evidence` says which rule let them fall.

| | Next to matches | Next to many gains |
|---|---|---|
| Needs `--support` | no | yes |
| What the edit must bring | 3 or more functions become exact, and more than fall by code | 10 functions get better by code for each one that falls |
| A function may lose | 0.5 points, also by its frame when another one falls by code | 0.1 points, also by its frame |
| Copies | count once among the exact ones | count once on both sides |

These rules never let a finished function fall. When the edit changes some of the falling functions itself, `evidence` says how many.

Both rules refuse every wrong edit that they were tried on: 119 accessors that `accessor` refuted, 79 of which change code.

- Two of the 119 make 3 or more functions exact. They break 5 and 80 finished ones.
- 28% of their falls by code are 0.5 points or less, so that limit alone would let many through.
- With no finished function lost and no fall over 0.1 points, one of the 79 has a gain for each fall, and none has two. A limit of 5 to 1 would refuse them all too. It is 10 because the sample is small: 0 of 79 can still mean 4%.

A real case next to that limit: an edit of `TVec3::cross` makes 26 functions better by code and 3 worse, so it stays refused. With the next repair 5 functions become exact, and it passes.

## Rows of `better` and `worse`

- `change` is `frame` when the edit only moves the stack frame of the function, and `code` for every other difference between the base and the edited object.
- `family` is the same for all copies of one function in the answer. It is null for a function without copies.

Neither changes `status`.

## Wrong code is counted apart from the frame

A score mixes the code and the stack frame. An edit can put a few places of the frame right and change one wrong number into another wrong number. Then the score rises and an instruction changed, but the code is as wrong as before. So `gc check` also counts the errors in the code:

- An instruction that is missing is one error, and so is one that is too many. A wrong register is one error too.
- A wrong number, string or name is two: the right instruction is missing and a wrong one is there.
- A place in the stack is no error, and neither is another name for an equal constant.
- The count can be above 0 at 100%, because the score does not compare names and constants. On the game at 9926079b that is so for 9 of 11,171 finished functions, such as `npcThrowing`, which calls `CLBPalFrame<long>` where we call `CLBPalFrame<int>`.

`code_errors_before` and `code_errors_after` are these counts for the target, and for each row of `better`, `worse` and `falls`. 0 means that all code is right. For the target they are null when there is no object, for example because the edit does not compile.

A function gets better by code only when its count falls. The rule that an edit needs more than a frame and the rule for [many gains](#small-falls-by-code) both ask for that. When only the frame speaks for an edit, its reason names the functions with a better score and the same count.

`gc errors` counts the same for two objects of one file and prints the functions whose count changes.

## Which text of an inline function is right

`gc form` is for a job on one inline function, not on one function that uses it. It takes many texts, compiles a few files that paste the function with each of them, and changes nothing in `/work`. Edits that `gc keep` already put there count as given.

```sh
gc form --batch texts.json --unit mario/Enemy/enemy --unit mario/Enemy/igaiga --tries 30
```

`--units FILE` takes the names of the files from a file, one on each line. `texts.json` has the texts for one place, or `variants` as in `gc test` when a text needs more than one edit:

```json
{"path": "include/Enemy/PathNode.hpp", "old": "the text as it is", "forms": ["one text", "another text"]}
```

Each text gets a short row with its counts, the names behind them, and one word:

| Word | Meaning |
|---|---|
| `code` | Some instruction needs it: more code comes nearer than gets worse, 2 for each 1 |
| `right` | Only frames change, and it would pass [its vote](#each-shared-change-has-its-own-vote) |
| `mixed` | It fits far better than by chance, but too many functions speak against it. Look at those: each needs a repair of its own, or the text is only a part |
| `chance` | It fits not better than a wrong text does after so many tries |
| `nothing` | No function gets nearer or farther |
| `against` | More gets worse than better |
| `error` | It does not compile, or the edit does not fit |

- **`--tries N`** is how many texts were tried before this call. The texts of the call are added. Without it, 200 are assumed.
- **`same_as`** names the first text with the same objects. Two of those cannot be told apart, and neither can two texts that are `right` by the frame. Then only something outside of the frame decides.
- **`names`** has the functions behind the counts. It also shows the functions that the linker took out of the game: `unused: resetBaseGround__7TTelesaFv 0x20 -> 0x18, map 0x18`. The linker map still has their size, so a text that makes such a function as long as in the map has a proof outside of the frame. A size that gets right or wrong counts as code.
- **It is only a sample.** `gc check` must still pass for the text that you keep.

**How good the words are:** of 455 wrong texts for 120 small inline functions of the game, in up to 10 files each, none got `code`, `right` or `mixed`. Of 64 texts for 11 known causes that had been refuted before, none got `code` or `right`, and one got `mixed`: `(void)(result -= other)` in `TVec3::operator-`, a probe that makes the right number of bytes and that nobody would write. The true text of `TPathNode::getPoint` is `right` when the repairs that it needs are kept, and `mixed` without them. Leaving out `TVec3::operator=` is `code`. The true text of `MSound::gateCheck` is only `chance`: it changes the functions that use it, all in one file, so the frame cannot prove it.

**Time:** about 0.1 s for a text in a file. 10 texts in 20 files take 11 s with 1 CPU.

## Source review for exact matches

With `gc check --source-review`, a forbidden construct or an unread local without a call stops the check before speculative builds.
The result includes the file and line. A null score means that the check stopped before scoring.
For a 100% target without losses, getter and reference heuristics become warnings. The reader can compare direct access, the declared type and other callers.
The compiler still reports a failed frame vote. Only the engine can route a sole frame objection to independent review after a clean measurement.
Partial scores, owner exceptions, `--parts`, `--no-parts` and checks without this flag keep the normal refusal rules.

## Default lint rules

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
- **Instructions can prove an own getter.** Before it refuses one, `gc check` builds the file of the function once more with real MWCC, with the field in place of the getter at all its new places, in headers too. When more instructions of the function differ from the original then, the getter becomes a warning, and the sentence says how many. A place in the stack does not count. It stays refused when only the stack frame changes, when nothing changes, or when the file does not compile with the field. Each getter is tried alone. When the function of the call does not need it, or the getter stands in another file, `gc check` looks at each function of the file where it stands, and the sentence names the one that needs it.
- Such a proof says that the field itself is wrong there. A named local can give the same instructions, so the judge still reads the code.
- A getter is a method in a class with the body `return mX;`, `return &mX;`, `return mX.y;` or `return mX[0];`. A virtual one does not count.
- There is no type check. The class of an object comes from its declaration in the function, or from the fields of that name. When it stays unknown, there is no warning. A store before a loop, in a loop or to a variable whose address is taken is never called dead.
- The counts come from the newest upstream revision, `PEOPLE` in `fakes.blood`, which `gc check` takes out of the git history of `/work`. The base of a shared game also holds matches of workers, and they do not count. When the history does not have that revision, `warnings` says so and an own getter is only a warning. Raise `PEOPLE` by hand, and only to a revision of github.com/doldecomp/sms. `gc people` prints it for `like.py`, which makes the index of the people's code.

[proof/results.txt](proof/results.txt) has how often each lint hits code that people wrote.

## Files

`main` reads the call. `project` reads objdiff.json, build.ninja and the report. `build` makes the link folders and compiles. `score` runs objdiff. `elf`, `follow` and `stack` compare objects word by word. `edit` replaces text. `test` holds diff, test and keep. `others` looks for losses in other files after a header edit. `parts` takes a patch apart into single changes. `tried` counts what one text does to the whole game. `check`, `tricks`, `fakes` and `prove` hold the final check, `sizes`, `values` and `places` what the objects say about the linker map, about what a function uses and about its variables, `shared` what the frames of all functions prove together, and `votes` what each shared change proves alone. `form` asks the same for many texts of one inline function. `errors` counts the wrong code.

## Build and test

Blood 0.0.26 for Linux x86-64, with clang 16 and `ld.lld`. The image build does it all, unit tests included:

```sh
apps/engine/image/build.sh
```

While you work on it, use the first stage of the image: `STAGE=build IMAGE=gc-build apps/engine/image/build.sh`, then run `blood check`, `blood test` and `blood build --release --lto thin -o gc` in it. Without `ld.lld`, Blood leaves link-time optimization out and does not say so.

## Proof

`proof/run.sh GAME OLD_GAME` runs everything in the real image in about a minute. [proof/results.txt](proof/results.txt) is its last output. `proof/real.py` gets the expected scores with real MWCC and objdiff-cli, without gc. `proof/meaning.py` is a second opinion on `stack_only` in Python. It also prints both sides of a function for a reader.
