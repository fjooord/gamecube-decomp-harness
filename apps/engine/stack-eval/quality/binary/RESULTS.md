# Opus missed the 90% target on both tests

Keep the [v2 prompt](../../binary.ts) for offline advice. It reached 96.3% in development, 86.1% in the primary test and 82.4% in confirmation. It rejected too many useful edits to recommend automatic use. No code was published through this evaluation.

The main tradeoff was fewer false approvals at the cost of more false rejections. On the primary test, v2 eliminated ten false approvals and lost six additional useful answers. On confirmation, it eliminated 21 false approvals and lost nine additional useful answers. The independent proposal scored lower on development and both tests.

## Opus 5.6 at low effort

| Set | Prompt | Accuracy | False approvals | Useful changes lost | Majority correct | Correct per run |
| --- | --- | --- | --- | --- | --- | --- |
| tune | base | 95/108 (88.0%) | 8/81 (9.9%) | 5/27 (18.5%) | 31/36 (86.1%) | 33, 31, 31 |
| tune | v1 | 101/108 (93.5%) | 7/81 (8.6%) | 0/27 (0.0%) | 34/36 (94.4%) | 33, 34, 34 |
| tune | v2 | 104/108 (96.3%) | 4/81 (4.9%) | 0/27 (0.0%) | 35/36 (97.2%) | 35, 34, 35 |
| tune | v3 | 97/108 (89.8%) | 3/81 (3.7%) | 8/27 (29.6%) | 32/36 (88.9%) | 32, 33, 32 |
| held | base | 120/144 (83.3%) | 10/84 (11.9%) | 14/60 (23.3%) | 40/48 (83.3%) | 39, 40, 41 |
| held | v2 | 124/144 (86.1%) | 0/84 (0.0%) | 20/60 (33.3%) | 41/48 (85.4%) | 41, 41, 42 |
| held | v3 | 106/144 (73.6%) | 0/84 (0.0%) | 38/60 (63.3%) | 36/48 (75.0%) | 36, 34, 36 |
| confirm | base | 72/102 (70.6%) | 22/72 (30.6%) | 8/30 (26.7%) | 24/34 (70.6%) | 24, 24, 24 |
| confirm | v2 | 84/102 (82.4%) | 1/72 (1.4%) | 17/30 (56.7%) | 28/34 (82.4%) | 29, 28, 27 |
| confirm | v3 | 82/102 (80.4%) | 1/72 (1.4%) | 19/30 (63.3%) | 27/34 (79.4%) | 27, 28, 27 |

Accuracy counts individual answers. False approvals count mistakes among expected rejections. Useful changes lost counts mistakes among expected approvals. Majority counts patches. The selected answer varied across runs on one tuning patch, one primary patch and two confirmation patches. The [saved results](scores.json) include each answer and the hashes for each comparison.

## What the council decided

The old quality rubric allowed a third answer when readers disagreed or lacked evidence. This experiment removes that option. A reader returns a boolean and a reason. Nobody can publish code through the replay.

Astra 6.3, Fable 5.2 and Gemini Neon independently judged the actual PR edits, without old verdicts. Muse returned no votes after rate limiting. Neon took its place. Among 256 decisions, 145 were unanimous and 111 split two to one. All three had to vote. They accepted 43 and rejected 213 by majority. Of the 236 formerly deferred cases, 35 became accepts and 201 became rejects. Another 20 cases had a deferred prediction against an existing binary target. Six changed from accept to reject. The other 14 stayed the same.

| Checked rewrites | Accept | Reject | Total |
| --- | ---: | ---: | ---: |
| Stack only | 211 | 392 | 603 |
| Code then stack | 28 | 116 | 144 |
| Total | 239 | 508 | 747 |

