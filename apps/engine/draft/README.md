# draft

Shows a worker what the original does at the C level that our source does not. The worker calls the `draft` tool, or in the sandbox:

```sh
/opt/gc/draft --unit mario/MoveBG/MapObjMare --function receiveMessage__14TCogwheelScaleFP9THitActorUl
```

It compiles the file as it is now with real MWCC, decompiles both objects with m2c, and compares the two texts. Nothing in `/work` changes. One call takes 1 to 1.5 seconds.

| Field | Meaning |
|---|---|
| `changes` | Our lines and the original's lines where they say something different |
| `like` | Matched code of this game that makes instructions the original has at that place and ours does not. Absent when there is no good hit |
| `names_only` | How many lines differ only in register or stack names |
| `draft` | The whole original as C. Only below 95%, or when there are no changes |
| `built_score` | The score in the game copy's report, not of the current edit |
| `note` | What to do with the answer. It says so when there is nothing to compare |

m2c guesses names and types. The text is a hint about structure, not source to paste.

## What it can do on Sunshine 15ffa7ee

`proof.py` runs it on all 1,090 open functions and on 600 that already match:

| Score now | Functions | Shows a change | Median lines | Only names, or same text | No copy in our object |
|---|---|---|---|---|---|
| 0 | 34 | 1 | 38 | 0 | 33 |
| Below 80 | 31 | 31 | 30 | 0 | 0 |
| 80 to 95 | 118 | 97 | 12 | 21 | 0 |
| 95 to 99 | 291 | 174 | 6 | 117 | 0 |
| 99 to 100 | 616 | 164 | 4 | 452 | 0 |
| 100, false alarms | 600 | 15 | 10 | 583 | 0 |

m2c cannot read 2 of the 600. For the 590 open functions without a change, the rest is order, registers, stack or inlining, and `diff` is the better tool.

## like: how this game writes the same instructions elsewhere

`like.py build` runs one time in `prepare-game.sh`, in about 10 seconds on 8 cores. It compiles every GC/1.2.5 file with the recorder of [why](../why/README.md), which tells the source line of each instruction, and stores the patterns of 5, 7, 10 and 14 instructions of 8,250 matched functions in `build/gc-base/people/like.pickle`. From the same compiles it writes `build/gc-base/people/inlines.tsv`, what each inline function of the game does, for the `real_code` of `gc why`. Registers, members and symbols get numbers in the order they appear, so a member that is read twice still shows. For a function, `draft` looks up the original's patterns around each place where ours has other instructions. It returns only code that shares rare names with this function, at most 2 hits for each of 3 places.

The index holds only code that people wrote, next to a copy of its sources:

- It is made once, from the upstream revision that the game is prepared from. A shared game changes its base with each match of a worker, but never `build/gc-base/people`. So a place in `matched` is a line of that copy, and the file in `/work` can have it some lines higher or lower.
- Before this, the index was made again from the shared game. On 30 December 2026, after 360 files had changed, it had 428 inline functions that no person wrote, with 867 calls, for example `TCardLoad::getBookmarkInfo()` with 6. 1,296 of the 8,495 real ones had another count, such as `J2DPane::hide()` with 280 in place of 90.
- `like.py build` stops when the base is not in the history of the people's revision, `PEOPLE` in `gc/fakes.blood`. For a newer upstream revision, raise `PEOPLE` first, build the image, and prepare the game with it.
- A game that was prepared before this has no such folder. Then `like` is empty and `note` says why. An index at the old place, `build/gc-base/like.pickle`, is not read.

```json
{"ours": "53: mNoteEffectMtxPtr = getModel()->getAnmMtx(tab->getIndex(jointName));",
 "original": ["clrlwi r0, r31, 16", "lwz r3, 0x58(r3)"],
 "matched": [{"at": "src/MoveBG/MapObjPinna.cpp:647", "source": "int jointIdx\n= ...getIndex(\"center\");\nMtxPtr mtx = getModel()->getAnmMtx((u16)jointIdx);"}]}
```

With an `int` local and the `(u16)` cast, that function matches.

- It is rare: 83 of 1,021 open functions get a hit. That is 67 of 390 where `why` says `instructions`, 16 of 121 with `order`, and none where only registers or the stack differ. 25 of the 83 also had no line in `changes`.
- About 25 of the 83 looked useful when read. The others match by accident, often on a common line such as `if (spine->getTime() == 0)`.
- 14 of the useful ones were tried as edits. 10 made the score better, and 5 of those were then finished: 1 exact, 4 with only the stack left.
- It has no answer for a pattern that no matched function has. `control__13TMapObjSwitchFv` is one: it reads a member again after a check, and no matched code with those names does.

## Why it does not score the draft

The draft is C without the game's classes, so it does not compile in place. As a test, each one was compiled as plain C with real MWCC and scored against the original:

| Score now | m2c compiles | m2c beats our source | Zword compiles | Zword beats our source |
|---|---|---|---|---|
| 0 | 20 of 34 | 19 | 20 of 34 | 19 |
| Below 80 | 14 of 31 | 7 | 2 of 31 | 2 |
| 80 to 95 | 46 of 118 | 4 | 8 of 118 | 2 |
| 95 to 100 | 329 of 907 | 3 | 21 of 907 | 0 |

- The 0% rows are mostly small inline functions. Our build has no copy of them, so a draft of the body does not help.
- Above 95% a new draft almost never wins. That is why it is left out there.
- **Zword is not in the image.** 1,012 of the 1,090 functions hold something it cannot read, nearly always a floating point load.

m2c comes from `toolpacks/gamecube-decomp/_impl/gamecube/m2c`. Move it here when the old harness goes.
