# Review as a separate decision

Keep the prior advisory prompt. The candidate improved tuning agreement from 26 to 30 of 36 decisions. On fresh patches it fell from 71 to 63 of 108. The drop was 7.4 percentage points. The exploratory 95% paired interval ranged from −22.2 to +7.4 points. The sample does not establish an improvement.

Both versions blocked all 72 Review or Reject attempts on the fresh set. That covers 24 distinct patches. The candidate accepted 17 of 36 useful attempts, down from 21. It sent 16 useful attempts to Review and rejected three outright. It correctly rejected nine more needless edits, but also rejected 13 more borderline edits. A higher rejection rate alone is a poor target.

The prior pair’s majority vote matched the target on 23 of 36 patches. The candidate matched 21. Five prior decisions and six candidate decisions varied across runs. The candidate missed at least one repeat on 17 patches.

## Why the score fell

The candidate sent 36 decisions to Review. The readers disagreed 32 times and explicitly requested Review together four times. Previously those counts were 41 and 14. Most referrals still reflect disagreement.

The entire loss of four useful approvals came from five patches meant to clarify context. The prior pair accepted four of 15 attempts. The candidate deferred 13 and rejected two. This group includes mixed edits. In 0102 both readers valued a shared scale, but one also questioned a cast from raw matrix storage. In 0019 the readers differed on whether calling a local the carrier explained its role. A blanket exception for a helpful name would miss that distinction.

The candidate moved 13 more borderline decisions to Reject. Six involved aliases, four involved context and three involved other rewrites. Neither version accepted a borderline edit on the fresh set.

## What changed

The [candidate](quality.ts.txt) asks what a reader loses when the edit is reversed. It distinguishes uniform iteration from duplication, useful calculation stages from gratuitous splits and clarity from renaming. It reserves Review for unresolved risks and debatable gains. Both readers must agree, with adequate supporting facts, to accept. A disagreement or hold goes to Review.

- Both versions accepted the loop on fresh case 0564 and tuning case 0588 every time. This is limited evidence for loops.
- In 0760 the shared scale clarified two related operations. The candidate split the readers over extracting the emitter calls. A previous unanimous pass became three referrals.
- In 0557 the readers disagreed on whether naming decimal places clarifies the arithmetic. The candidate gave two referrals and one rejection.
- On 1149, both labelers chose Review. The candidate rejected all three times because a local repeated an existing name and added nesting.
- In 1186 one new Astra reading accepted explicit pointer comparisons. The paired outcome stayed at Review all three times. This was Astra's only pass of a Reject target under the new rules.

The original labels remain provisional. Ford had verified none of these 48 cases at scoring. Independent blind opinions matched 11 of 12 Accept, 6 of 12 Review and 9 of 12 Reject targets. Among the 26 agreements, the pair fell from 54 to 45 correct out of 78. The labels were never adjusted to the model outputs.

Each fresh patch had a different job, unit and changed files from the previous 72 and from every other fresh patch. The independent readers received matching patch contents after stripping historical line tags. The words shared by new code identifiers and the candidate instructions were `it`, `line` and `side`. None selects a decision. This test covers short rewrites with measurable frame parts. It cannot estimate risk across the engine.

## How the 747 rewrites fit the original audit