The [targets](labels.json) are provisional. No owner verdicts were present at scoring. The owner can override any decision on the [live page](https://stack-quality-498.review.lascari.dev/?view=council). The page also shows the PR diff, the actual patch sent to Opus and the three answers for each tested case.

## Method and limitations

Opus 5.6 low ran alone. The old three-way accuracy measures a different task. The baseline here gives a short binary instruction. The first candidate asks what information would be lost by reversing the change. The second asks whether each separable change still pays for itself after keeping independent improvements. These rules can recognize useful loops or a name that explains an opaque value even with one use. They include no case names.

The first tuning baseline lost one parent build to a sandbox timeout under load. We discarded the incomplete run and reran the entire baseline with the same inputs and settings. Every included case has three valid votes. V2 beat the baseline by at least nine answers and v1 by at least three for all 1,024 possible ways to settle the ten open tuning votes. We froze v2 before reading test results. Neon completed the ballots independently.

The primary test and confirmation have no overlapping files, units or jobs with each other or development. A second author saw only development data and the candidate text. We used the independent wording unchanged. The [method](README.md) specifies both comparisons. The primary test contains no loops. The tuning set contains two. The confirmation set has one loop. Opus accepted all three loops on every v2 run. This sample is too small to establish general loop accuracy.

New names intended to add context accounted for 12 of 20 primary errors. In confirmation, eight of 18 mistakes involved naming intermediate concepts. Opus could recognize the usefulness of a name yet reject the whole patch because a nearby edit added little. That distinction matters when the target credits the larger cleanup.

## Where v2 disagreed on the primary test

The primary comparison gained four correct answers over 144 attempts. The change was +2.8 percentage points. A paired bootstrap across 48 patches gave an exploratory 95% interval of −8.3 to +13.9 points. All repeats of each patch stayed together in 20,000 samples with seed 498. Repeated attempts are not independent. Zero false approvals covered 28 distinct rejected patches. That limited sample cannot establish a zero error rate.

| Case | Why v2 missed the expected accept | Wrong runs |
| --- | --- | ---: |
| [0593](https://stack-quality-498.review.lascari.dev/?case=0593) | Opus saw a generic integer. The PR uses a typed rumble setting. This is a patch mismatch. | 3 |
| [0070](https://stack-quality-498.review.lascari.dev/?case=0070) | The council credited removing a temporary. Opus also charged for two getter swaps. The replay parent already has the nerve accessor. | 2 |
| [1069](https://stack-quality-498.review.lascari.dev/?case=1069) | Opus treated a name for air damage as a redundant conversion. | 3 |
| [1243](https://stack-quality-498.review.lascari.dev/?case=1243) | The stage argument matches a nearby handler but echoes a getter. | 3 |
| [0024](https://stack-quality-498.review.lascari.dev/?case=0024) | Opus rejected a redundant speed alias beside a clearer initializer. | 3 |
| [0900](https://stack-quality-498.review.lascari.dev/?case=0900) | The name identifies an opaque radius field. Opus discounted that gain and objected to five getter substitutions. | 3 |
| [0626](https://stack-quality-498.review.lascari.dev/?case=0626) | The majority credited callback reuse. The measured frame edit expanded a decrement into a getter and setter. | 3 |

These judgments compare a checked historical patch with a reference drawn from final PR text. They measure agreement with provisional labels. Several disagreements involve which edits count. All stayed in the denominator. The tuning misses were [0857](https://stack-quality-498.review.lascari.dev/?case=0857), a name suggesting height for a scale, and [1049](https://stack-quality-498.review.lascari.dev/?case=1049), a local that separates a pop from a setter call.

## Confirmation errors

Confirmation gained 11.8 percentage points. The same bootstrap procedure gave an interval of −6.9 to +30.4 points. The original two confirmation runs had six cleanup timeouts. We discarded both runs and ran all three prompts at 12 concurrent cases each. All 306 scored confirmation attempts completed. Only one of the 34 patches tested a loop.

| Case | Expected | Wrong runs | Decisive difference |
| --- | --- | ---: | --- |
| [0287](https://stack-quality-498.review.lascari.dev/?case=0287) | accept | 3 | A scale reference serves nine reads. The same patch changes a header type. The evidence for that type is disputed. |
| [1055](https://stack-quality-498.review.lascari.dev/?case=1055) | accept | 3 | The direct return removes a temporary but adds a getter. The replay parent already contains part of the broader PR cleanup. |
| [0224](https://stack-quality-498.review.lascari.dev/?case=0224) | accept | 3 | Opus vetoed a nested condition. The removal test shows that the condition was optional. The required reference avoided a vector copy. |
| [0460](https://stack-quality-498.review.lascari.dev/?case=0460) | reject | 1 | The majority rejected a redundant interval alias. Opus treated the method body as separate instruction work. No removal test isolates that alias. |
| [1232](https://stack-quality-498.review.lascari.dev/?case=1232) | accept | 3 | The name stageIndex distinguishes the zero-based index from the one-based stage. Opus thought the subtraction already made this clear. |
| [0978](https://stack-quality-498.review.lascari.dev/?case=0978) | accept | 2 | The local identifies a switch behind an opaque field. Two runs found the expression clear enough without a name. |
| [1236](https://stack-quality-498.review.lascari.dev/?case=1236) | accept | 3 | Saving the earlier track avoids repeating a constant. Opus preferred the original explicit assignments. |

An independent diagnostic pass checked every case with a wrong answer. The labels and scores stayed fixed. The lone v2 false approval on confirmation, case 0460, exposes a scope disagreement. Its score counts as a miss. It does not establish that a required padding edit passed.

## Recommendation

Retain the evidence requirement for unattended matching. A majority of three independent readings blocked every expected rejection on both tests, but still lost seven of 20 useful primary patches and six of ten useful confirmation patches. Voting alone cannot resolve the scope issue.

For the next benchmark, have maintainers label the actual parent patch and mark which edits are necessary before any run. In particular, distinguish whether a useful rewrite outweighs a separable weak edit. Preserve the two published tests as historical results. More tuning needs new independent files.
