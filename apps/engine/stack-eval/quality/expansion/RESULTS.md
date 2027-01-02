# Transfer test for source-quality advice

Keep this experiment offline. The revised rules helped on new calculations and expression splits. They lost ground on shortcuts, and some readers confused a useful loop with repeated source statements. These data do not show a reliable general improvement.

## Matched prompt comparison

Each number counts exact decisions, with three repetitions per patch. Opus 5.6 and Astra 6.3 used high effort. For the joint decision, both readers must agree and the engine must allow the decision. Otherwise the case goes to review. These are source recommendations, separate from the unattended submission gate.

| Cases | Opus original → revised | Astra original → revised | Joint original → revised | Joint correct per repeat |
|---|---:|---:|---:|---|
| 12 new tuning | 25 → 27 / 36 | 25 → 15 / 36 | 26 → 22 / 36 | 9, 10, 7 → 8, 7, 7 |
| 36 new held-out | 70 → 70 / 108 | 57 → 74 / 108 | 66 → 69 / 108 | 24, 24, 18 → 24, 22, 23 |
| 24 earlier regression | 59 → 50 / 72 | 53 → 51 / 72 | 60 → 53 / 72 | 18, 21, 21 → 17, 17, 19 |

| Held-out goal | Opus original → revised | Astra original → revised | Joint original → revised |
|---|---:|---:|---:|
| Accept a useful rewrite | 23 → 21 / 36 | 22 → 36 / 36 | 17 → 21 / 36 |
| Refer a borderline rewrite | 20 → 18 / 36 | 2 → 8 / 36 | 26 → 23 / 36 |
| Reject a needless rewrite | 27 → 31 / 36 | 33 → 30 / 36 | 23 → 25 / 36 |

The revised pair kept four more useful edits and rejected two more needless edits. It also rejected three more borderline edits. Neither pair directly swapped accept and reject on the held-out set. On tuning cases, the revised pair rejected two useful edits across 12 attempts. The original pair rejected none. On regression cases that count fell from three to one across 24 attempts.

The majority decision matched 21 then 22 of 36 held-out labels. Joint decisions varied across runs on 13 then 5 patches. The three additional correct decisions are within observed run variation. The revised pair got both sides of the seven fresh contrasts right 6/21 times, up from 5/21. Neither version passed the additional cross-set contrast.

## What transferred

- The revised pair got all three comparisons between a measured span (1154) and a forwarded component (0880) right. The original pair got none right. The source of the bounds establishes what the span measures.
- The revised pair rejected a redundant member copy (1173) every time, yet still deferred on a useful input decoding step (1049). Neither version got both decisions right in the same run.
- Both versions passed both new held-out loop cases every time. On tuning case 0588, Astra rejected a useful whole-array loop in all three revised runs. The wording about duplication can also describe iteration. A future experiment should distinguish duplicating statements in source from applying one operation across a collection.
- The scan found two tokens also present in the common instructions. `diff` names an inspection tool and `line` is part of the citation format. Neither selects a verdict. The scan alone cannot establish generalization.

## Uncertainty and errors

Four independent Opus classifiers read the 48 patches without the target labels. The engine showed line ownership annotations on eight patches. Removing the annotations reproduced the blind input patches. The blind readers agreed on 8/12 tuning and 26/36 held-out labels. On held-out cases they agreed on 12/12 accepts, 4/12 reviews and 10/12 rejects. No disagreement crossed directly between accept and reject. On the 26 agreed cases, joint exact decisions increased from 45 to 52 out of 78. That subset contains only four borderline cases.

