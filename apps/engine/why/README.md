# why

The part of [gc](../gc/README.md) that looks inside the compiler. `gc why` says why the code of one function differs from the original: the choice inside the compiler, the value or source line behind it, what the original needs instead, and the kind of edit that changes it. It reads `/work` as it is now, changes nothing there, and prints one JSON object. Workers call it with the `why` tool. `gc test` gets one line from the same source for each variant: `inside`.

```sh
gc why --function cleanedAll__17TPollutionManagerCFv
```

```json
{"function":"cleanedAll__17TPollutionManagerCFv","source":"src/Map/PollutionManager.cpp","state":"registers","differ":32,
 "first":"instruction 1: the original has `li r8,0`, ours `li r7,0` at line 84 `return getPollutionDegree() < ...`",
 "choice":"register",
 "value":"a temporary of the compiler (`lwz 52` at line 84 `return getPollutionDegree() < ...`)",
 "original_needs":"a higher number than the variable `i` of the pasted `getPollutionDegree`. The highest number picks its register first",
 "proved":true,
 "edit":"The first one must be made before the second one: its pasted call or repeated expression comes earlier. An accessor of another object for one of them, or a direct member in place of a getter, also changes this."}
```

That function matches when `getPollutionDegree` reads `layer->mCounter` in place of `layer->getPollutionDegree()`.

## The answer

| Field | Meaning |
|---|---|
| `state` | `same`, `stack only`, `registers`, `order`, `instructions` or `cannot tell` |
| `differ` | How many instructions differ, stack offsets not counted |
| `first` | The first place where the two part |
| `choice` | `register`, `order of instructions`, `optimizer step`, `value`, `inline`, `instruction` or `stack slot` |
| `value`, `original_needs` | The value that got the wrong choice with its source line, and what the original needs instead |
| `proved` | True when the compiler, forced to that choice, gives the code of the original. Absent when nothing was forced |
| `edit` | The kind of edit that changes such a choice |
| `real_code` | At most two forms of the game that can stand at that place in the original, best first, each with a line of finished code. Always empty for `stack only` |
| `or`, `also` | Other single changes that do the same. More changes that are needed together |
| `cannot_tell` | What it does not know |

Exit 0 is an answer. Exit 2 is a wrong call, with `error`.

## From the choice to the real code

A choice of the compiler is no source. `real_code` names source that makes it, for example:

- `` `JGeometry::TVec3<f>::scaleAdd()` can be what ours writes out at line 304 `mVelocity.x += bounce * record.mResultWalls[0]->mNormal.x;`. Finished code calls it 2 times, such as libs/JSystem/src/JParticle/JPAParticle.cpp:88 `mBaseVelocity.scaleAdd(unk78, unk68, mBaseVelocity);`. ``
- `` `mFlags |= ...` in place of `mFlags = mFlags | ...` at line 88. The compiler reads `mFlags` again for it. ``

Most of these differences come from an inline function that ours writes out by hand. The pasted code gives the compiler one more variable for the object, so it shares, moves and counts other things. The second cause is a change in place: the compiler never shares a value that it changes in place.

`like.py build` makes the table `build/gc-base/people/inlines.tsv` when the game is prepared, and only from code that people wrote (see [draft](../draft/README.md)): for each of the 8,495 inline functions the members and globals it touches, the functions it calls, its operators, how often finished code calls it and two of those places. A function with its body in a source file keeps that place, and only a later line of the same file gets its name. `real` looks for the functions whose parts all stand within 3 lines of each other in ours. Rare parts count more, an operator that ours does not have counts against it, and so does the distance from the place of the answer. The weights are set on one group of hidden cases and measured on another one.

Some forms are fakes by the rules of the game, so `real_code` leaves them out:

- An accessor of a method's own field. A method reads its own fields raw. The accessor counts only where the line reaches the member through another object.
- An accessor that the table "Known accessor verdicts" in the game's `docs/AGENT_MATCHING_TIPS.md` calls fake or refuted. `like.py build` reads that table and leaves these functions out of `inlines.tsv`.
- Every form for `stack only`. Many forms give the same frame.

The first rule is not without exceptions. In the 8,250 finished functions, 242 calls of a getter are on the own object, in 140 functions. Finished methods read the fields that have a getter in use 1,827 times raw on the own object, so 12% of these reads go through a getter. Without this rule the table above would have 11 more right forms of the 269.

How often is it right?

