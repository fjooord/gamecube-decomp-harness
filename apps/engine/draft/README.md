# draft

Shows a worker what the original does at the C level that our source does not. The worker calls the `draft` tool, or in the sandbox:

```sh
/opt/gc/draft --unit mario/MoveBG/MapObjMare --function receiveMessage__14TCogwheelScaleFP9THitActorUl
```

It compiles the file as it is now with real MWCC, decompiles both objects with m2c, and compares the two texts. Nothing in `/work` changes. One call takes about 0.3 to 0.6 seconds.

| Field | Meaning |
|---|---|
| `changes` | Our lines and the original's lines where they say something different |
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