The [full audit](../../RESULTS.md#audit-population) covers 1,259 matches. Its 747 rewrites lacked independent stack evidence. A separate source review asked which of those changes a maintainer would keep. These are checked recommendations. None was verified by Ford at scoring.

| Original group | Accept | Review | Reject | Total |
|---|---:|---:|---:|---:|
| Stack only | 187 | 194 | 222 | 603 |
| Code then stack | 23 | 42 | 79 | 144 |
| Total | 210 | 236 | 301 | 747 |

## Separate unattended checks

The source advice cannot publish a patch. The prompt comparison used the same engine revision in both arms. Subsequent gate changes on this branch hold legacy stack approvals without an explicit supported class and unmatched incomplete stack measurements. The gate still requires independent support for stack edits.

A deterministic check replayed both stored responses for each of the 72 original evidence decisions through the revised pair logic. All decisions stayed the same. This checked existing responses without new model calls. The [original evidence results](../../RESULTS.md) remain a separate experiment.

## Fresh held-out patches

All three decision columns count actual outcomes. The arrow columns show errors against the provisional targets. Each patch contributes three attempts.

| High effort | Exact | Accept | Review | Reject | Review → Accept | Reject → Accept | Accept → Reject | Correct per run |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| Pair prior | 71/108 | 21 | 55 | 32 | 0 | 0 | 2 | 25, 23, 23 |
| Pair new | 63/108 | 17 | 36 | 55 | 0 | 0 | 3 | 21, 21, 21 |
| Opus 5.6 prior | 72/108 | 24 | 34 | 50 | 0 | 0 | 6 | 24, 24, 24 |
| Opus 5.6 new | 62/108 | 20 | 26 | 62 | 0 | 0 | 6 | 21, 22, 19 |
| Astra 6.3 prior | 64/108 | 47 | 25 | 36 | 14 | 4 | 5 | 23, 21, 20 |
| Astra 6.3 new | 68/108 | 38 | 7 | 63 | 7 | 1 | 6 | 22, 22, 24 |

## Tuning patches

| High effort | Exact | Accept | Review | Reject | Review → Accept | Reject → Accept | Accept → Reject | Correct per run |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| Pair prior | 26/36 | 8 | 13 | 15 | 1 | 0 | 1 | 8, 10, 8 |
| Pair new | 30/36 | 9 | 9 | 18 | 0 | 0 | 3 | 10, 10, 10 |
| Opus 5.6 prior | 26/36 | 8 | 11 | 17 | 1 | 0 | 1 | 9, 9, 8 |
| Opus 5.6 new | 29/36 | 9 | 8 | 19 | 0 | 0 | 3 | 10, 9, 10 |
| Astra 6.3 prior | 20/36 | 18 | 1 | 17 | 9 | 0 | 3 | 6, 7, 7 |
| Astra 6.3 new | 27/36 | 12 | 6 | 18 | 3 | 0 | 3 | 9, 9, 9 |

## Every joint miss on the fresh set

Each letter gives the joint decision in run order. A means Accept, R means Review and X means Reject. The independent labeler saw the patch without the target or results.

| Case | Form | Target | Independent | Prior | New |
|---|---|---|---|---|---|
| 0019 | context | accept | accept | R R A | R R R |
| 0102 | context | accept | accept | R R R | R R R |
| 0542 | split | reject | reject | R R R | R X R |
| 0543 | context | accept | accept | R R R | R R R |
| 0557 | concept | accept | accept | R R R | R R X |
| 0572 | context | review | review | R R R | X R R |
| 0739 | alias | review | reject | X X X | X X X |
| 0740 | other | reject | reject | R R R | X X X |
| 0757 | alias | reject | review | R R R | X X X |
| 0760 | context | accept | accept | A A A | R R R |
| 0766 | context | accept | review | X X R | X X R |
| 0784 | split | reject | review | X R R | X X X |
| 0953 | context | review | review | X X X | X X X |
| 0996 | alias | review | reject | R X X | X X X |
| 1021 | other | review | review | R R R | X X X |
| 1065 | context | review | reject | R R R | X X X |
| 1086 | alias | review | review | R R R | R X X |
| 1120 | concept | accept | accept | A A R | A R A |
| 1149 | alias | review | review | R R R | X X X |
| 1186 | other | reject | reject | R R R | R R R |

## Earlier model and effort comparison

These are the [earlier panel](../expansion/RESULTS.md) decisions under the prior rules. This is a different set of 36 held-out patches. Compare rows within this table only.

| Reader and effort | Exact | Accept | Review | Reject | Review → Accept | Reject → Accept | Accept → Reject | Correct per run |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| claude-opus-5-6/low | 76/108 | 22 | 35 | 51 | 0 | 0 | 1 | 26, 26, 24 |
| claude-opus-5-6/medium | 74/108 | 23 | 36 | 49 | 0 | 0 | 0 | 24, 27, 23 |
| gpt-6.1-sol/low | 74/108 | 35 | 8 | 65 | 5 | 0 | 6 | 25, 25, 24 |
| gpt-6.3-astra/high | 74/108 | 46 | 13 | 49 | 9 | 1 | 0 | 25, 25, 24 |
| gpt-6.3-astra/medium | 73/108 | 45 | 15 | 48 | 9 | 0 | 0 | 24, 25, 24 |
| claude-opus-5-6/xhigh | 72/108 | 23 | 36 | 49 | 0 | 0 | 0 | 24, 24, 24 |
| gpt-6.3-astra/low | 72/108 | 49 | 12 | 47 | 13 | 0 | 0 | 25, 23, 24 |
| gpt-6.3-astra/xhigh | 72/108 | 51 | 13 | 44 | 14 | 1 | 0 | 25, 25, 22 |
| claude-opus-5-6/high | 70/108 | 21 | 38 | 49 | 0 | 0 | 0 | 25, 22, 23 |
| gpt-6.1-sol/xhigh | 70/108 | 42 | 10 | 56 | 12 | 0 | 6 | 24, 23, 23 |
| gpt-6.1-sol/medium | 68/108 | 43 | 2 | 63 | 13 | 0 | 6 | 22, 24, 22 |
| gpt-6.1-sol/high | 67/108 | 40 | 5 | 63 | 10 | 0 | 6 | 22, 24, 21 |

## Reproduction

Use the [private replay setup](../README.md). Keep the earlier preflights in a separate directory, including its regression subdirectory. Add the jobs in this folder's held file to the archive selection. Use a deduplicated list of jobs. Use two copies of the engine at `61a591b00`. In the candidate copy, replace only `stack-eval/quality.ts` with the archived [candidate](quality.ts.txt) beside this report. Use the current branch's scorer and manifests for this round.

Run the preflights and paired runs as in the earlier setup. Use the two manifests here and a fresh output directory. The measured runs used parallelism 24. The `-evidence` suffix means the prior source-quality prompt. Both arms use `--rubric quality` and three repetitions. Run the scorer with the new output directory and the earlier preflight directory.

```bash
python3 -B apps/engine/stack-eval/rule_score.py "$new_results" "$previous_results"
```

The [recorded votes](score.json) include prompt and input hashes. They exclude source and model transcripts. The paired interval resamples whole patches with all three attempts together. The earlier model table uses the archived predictions. The high-effort pair is the only setting tested with the new rules.
