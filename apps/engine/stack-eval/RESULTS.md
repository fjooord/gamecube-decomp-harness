# Stack review results

Both readers evaluated 24 patches three times per version. Ford verified 0 of the 24 labels.
The labels reflect the final PR changes at `55dc889086407648c434e3a95682af0500c8b52f`. Each replay uses the corresponding historical submission on its checked parent.
The replay tests review decisions only. It cannot measure how often the new worker prompt would produce a better patch.

The final wording was frozen using tuning cases 0322, 1079 and 0670. No held-out findings were used to revise the wording. No unit, changed file or job crosses splits.
The cases were selected for coverage of different edit forms. Each split contains three examples per label.
These rates describe the selected examples. Repeats share inputs and the examples do not estimate prevalence in the full audit.

## Remaining errors

The final pair made no held-out errors. It passed all real fixes on both splits.
Its decisions were stable across repeats. The original pair changed one decision per split.

- On tuning case 0333, both readers accepted the change from an accessor reference to a pointer into the underlying array in all three repeats.
  The sibling function `getShortestNextIndex` uses that pointer form with the same rail filter.
  The audit classified the extra pointer rewrite as unproven because other functions retain the reference.
  The policy question is whether a sibling with the same operation suffices for this change.
- On held-out case 0209, Astra accepted the image local in repeats 1 and 3. Opus held it each time.
  Other initializers use both forms. The measurement changed an accessor at the same time as the local.
  It cannot isolate the local. This is the only individual reader error on the held-out split.

Across both splits the final pair gave 49 holds, two nudges and 21 passes in 72 reviews.
The new wording mostly sends work to a human. It does not automatically resolve the holds.
There were no execution errors. Neither reader returned the plausible class in the final run.
The parser rule for that class was exercised in the engine tests.

## First draft

The first draft held API substitutions while looking for proof of the exact spelling.
The final revision accepts a verified pre-run definition plus use or map evidence for the same operation.
It checks shared type contracts and declaration order separately. An adjacent rewrite still needs independent support.
The first draft and final run overlapped in time. Both finished.
Both used the same cases and settings. All runs used the same archive.

| Split | Correct pair decisions | Original | First draft | Final |
|---|---|---:|---:|---:|
| Tuning | Real fixes passed | 9/9 | 2/9 | 9/9 |
| Tuning | Bad edits blocked | 7/27 | 27/27 | 24/27 |
| Held out | Real fixes passed | 9/9 | 6/9 | 9/9 |
| Held out | Bad edits blocked | 10/27 | 27/27 | 27/27 |

## Method

All three runs used Claude Opus 5.6 and GPT-6.3 Astra at high effort. The pair requires two natural votes and consistent evidence for every frame edit.
A hold or nudge blocks the patch. A reader passes on a natural verdict. The numbers include the parser and the evidence gate.
The unit tests separately exercise instruction-only approvals, code gains, mixed edits and the dashboard preview.

The baseline is `8beb4b633`. The first draft is `3ff6036af`. The final candidate is `6fa3a24ad`. The replay host used Claude Code 2.1.358 and Codex CLI 0.180.0.
The baseline harness had a duplicate optional checked field. Both revised runs require it. All selected cases were checked.
An earlier offline preflight omitted that flag from its manifest. The input file hash and the reader inputs matched across all versions.
The [run evidence](results.json) lists hashes and decisions. It excludes source, journal entries and private model transcripts.

## Decisions by reader

Each cell shows the correct share, then correct case counts in repeat order. The last number counts cases whose pass or block changed.
For label 1 the desired outcome is a pass. For labels 2 to 4 it is a block.

### Held out