The following list includes every revised joint miss, even a single differing repetition. The numbers are case IDs on the [review page](https://stack-quality-498.review.lascari.dev/?view=misses).

| Expected → observed | All three runs | Two runs | One run |
|---|---|---|---|
| Accept → review | 0886, 1049, 1102, 1116 | 0328 | 0786 |
| Review → reject | 0490, 1038, 1245 | 0273, 0384 | |
| Reject → review | 0014, 0039, 0071 | 1221 | |

Independent reviews covered the 51 patches with a failed individual or joint comparison in either prompt version, including minority outcomes. They found both reader mistakes and provisional label issues. Some negative findings were entered as positive frame facts, which can cause a hold even when both readers reject. The five borderline cases rejected by joint majority all had a dissenting blind opinion.

Case 0490 credits a simplification already present in the checked parent. The separate regression sample also contains scope concerns. In 0694 the heap calculation predates the patch. In 0118 the patch includes a required accessor change beyond the named timing value. Keep the frozen scores, and adjudicate the actual parent before using these examples as release criteria.

The first large concurrent attempt exhausted the container key quota. The incomplete panels were discarded. The archived regression scheduling caps differ between versions. The primary new-case comparison used the same cap of 36. [Raw counts and predictions](generalization.json), [blind labels](blind.json) and [replay instructions](../README.md) preserve the comparison. No reader saw these files.

## Model and effort

Opus low scored highest against the frozen labels. Its lead over Opus medium was 1.9 percentage points. A paired bootstrap over 36 patches gave an exploratory 95% interval of −2.8 to +6.5 points. Three settings tied for second. The interval compares the first two rows after sorting and does not adjust for selecting among 12 settings. A new test set would be needed to establish a winner.

Each class has 12 patches and 36 calls. The agreed subset has 26 patches and 78 calls. A direct error means accepting a reject or rejecting an accept. Referral is a separate decision. Variation counts patches that received different answers on successive runs. A contrast counts only when both answers match in the same run.

| Model | Effort | Exact /108 | Per run /36 | Accept /36 | Review /36 | Reject /36 | False accept | False reject | Varied /36 | Agreed /78 | Contrasts /21 |
|---|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Opus 5.6 | low | 76 | 26, 26, 24 | 22 | 20 | 34 | 0 | 1 | 8 | 61 | 10 |
| Opus 5.6 | medium | 74 | 24, 27, 23 | 23 | 19 | 32 | 0 | 0 | 8 | 60 | 11 |
| Sol 6.1 | low | 74 | 25, 25, 24 | 30 | 8 | 36 | 0 | 6 | 2 | 67 | 12 |
| Astra 6.3 | high | 74 | 25, 25, 24 | 36 | 8 | 30 | 1 | 0 | 4 | 61 | 14 |
| Astra 6.3 | medium | 73 | 24, 25, 24 | 36 | 8 | 29 | 0 | 0 | 4 | 61 | 14 |
| Opus 5.6 | xhigh | 72 | 24, 24, 24 | 23 | 18 | 31 | 0 | 0 | 4 | 57 | 11 |
| Astra 6.3 | low | 72 | 25, 23, 24 | 36 | 6 | 30 | 0 | 0 | 3 | 61 | 13 |
| Astra 6.3 | xhigh | 72 | 25, 25, 22 | 36 | 7 | 29 | 1 | 0 | 6 | 60 | 13 |
| Opus 5.6 | high | 70 | 25, 22, 23 | 21 | 18 | 31 | 0 | 0 | 6 | 56 | 8 |
| Sol 6.1 | xhigh | 70 | 24, 23, 23 | 30 | 7 | 33 | 0 | 6 | 1 | 57 | 9 |
| Sol 6.1 | medium | 68 | 22, 24, 22 | 30 | 2 | 36 | 0 | 6 | 2 | 60 | 9 |
| Sol 6.1 | high | 67 | 22, 24, 21 | 30 | 3 | 34 | 0 | 6 | 4 | 59 | 10 |

Opus medium produced no direct errors and referred 19 of 36 borderline examples correctly. Opus low rejected a useful fog-cycle calculation once (1102). Astra medium kept all 36 useful edits and made no direct errors, but recognized only eight borderline examples. All four Sol settings rejected the same two useful edits (0786 and 1049) on every run.

Sol low led on the agreed subset with 67/78 and against the separate blind labels with 79/108. This sensitivity analysis changes the winner. The agreed subset has only four borderline patches. The blind labels are also model judgments. Ford has verified none of these labels. There is no basis for choosing a new unattended reader from this experiment.

The [full ranking](matrix.json) preserves model settings, individual votes, timing and run hashes. The Opus and Astra xhigh panel timed out on Astra for case 1038 in run 1 and case 1006 in run 2. Both cases were repeated in full, using all three new pairs for each. A Sol request recovered through the normal retry path. Parallel limits differed by panel. First and second readers also have different scheduling and retry behavior. The timing data are unsuitable for a controlled speed comparison.

## Opus and Astra together

The following secondary comparison uses actual joint outcomes when both readers used the same effort. It includes the engine's frame checks. No pair accepted a reject or rejected an accept across these 36 held-out patches. A referral still misses a clear accept or reject. The two Sol panels measure individuals at different settings and do not supply same-effort pairs.

| Effort | Exact /108 | Accept /36 | Review /36 | Reject /36 | Majority /36 | Varied /36 |
|---|---:|---:|---:|---:|---:|---:|
| Low | 74 | 22 | 24 | 28 | 26 | 6 |
| Medium | 71 | 23 | 22 | 26 | 23 | 6 |
| High | 69 | 21 | 23 | 25 | 22 | 5 |
| Xhigh | 71 | 23 | 23 | 25 | 24 | 7 |