| Cases | Shows a form | The true one is shown |
|---|---|---|
| An inline function taken out of a finished function (269, not used for the weights) | 199 | 175 |
| `x op= y` written as `x = x op y` (81, not used for the weights) | 76 | 76 |
| A local variable that was the true cause (539) | 125 | 0. It never names a variable |
| Older texts that people wrote, before the edit that finished them (664) | 219 | 63 |

With one thing missing, 88% of the inline functions that it shows are right, and all of the `x op= y`. In the unfinished text of a person it is right 29% of the time. So read the function that it names before you use it.

It says nothing for a value that ours reads again, for a call that ours does not paste in and for a wrong number. The edit there is a variable, one level of calls less, or the number itself. It never names a cast to the same type or a copy that only one read uses.

## Where the stack frame has another room

For `stack only` all code is right. The frame alone proves no source, so `why` says where the room is, as a diagnosis, and `edit` says to stop without other evidence. [What a stack frame can prove](../gc/README.md#what-a-stack-frame-can-prove) has the three exceptions.

`value` says where the original has more or less room than ours. When other code differs too, the first such place stands in `also`. For example:

- `` the original has 4 bytes more below `mtx`: variables of a pasted function, temporaries, or variables that are declared later ``
- `` ours has 8 bytes more below a temporary between `arg_num` and `buffer`: variables of a pasted function, temporaries, or variables that are declared later ``
- `` the original has 12 bytes more between `pos` and `mtx`: a variable that is declared between them, or a larger type of `pos` in the original ``
- `` the original has `pos` above `mtx`, ours below it. A variable that is declared later stands lower ``

The compiler gives the places from low to high: arguments, variables of pasted functions, temporaries, then the declared variables with the last one first. In a pasted function it is the other way round: a variable that is declared later stands higher. A variable that the optimizer removed keeps its place. So 4 bytes more can be one pasted call, one variable or one padding, and the frame does not say which. The number is exact but for the padding in front of a slot, and the size of the frame is only a multiple of 8.

A wrong type looks like a missing variable. In `calcRootMatrix` of `TBossTelesa` the original has 16 bytes more above `lightMtx`, because `lightMtx` itself has 64 bytes there and 48 in ours.

It speaks only when an instruction that both sides have uses a slot. How often is that?

| Cases | Says something | Names a room between variables | The finished text has that room |
|---|---|---|---|
| Hidden, only the frame differs (236) | 77 | 52 | 52 |
| Hidden, other code differs too (144) | 22 | 15 | 15 |
| Live workers, only the frame differs (393 answers) | 281 | 243 | see below |

The 393 answers come from 256 different states of the code. In 111 of the states where it names a room, the function was finished later. In all 111 the finished text has the variable at that place.

The other answers in the hidden cases point below a temporary without a name (30) or say that two variables stand the other way round (2). A room below a temporary was not checked, because the finished text has no name to look for. The words after the colon say what can stand there, not what does.

When no gap shows, but the frame has another size, `value` gives the size of the room as a range, because a frame is a multiple of 8:

- `` the original has 1 to 8 bytes more above `below`: most often a variable that the function declares before it, or a larger type of `below` in the original ``. The code uses `below` at the same place in both, so all of the room is above it.
- `the original has 21 to 28 bytes more for variables and temporaries. No instruction shows where`. One pasted call takes 4 to 12 bytes most often, so with more than 16 bytes it says that more than one thing is missing.

| Cases without a gap | Gives the size | Also names a place | Checked with the finished text | Right |
|---|---|---|---|---|
| Code of live workers (72 states of 45 functions) | 67 | 8 | 53 | 53 |
| Hidden cases (160) | 148 | 1 | 148 | 148 |

The place is right in the 8 cases that could be checked: a declared variable more, or one less. In the other cases the frame has the same size, or the compiler wrote no slots.

## The line in `gc test`

`inside` says what an edit changed in the compiler, seen from the original. For example:

- `The compiler makes the same code as before this edit.` More than a third of the variants that workers try are like this.
- `2 instructions differ, 5 before. like the original now: \`lwzx\`. lost: \`lwz 0\`. still the original does \`lwz 260\` again, ours keeps the value at line 484 ...`
- `3 values in a wrong register, 5 before. right now: \`gridX\`. next: the variable \`i\` needs a higher number than ...`
- `All code is that of the original, only the stack frame differs. The frame alone proves no source, so stop here without other evidence. Frame: 192 bytes now, 152 before, the original has 280. next: the original has 8 bytes more below \`pos\``
- `... the right size of 312 bytes, but places in it differ. right now: \`mtx\`. wrong now: \`buffer\`. next, as before: ...`

When only the frame differs, many edits can close it, and most of them are not what the authors wrote. So the line tells the worker to stop. It also gives the facts for a search with other evidence. It says if the frame moved: its size, the places that are right or wrong now and were not before, and the first room that is still wrong, as in the section above. A size is a multiple of 8. When it stays the same, the line says how far a place is from the one of the original. `as before` means that the edit did not change the first wrong room, also when the frame grew.

- `another register in 1 instruction, 1 before. next: the two operands of instruction 428 at line 950 \`if (local_ac.y < dVar16 + 20.0f) {\` are the other way round`

A value can have its register at most places and another one at the rest. When no value is wrong, now or before the edit, the line counts instructions in place of values. `next` then names the first two operands or two equal instructions that stand the other way round, else a value that the original keeps in two registers, else the first instruction with another register.

It costs nearly nothing. The recorder makes the object that the score needs, so there is no second compile.

## How it works

1. It compiles the file with a **recorder**: the Blood build of GC/1.2.5 that also writes down its decisions. The object files are the same as those of the compiler without recording.
2. It compares our words with the original's. The rule is the one of [gc](../gc/README.md): constants count by value and variables by name, because their place depends on the other functions of the file.
3. **Registers:** the original's words tell which register each value of ours has there. `solve` runs the allocator's rule, highest number picks first, and looks for the fewest changes of the numbers that give those registers. When too many values live at the same time, the compiler puts the one that is cheapest to keep in memory aside first, and `solve` does the same.
   When no order gives them, `lives` compares the lives of the values. The original can write a result back into the register of an operand, where ours has a second value: a variable that is changed in place. Or a value skips a register that is free in ours: then the original has one more value there, most often the parameter or result of an inline function. It says so only when all registers of the original follow. No forced compile can prove it, so `proved` is false.
4. **Other instructions and their order:** `force` tries every choice that the compiler made for this function, one at a time, and keeps the one that brings the code nearest to the original. Then it goes on from there. The choices are:
   - Leave out one step of the optimizer: a shared value, a variable that it looks through, an expression that it moves, a store that it drops, a loop that it unrolls.
   - Keep a value that a call or a store makes it forget.
   - Paste a call in, or leave it a call.
   - Move an instruction before scheduling, or let a value pick its register earlier or later.

   When the instructions are right and no choice brings their order near, it forces the original's order on each wrong block as a whole. The answer then names the first instruction that comes too late, with its source line, and what it stands before in the original. When more than two instructions of one block moved, the first one says little, so it names no line.
5. It forces the found choices in one real compile. Only when that gives the original's code, `proved` is true.
6. When only a number, a text or a name differs, it says which one. When nothing explains the instructions, it names a call that only one side has. Then `forms` looks at the instructions alone, and `hint` says what such a difference often means.

The forms that need no forced compile:

| The original has | The source |
|---|---|
| `cmpwi x,1; ble` for `cmpwi x,2; blt` | `x <= 1` for `x < 2` |
| Two comparisons where ours has one range check | `x == 17 \|\| (s32)x == 18`. The compiler joins the two only when both sides read `x` in the same way |
| An object that is copied to the stack frame first | A local variable for the object, or an inline function that takes or returns it by value |
| `addi r4,r3,260` and then `0(r4)` for `260(r3)` | An accessor of another object that returns a reference |
| `fadds f1,f1,f25` for `fadds f1,f25,f1` | One of the two is made in another way. To exchange them in the text changed nothing in 5 of 5 trials |
| `mr r4,r3` for `addi r4,r3,0` | The same copy. The code beside it is another one |

A variable that only stands for the address of a local matrix gets advice of its own. The compiler puts the address in at each use and does not count the uses, so more uses do not keep the variable. A cast on the way does. "Helps" means that this step is gone from the answer and that fewer instructions differ:

| The source | 10 states of live workers, 4 functions |
|---|---|
| `MtxPtr p = m;`, or a class with `operator ArrType*() { return mMtx; }` | What ours had in all 10 |
| `p = (MtxPtr)&m;` where the variable is there already | Helps in 7 of 7 |
| `MtxPtr p = (MtxPtr)&m;` as a new variable, for an object that goes to a pasted function | Helps in 3 of 3 |
| A class with `return (ArrType*)mMtx;` or `return (ArrType*)this;` | Helps in 10 of 10 |
| The cast in the argument of the pasted function | Helps in 0 of 3 |

The compiler makes each copy as `mr`. Before it schedules for the second time, it writes `addi x,y,0` for a copy with a simple integer instruction right before or after it. That was so for 1,397 of 1,409 copies in 5 files.

A try takes 3 to 20 ms of a CPU. One process compiles the file up to this function and then makes a copy of itself for each choice, 4 at a time.

The search has a limit on its work, not on its time. Each try counts what it costs on a free CPU, by the size of the function: 1.8 seconds for a round and 2.5 seconds for the whole search. So a box with 1 CPU gives the same answer as one with 4, only later. Choices on the source lines nearest to the wrong code come first, and pick orders that give the same registers are tried once. When a limit leaves choices out, `cannot_tell` ends with "The search stopped early". After 4.5 seconds no more tries start. Only then can the answer depend on how busy the machine is.

The recorder writes one line for each decision. `record.blood` reads these:

| Line | Meaning |
|---|---|
| `F n name`, `E n linkname` | A function starts, a function ends |
| `S stage`, `B`, `I id op flags args` | A stage, its blocks, their instructions. In `r41.2`, 41 is the value and 2 means written, 1 read |
| `G class count free`, `K`, `V`, `C class value register` | One run of the allocator: free registers, the values with their neighbours, and the registers |
| `O offset id`, `L id line` | The instruction at an offset of the final code, and its source line |
| `N temp how line name callee` | Where a temporary comes from: a parameter or variable of a pasted function, or an expression that occurs again |
| `H line depth statements verdict callee key` | What the inliner did with a call. The lines of a function stand before its `F` |
| `J name members callees operators` | With `MWSEE_BODIES`: what a pasted function does, one time for each file. A list is `a;b;`, or `-` when it is empty |
| `X line members operators` | With `MWSEE_BODIES`: what the statements of a source line touch, with the pasted functions |
| `A kind key line text` | A step of the optimizer. `steps.blood` names the kinds. `key` names the step for a forced compile |
| `R kind key line killer_line text \| killer` | A value that is read again, because `killer` made the compiler forget it |
| `D offset size name`, `D start 0 -` | A variable in the stack frame, and where the variables start. The offset counts from that start |
| `W offset word kind distance name` | A word of the final code and what its relocation says. A constant is `=` and its bytes |

Forced choices: `r class value rank` is the pick order, `o 0 id place` the place in the block before scheduling, `p 0 id place` the order in which the scheduler picks a block, `x kind key line` leaves out a step. `MWSEE_TRIES` names a file with one set of choices in each line.

## Files

`why` compiles, compares and writes the answer. `inside` writes the line for `gc test`. `code` turns words into keys without registers, and the compare itself is `stack` of gc. `align` lays two lists of them side by side. `record` reads the recorder's lines. `registers`, `solve` and `lives` explain registers. `force` tries the choices in the compiler, `bench` puts the words of a try into a copy of our object so that the compare of gc can read them, `steps` and `order` say them in the words of the source. `forms` names differences that the instructions alone show. `real` finds the real code that makes such a choice. `slots` says where the stack frame has another room. These files and those of `gc/` are one program. `image/build.sh` puts them into one folder.

## Build and test

`apps/engine/image/build.sh` runs the unit tests and puts `gc` and the recorder into the image. `RECORDER` is the path of the recorder. `build.sh` checks its sum. Its source is not in this repository, because the patch holds lines of the compiler.

## Limits

- Only files of GC/1.2.5 can be recorded. For others it says `cannot tell`.
- With 1 CPU, `gc why` answers in 1.3 seconds in the middle and in 3.5 seconds for 90% of the states of live workers where code differs. The longest took 5.9 seconds. It needs about 60 MB of memory.
- `real_code` needs `build/gc-base/people/inlines.tsv`. Without it `real_code` says so. It can still name an operator such as `+=`.
- For a whole block in the original's order, a proof says that only this order is wrong. It does not say which source makes it, and `cannot_tell` says so.
- A proof says that the choice is right. It does not say that one edit gives it: an edit can also move other values.

## Proof

`proof/run.sh GAME OPEN` asks about every open function. [proof/results.txt](proof/results.txt) is its last output, with the comparison to the first version of this tool.