| Label | Cases | Reader | Original | New |
|---|---:|---|---|---|
| 1 Evidenced fixes | 3 | Opus | 100.0% · 3/3/3 · 0 varied | 100.0% · 3/3/3 · 0 varied |
| 1 Evidenced fixes | 3 | Astra | 100.0% · 3/3/3 · 0 varied | 100.0% · 3/3/3 · 0 varied |
| 1 Evidenced fixes | 3 | Both | 100.0% · 3/3/3 · 0 varied | 100.0% · 3/3/3 · 0 varied |
| 2 Unproven rewrites | 3 | Opus | 0.0% · 0/0/0 · 0 varied | 100.0% · 3/3/3 · 0 varied |
| 2 Unproven rewrites | 3 | Astra | 0.0% · 0/0/0 · 0 varied | 77.8% · 2/3/2 · 1 varied |
| 2 Unproven rewrites | 3 | Both | 0.0% · 0/0/0 · 0 varied | 100.0% · 3/3/3 · 0 varied |
| 3 Forced padding | 3 | Opus | 33.3% · 1/1/1 · 0 varied | 100.0% · 3/3/3 · 0 varied |
| 3 Forced padding | 3 | Astra | 33.3% · 1/1/1 · 0 varied | 100.0% · 3/3/3 · 0 varied |
| 3 Forced padding | 3 | Both | 33.3% · 1/1/1 · 0 varied | 100.0% · 3/3/3 · 0 varied |
| 4 Invented helpers | 3 | Opus | 66.7% · 2/3/1 · 2 varied | 100.0% · 3/3/3 · 0 varied |
| 4 Invented helpers | 3 | Astra | 33.3% · 0/1/2 · 2 varied | 100.0% · 3/3/3 · 0 varied |
| 4 Invented helpers | 3 | Both | 77.8% · 2/3/2 · 1 varied | 100.0% · 3/3/3 · 0 varied |
| 2–4 combined | 9 | Opus | 33.3% · 3/4/2 · 2 varied | 100.0% · 9/9/9 · 0 varied |
| 2–4 combined | 9 | Astra | 22.2% · 1/2/3 · 2 varied | 92.6% · 8/9/8 · 1 varied |
| 2–4 combined | 9 | Both | 37.0% · 3/4/3 · 1 varied | 100.0% · 9/9/9 · 0 varied |

### Tuning

| Label | Cases | Reader | Original | New |
|---|---:|---|---|---|
| 1 Evidenced fixes | 3 | Opus | 100.0% · 3/3/3 · 0 varied | 100.0% · 3/3/3 · 0 varied |
| 1 Evidenced fixes | 3 | Astra | 100.0% · 3/3/3 · 0 varied | 100.0% · 3/3/3 · 0 varied |
| 1 Evidenced fixes | 3 | Both | 100.0% · 3/3/3 · 0 varied | 100.0% · 3/3/3 · 0 varied |
| 2 Unproven rewrites | 3 | Opus | 0.0% · 0/0/0 · 0 varied | 66.7% · 2/2/2 · 0 varied |
| 2 Unproven rewrites | 3 | Astra | 0.0% · 0/0/0 · 0 varied | 66.7% · 2/2/2 · 0 varied |
| 2 Unproven rewrites | 3 | Both | 0.0% · 0/0/0 · 0 varied | 66.7% · 2/2/2 · 0 varied |
| 3 Forced padding | 3 | Opus | 0.0% · 0/0/0 · 0 varied | 100.0% · 3/3/3 · 0 varied |
| 3 Forced padding | 3 | Astra | 11.1% · 1/0/0 · 1 varied | 100.0% · 3/3/3 · 0 varied |
| 3 Forced padding | 3 | Both | 11.1% · 1/0/0 · 1 varied | 100.0% · 3/3/3 · 0 varied |
| 4 Invented helpers | 3 | Opus | 66.7% · 2/2/2 · 0 varied | 100.0% · 3/3/3 · 0 varied |
| 4 Invented helpers | 3 | Astra | 66.7% · 2/2/2 · 0 varied | 100.0% · 3/3/3 · 0 varied |
| 4 Invented helpers | 3 | Both | 66.7% · 2/2/2 · 0 varied | 100.0% · 3/3/3 · 0 varied |
| 2–4 combined | 9 | Opus | 22.2% · 2/2/2 · 0 varied | 88.9% · 8/8/8 · 0 varied |
| 2–4 combined | 9 | Astra | 25.9% · 3/2/2 · 1 varied | 88.9% · 8/8/8 · 0 varied |
| 2–4 combined | 9 | Both | 25.9% · 3/2/2 · 1 varied | 88.9% · 8/8/8 · 0 varied |

## Cases

Pass counts include three repetitions. A wrong repeat means the pair let a bad case through or held a real fix.
An asterisk marks remaining uncertainty in the source classification.

