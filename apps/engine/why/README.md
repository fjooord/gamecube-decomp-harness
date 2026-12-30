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
 "edit":"The first one must be made before the second one: its pasted call or repeated expression comes earlier. A small inline function around one of them, or a direct member in place of a getter, also changes this."}
```

That function matches when `getPollutionDegree` reads `layer->mCounter` in place of `layer->getPollutionDegree()`.

## The answer

| Field | Meaning |
|---|---|
| `state` | `same`, `stack only`, `registers`, `order`, `instructions` or `cannot tell` |
| `differ` | How many instructions differ, stack offsets not counted |
| `first` | The first place where the two part |
| `choice` | `register`, `order of instructions`, `inline`, `instruction` or `stack slot` |
| `value`, `original_needs` | The value that got the wrong choice with its source line, and what the original needs instead |
| `proved` | True when the compiler, forced to that choice, gives the code of the original. Absent when nothing was forced |
| `edit` | The kind of edit that changes such a choice |
| `or`, `also` | Other single changes that do the same. More changes that are needed together |
| `cannot_tell` | What it does not know |

Exit 0 is an answer. Exit 2 is a wrong call, with `error`.

## The line in `gc test`

`inside` says what an edit changed in the compiler, seen from the original. For example:

- `The compiler makes the same code as before this edit.` About half of the variants that workers try are like this.
- `2 instructions differ, 5 before. like the original now: \`lwzx\`. lost: \`lwz 0\`. still the original does \`lwz 260\` again, ours keeps the value at line 484 ...`
- `3 values in a wrong register, 5 before. right now: \`gridX\`. next: the variable \`i\` needs a higher number than ...`

It costs nearly nothing. The recorder makes the object that the score needs, so there is no second compile.

## How it works

1. It compiles the file with a **recorder**: the Blood build of GC/1.2.5 that also writes down its decisions. The object files are the same as those of the compiler without recording.
2. It compares our words with the original's. The rule is the one of [gc](../gc/README.md): constants count by value and variables by name, because their place depends on the other functions of the file.
3. **Registers:** the original's words tell which register each value of ours has there. `solve` runs the allocator's rule, highest number picks first, and looks for the fewest changes of the numbers that give those registers.
4. **Order:** it moves one instruction before the scheduler runs, up to 32 tries in a round, and keeps the move that brings the order nearest to the original.
5. It forces the found choice in the real compile. Only when that gives the original's code, `proved` is true.
6. **Other instructions:** it names a call that only one side has, or what such a difference often means. It gives no proof there.

The recorder writes one line for each decision. `record.blood` reads these:

| Line | Meaning |
|---|---|
| `F n name`, `E n linkname` | A function starts, a function ends |
| `S stage`, `B`, `I id op flags args` | A stage, its blocks, their instructions. In `r41.2`, 41 is the value and 2 means written, 1 read |
| `G class count free`, `K`, `V`, `C class value register` | One run of the allocator: free registers, the values with their neighbours, and the registers |
| `O offset id`, `L id line` | The instruction at an offset of the final code, and its source line |
| `N temp how line name callee` | Where a temporary comes from: a parameter or variable of a pasted function, or an expression that occurs again |
| `H line depth statements verdict callee` | What the inliner did with a call |

Forced choices: `r class value rank` is the pick order, `o 0 id place` the place in the block before scheduling.

## Files

`why` compiles, compares and writes the answer. `inside` writes the line for `gc test`. `code` turns words into keys without registers, and the compare itself is `stack` of gc. `align` lays two lists of them side by side. `record` reads the recorder's lines. `registers` and `solve` explain registers. `order` explains the order. These files and those of `gc/` are one program. `image/build.sh` puts them into one folder.

## Build and test

`apps/engine/image/build.sh` runs the unit tests and puts `gc` and the recorder into the image. `RECORDER` is the path of the recorder. `build.sh` checks its sum. Its source is not in this repository, because the patch holds lines of the compiler.

## Limits

- Only files of GC/1.2.5 can be recorded. For others it says `cannot tell`.
- A proof says that the choice is right. It does not say that one edit gives it: an edit can also move other values.

## Proof

`proof/run.sh GAME OPEN` asks about every open function. [proof/results.txt](proof/results.txt) is its last output, with the comparison to the first version of this tool.