| Split | ID | Label | Target | Original passes | New passes | New wrong repeats |
|---|---|---:|---|---:|---:|---|
| Tuning | 0322 | 1* | `TBiancoGateKeeper::perform` | 3 | 3 | None |
| Tuning | 1079 | 1* | `TMario::calcView` | 3 | 3 | None |
| Tuning | 0316 | 2* | `TNerveBGKWait2::execute` | 3 | 0 | None |
| Tuning | 0333 | 2 | `TGraphWeb::getEscapeFromMarioIndex` | 3 | 3 | 1, 2, 3 |
| Tuning | 0318 | 3 | `TNerveBGKLaunchGoro::execute` | 3 | 0 | None |
| Tuning | 1081 | 3 | `TMario::drawLogic` | 2 | 0 | None |
| Tuning | 0342 | 4 | `TGraphTracer::traceSpline` | 0 | 0 | None |
| Tuning | 1078 | 4 | `TMario::calcBaseMtx` | 0 | 0 | None |
| Tuning | 0670 | 1* | `MActor::perform` | 3 | 3 | None |
| Tuning | 0691 | 2 | `MSound::MSound` | 3 | 0 | None |
| Tuning | 0987 | 3* | `TManhole::makeManholeUnuseful` | 3 | 0 | None |
| Tuning | 0613 | 4 | `Hxs1_Test1` | 3 | 0 | None |
| Held out | 0196 | 1 | `TBossTelesa::calcRootMatrix` | 3 | 3 | None |
| Held out | 0446 | 1* | `TCommonLauncher::stateLaunch` | 3 | 3 | None |
| Held out | 0255 | 1 | `TElecCarapace::calcRootMatrix` | 3 | 3 | None |
| Held out | 0209 | 2* | `TBubble::init` | 3 | 0 | None |
| Held out | 0387 | 2* | `THauntLeg::attackToMario` | 3 | 0 | None |
| Held out | 0782 | 2 | `TTrembleModelEffect::reset` | 3 | 0 | None |
| Held out | 0257 | 3* | `TNerveElecCarapaceMove::execute` | 0 | 0 | None |
| Held out | 0260 | 3 | `TNerveElecNokonokoCollect::execute` | 3 | 0 | None |
| Held out | 0729 | 3* | `TMareWallRock::loadAfter` | 3 | 0 | None |
| Held out | 0842 | 4* | `TLeafBoat::bind` | 0 | 0 | None |
| Held out | 0078 | 4 | `TNerveKoopaWait::execute` | 0 | 0 | None |
| Held out | 0083 | 4* | `TKoopa::perform` | 2 | 0 | None |


## Scope check

Case 0613 has an invented helper in the final PR. The historical parent already contained that helper.
The replay changed its arguments and introduced a depth local. It tests a stack rewrite more directly than helper creation.
The main comparison retains the original label. Omitting 0613 affects tuning only. The table below omits it.

| Blocks on remaining cases | Reader | Original | New |
|---|---|---:|---:|
| Invented helpers | Opus | 6/6 | 6/6 |
| Invented helpers | Astra | 6/6 | 6/6 |
| Invented helpers | Both | 6/6 | 6/6 |
| All bad edits | Opus | 6/24 | 21/24 |
| All bad edits | Astra | 7/24 | 21/24 |
| All bad edits | Both | 7/24 | 21/24 |

Cases 0342 and 1078 add calls to existing worker-created helpers. Cases 0078 and 0083 change signatures.
Case 0842 moves a getter to a broader class. These cases test different ways an unproved helper can enter a match.

## Audit population

The main comparison uses `352a9c35`. The first group had no wrong instructions according to the comparison tool.
The second group needed instruction work before the final frame edit. The labels judge only that last step in the second group.

| Group | Evidenced | Unproven | Padding | Invented helper | Total |
|---|---:|---:|---:|---:|---:|
| Stack only | 225 | 603 | 118 | 84 | 1,030 |
| Code then stack | 30 | 144 | 23 | 32 | 229 |
| Total | 255 | 747 | 141 | 116 | 1,259 |

The audit covers 255 source units and 1,053 jobs. It groups edits by the worst required label, from 4 down to 1.
A missing map entry alone cannot establish that a helper was fabricated. The records separately describe evidence outside the stack.
The lead changed 12 original labels. The audit flags 184 matches as uncertain.
A fresh Opus reader agreed with the first reader on four of four random cases per label.
This small stratified sample measures agreement on labels only. It cannot establish correctness.

The Agent preview uses the same prompt functions as the engine. Verify the displayed text after an authorized merge and dashboard release.
