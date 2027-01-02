# Keep the v2 reviewer at Low

The [combined wording](v6.ts.txt) crossed 90% in development at both efforts. It also doubled wrong approvals. The original [v2](v2.ts.txt) remains the default for source advice. No candidate met the accuracy and safety requirements for replacement.

Across the 137 test patches, v6 Low made 27 fewer wrong rejections than v2 but added 62 wrong approvals. Medium lost the same number of useful answers as Low and added four more wrong approvals.

We froze the wording and effort comparison before reading the new test results. Medium had one more correct development answer than Low with the same number of wrong approvals. We measured both to show whether extra reasoning changes the tradeoff. We made no further prompt changes after reading the tests.

[Review the new Low misses](https://stack-quality-498.review.lascari.dev/?view=newmiss) · [All Low test misses](https://stack-quality-498.review.lascari.dev/?view=testmiss) · [Medium misses](https://stack-quality-498.review.lascari.dev/?view=medium) · [Protocol](README.md#follow-up-on-false-rejections) · [Recorded votes](followup.json)

## Test results

Each row counts three runs per patch. Wrong accepts use expected rejections as the denominator. Wrong rejects use expected accepts. The final two columns count patches. A split means the three answers differed.

| Set | Opus 5.6 | Accuracy | Wrong accepts | Wrong rejects | Correct per run | Majority correct | Split votes |
|---|---|---:|---:|---:|---:|---:|---:|
| New | v2 Low | 153/165 (92.7%) | 2/126 | 10/39 | 52 / 50 / 51 | 51/55 | 2 |
| New | v6 Low | 117/165 (70.9%) | 45/126 | 3/39 | 39 / 38 / 40 | 39/55 | 2 |
| New | v6 Medium | 115/165 (69.7%) | 47/126 | 3/39 | 39 / 37 / 39 | 38/55 | 3 |
| Prior | v2 Low | 124/144 (86.1%) | 0/84 | 20/60 | 41 / 41 / 42 | 41/48 | 1 |
| Prior | v6 Low | 120/144 (83.3%) | 10/84 | 14/60 | 39 / 40 / 41 | 40/48 | 4 |
| Prior | v6 Medium | 121/144 (84.0%) | 9/84 | 14/60 | 41 / 41 / 39 | 40/48 | 5 |
| Confirm | v2 Low | 84/102 (82.4%) | 1/72 | 17/30 | 29 / 28 / 27 | 28/34 | 2 |
| Confirm | v6 Low | 89/102 (87.3%) | 10/72 | 3/30 | 30 / 30 / 29 | 30/34 | 1 |
| Confirm | v6 Medium | 86/102 (84.3%) | 13/72 | 3/30 | 28 / 30 / 28 | 29/34 | 3 |
| All tests | v2 Low | 361/411 (87.8%) | 3/282 | 47/129 | 122 / 119 / 120 | 120/137 | 5 |
| All tests | v6 Low | 326/411 (79.3%) | 65/282 | 20/129 | 108 / 108 / 110 | 109/137 | 7 |
| All tests | v6 Medium | 322/411 (78.3%) | 69/282 | 20/129 | 108 / 108 / 106 | 107/137 | 11 |

## Development

| Set | Opus 5.6 | Accuracy | Wrong accepts | Wrong rejects | Correct per run | Majority correct | Split votes |
|---|---|---:|---:|---:|---:|---:|---:|
| Combined | v2 Low | 172/192 (89.6%) | 6/117 | 14/75 | 58 / 56 / 58 | 57/64 | 3 |
| Combined | v4 Low | 163/192 (84.9%) | 15/117 | 14/75 | 54 / 55 / 54 | 54/64 | 5 |
| Combined | v5 Low | 168/192 (87.5%) | 9/117 | 15/75 | 56 / 56 / 56 | 56/64 | 2 |
| Combined | v6 Low | 174/192 (90.6%) | 12/117 | 6/75 | 58 / 58 / 58 | 58/64 | 4 |
| Combined | v6 Medium | 175/192 (91.1%) | 12/117 | 5/75 | 57 / 60 / 58 | 58/64 | 3 |

## What the prompt changed

The original prompt asks whether each new step earns its place. [Neon's proposal](v5.ts.txt) asks the reader to mentally keep separate cleanups and check what remains. It gives credit to a coherent operation and checks whether a side effect creates an actual ordering problem. The [first alternative](v4.ts.txt) asks the reader to substitute the initializer and trace the value to its consumers.

The [combined version](v6.ts.txt) gives more credit for separating object selection from an update. That distinction helped on the development set. For example, [0385](https://stack-quality-498.review.lascari.dev/?case=0385) pulls a parameter downcast out of velocity arithmetic. Low went from rejecting all three times to accepting all three. It also recovered [1059](https://stack-quality-498.review.lascari.dev/?case=1059), a material selection before a series of matrix calls.

The same wording went too far on the new test. In [0521](https://stack-quality-498.review.lascari.dev/?case=0521), a manager downcast feeds one field lookup. In [0472](https://stack-quality-498.review.lascari.dev/?case=0472), the selected joint receives one callback. The reader credited the separation itself in all six Low answers. These examples use different files and identifiers from development. The contrast between 0385 and 0521 also exposes a fine distinction in the labels.

Aliases accounted for 30 of the 45 wrong Low approvals on the new test. Across all forms, 18 wrong approvals disagreed with unanimous council votes, 13 with split votes and 14 with other checked labels. Wrong approvals spanned 16 patches in seven units.

In [0160](https://stack-quality-498.review.lascari.dev/?case=0160) and [0161](https://stack-quality-498.review.lascari.dev/?case=0161), the targets penalize a shared declaration change despite a useful local cleanup. The declaration block is absent from the replay for 0160 but present in 0161. Only 0161 can test that objection.

## What the independent checks found

Reviewers inspected all 290 disagreements in the 1,839 new answers, covering 114 patch and prompt combinations. They checked the historical diffs, removal results, model responses and reference decisions. These checks identify possible causes. They do not change the reference vote.

- **Reader error.** In [0528](https://stack-quality-498.review.lascari.dev/?case=0528), a new joint number immediately feeds a lookup. It repeats the existing getter. In [0172](https://stack-quality-498.review.lascari.dev/?case=0172), a useful vector rewrite distracted the reader from moving an uninitialized matrix away from its first use.
- **Reference scope.** In [0167](https://stack-quality-498.review.lascari.dev/?case=0167), the reference rejects a temporary missing from the actual patch. In [0460](https://stack-quality-498.review.lascari.dev/?case=0460), the objection concerns an instruction change outside the caller's frame repair.
- **Disputed value.** In [0472](https://stack-quality-498.review.lascari.dev/?case=0472), both independent checks credited the named joint despite a unanimous council rejection. Reviewers also disagreed about [0521](https://stack-quality-498.review.lascari.dev/?case=0521). The aggregate counts agreement with the frozen labels. It cannot establish how many incorrect approvals would introduce a behavior bug.

## Evidence limits

The criterion is agreement with a frozen source-quality decision. A mismatch can be a reader error, a difference in scope, or a disputed reference. For example, the replay patch in [0593](https://stack-quality-498.review.lascari.dev/?case=0593) supplies a plain integer where the final PR uses an explicit type. In [0173](https://stack-quality-498.review.lascari.dev/?case=0173), the changed vector component is unused by the rotation calculation. The rotation function uses X and Z. The value of the additional copy remains disputed. All cases stay in the count.

The 201 jobs comprise 64 development patches and 137 test patches. Of these 201, 78 have council targets and 123 have other checked targets. No owner decisions were recorded. The outcomes on the original sets of 48 and 34 patches had already been discussed. The 55 new test patches had no prior replay. Their 12 source units did appear in earlier notes. Three units contribute 26 patches. The aggregate weights every answer equally, so it does not estimate the rate across the entire PR.

The three answers per patch are fresh sessions and can agree on the same error. A majority is descriptive. On the new test, a Low majority still accepted 15 of 42 expected rejections. The v2 majority accepted one. Three repeats do not create three independent examples. All scores use the same archived inputs, historical parents, facts, compiler image, inspection budget and seven read-only tools. The reader received no reference decision, previous verdict or separate final PR diff. The score uses one boolean per valid answer. The standalone reader cannot publish code.

Three initial test runs hit sandbox cleanup timeouts. We discarded the full Low and Medium confirmation runs and the Medium run on the new test. We reran them from the start with less overlap between runs. The per-run settings stayed fixed. No incomplete run contributes a vote.

The new Low result fell 21.8 percentage points on the new test. An exploratory 95% paired bootstrap interval runs from −35.4 to −5.0 points. Resample the 12 units with replacement 10,000 times using Python's Random with seed 4980401. Use units in manifest order of first appearance. Keep all jobs and three repeats together within each unit. Calculate each difference over the sampled answers. Use sorted draws 250 and 9,750.

## Recommendation

Keep v2 for offline advice. Keep the separate evidence requirement for unattended matching. The active reviewer and dashboard preview stay unchanged. The candidates are archived for reproducible testing.

Before a further prompt comparison, distinguish the value of the exact change from the broader PR. Record the reason for each separable edit against its real parent. Include contrasting examples of naming a derived value, separating an operation and merely moving a lookup. Use new units for a fresh test. These results are now known.

## Disagreements across the three tests

Each row counts incorrect answers out of three for one patch. These 46 links cover every test patch where any prompt disagreed at least once. The case page also shows the historical input patch.

| Set | Case | Target | v2 wrong | Low wrong | Medium wrong | What changed |
|---|---|---|---:|---:|---:|---|
| New | [0528](https://stack-quality-498.review.lascari.dev/?case=0528) | reject | 0 | 3 | 3 | The joint number is extracted from a cast and then immediately passed on. Its name repeats the existing getter. |
| New | [0183](https://stack-quality-498.review.lascari.dev/?case=0183) | reject | 0 | 3 | 3 | A joint matrix lookup leaves the call and becomes a one-use argument. The name identifies the matrix but adds no joint role. |
| New | [0462](https://stack-quality-498.review.lascari.dev/?case=0462) | reject | 0 | 3 | 3 | The temporary separates a cast and joint lookup. It repeats the existing getter and only feeds the next operation. |
| New | [0157](https://stack-quality-498.review.lascari.dev/?case=0157) | reject | 0 | 3 | 3 | The parent already contains the matrix cast cited by the council. A shared beak binding and loops replace repeated operations. |
| New | [0472](https://stack-quality-498.review.lascari.dev/?case=0472) | reject | 0 | 3 | 3 | The joint receives one callback. The council rejected the one-use binding. Independent reviewers credited the separation from the long lookup. |
| New | [0465](https://stack-quality-498.review.lascari.dev/?case=0465) | reject | 0 | 3 | 3 | Two one-use bindings separate image and model lookup. The issue is whether that separation adds useful context. |
| New | [0172](https://stack-quality-498.review.lascari.dev/?case=0172) | reject | 0 | 3 | 2 | A vector groups the scale values. The required changes also move an uninitialized matrix away from its first use. |
| New | [0536](https://stack-quality-498.review.lascari.dev/?case=0536) | reject | 0 | 0 | 1 | The parent already computes velocity by component. The patch names speed and adds an intermediate vector and a separate Y temporary. |
| New | [0161](https://stack-quality-498.review.lascari.dev/?case=0161) | reject | 0 | 3 | 3 | Naming the attack index helps. A shared function adds declarations before initialization. The label counts both edits. |
| New | [0463](https://stack-quality-498.review.lascari.dev/?case=0463) | reject | 0 | 2 | 2 | The label credits naming the jump angle but penalizes a separate change from an accessor to a raw flag mask. |
| New | [0787](https://stack-quality-498.review.lascari.dev/?case=0787) | accept | 1 | 0 | 0 | The required change constructs the vector directly. The accessor edits are optional. Some benefits in the PR notes already exist in the parent. |
| New | [0534](https://stack-quality-498.review.lascari.dev/?case=0534) | reject | 0 | 1 | 3 | The label questions the name scaleY because one operand is called velocity. The consumer uses the product to scale a height difference. |
| New | [0307](https://stack-quality-498.review.lascari.dev/?case=0307) | accept | 3 | 0 | 0 | A helper replaces two initialization calls. Another change expands setDefaultNext into a getter and a setter. The target credits the first change. |
| New | [0167](https://stack-quality-498.review.lascari.dev/?case=0167) | reject | 0 | 3 | 3 | The target cites a matrix copy outside this patch. The actual initialization uses a single color assignment. |
| New | [0298](https://stack-quality-498.review.lascari.dev/?case=0298) | reject | 0 | 3 | 3 | An accessor clarifies the damage update. A separate one-use binding copies the console pointer. |
| New | [0184](https://stack-quality-498.review.lascari.dev/?case=0184) | reject | 0 | 3 | 3 | The new matrix temporary has one use in the next call. Removing the lookup from the argument list makes the line shorter. |
| New | [0521](https://stack-quality-498.review.lascari.dev/?case=0521) | reject | 0 | 3 | 3 | A typed manager local moves a downcast out of the field read. The split vote concerns whether this makes the read clearer. |
| New | [0160](https://stack-quality-498.review.lascari.dev/?case=0160) | reject | 0 | 3 | 3 | The reference rejects declarations in another function. Those lines are absent from this replay. This patch reuses the holder and names states. |
| New | [0451](https://stack-quality-498.review.lascari.dev/?case=0451) | accept | 3 | 3 | 3 | The label credits length() and the shared speed limit. A separate local repeats the launch speed getter. |
| New | [0173](https://stack-quality-498.review.lascari.dev/?case=0173) | reject | 2 | 3 | 3 | The new headAxis includes Y. Its consumer reads only X and Z. The remaining question is whether copying headPos helps more than subtracting the three components directly. |
| New | [0299](https://stack-quality-498.review.lascari.dev/?case=0299) | accept | 3 | 0 | 0 | The local speed identifies one of three float arguments. The two factors already describe speed and its multiplier. |
| Prior | [0593](https://stack-quality-498.review.lascari.dev/?case=0593) | accept | 3 | 3 | 3 | The replay names a plain int value. The final PR uses an explicit RumbleType. The label credits the typed version. This difference limits what the score can tell us. |
| Prior | [0741](https://stack-quality-498.review.lascari.dev/?case=0741) | reject | 0 | 1 | 0 | The local nextZ holds z + 1 outside an inner loop. It can share a row index, although x + 1 stays inline. |
| Prior | [0031](https://stack-quality-498.review.lascari.dev/?case=0031) | reject | 0 | 3 | 2 | The patch names two indices but also replaces a position accessor with a direct global read. Those edits have different benefits. |
| Prior | [0070](https://stack-quality-498.review.lascari.dev/?case=0070) | accept | 2 | 0 | 0 | The replay parent already has the nerve accessor. Removing a temporary shortens the comparison. Two other required edits replace direct member reads with getters. |
| Prior | [0754](https://stack-quality-498.review.lascari.dev/?case=0754) | reject | 0 | 2 | 1 | The local sine separates a calculation from the position update. It has one use and repeats the function name. |
| Prior | [1069](https://stack-quality-498.review.lascari.dev/?case=1069) | accept | 3 | 3 | 3 | The dispute is whether airDamage explains why an hp argument reduces the air meter. The original assignment already names the meter. |
| Prior | [1243](https://stack-quality-498.review.lascari.dev/?case=1243) | accept | 3 | 2 | 2 | The local stage puts two arguments side by side and matches a nearby handler. The original getter also says getStage. |
| Prior | [0024](https://stack-quality-498.review.lascari.dev/?case=0024) | accept | 3 | 3 | 3 | The initialization is clearer. The additional rotateSpeed local repeats a getter. The council and Opus weigh those two edits differently. |
| Prior | [0900](https://stack-quality-498.review.lascari.dev/?case=0900) | accept | 3 | 0 | 0 | The name radius identifies an opaque field before scaling it. Opus also weighed the five changes from direct access to getters. |
| Prior | [0749](https://stack-quality-498.review.lascari.dev/?case=0749) | reject | 0 | 3 | 3 | The actual patch deletes a helper. It also replaces a typed object selection with a five-line image access chain. |
| Prior | [0552](https://stack-quality-498.review.lascari.dev/?case=0552) | reject | 0 | 1 | 2 | A parameter accessor removes a cast in one place. Another change inlines a cast where a typed parameter local previously helped. |
| Prior | [0626](https://stack-quality-498.review.lascari.dev/?case=0626) | accept | 3 | 3 | 3 | The council credited a reusable callback. The measured frame edit also replaces one decrement call with a getter, subtraction and setter. |
| Prior | [0813](https://stack-quality-498.review.lascari.dev/?case=0813) | reject | 0 | 0 | 1 | Removing a named object leaves two calls to getObj(i). |
| Confirm | [0655](https://stack-quality-498.review.lascari.dev/?case=0655) | reject | 0 | 0 | 1 | Several conditions gain explicit comparisons. The disputed change extracts a texture resource for one use. |
| Confirm | [0287](https://stack-quality-498.review.lascari.dev/?case=0287) | accept | 3 | 0 | 0 | A scale reference serves nine reads. The same patch changes a header type. The evidence for that type is disputed. |
| Confirm | [1055](https://stack-quality-498.review.lascari.dev/?case=1055) | accept | 3 | 0 | 0 | The direct return removes a temporary but adds a getter. The replay parent already contains part of the broader PR cleanup. |
| Confirm | [0224](https://stack-quality-498.review.lascari.dev/?case=0224) | accept | 3 | 0 | 0 | The nested condition is optional according to the removal test. The required reference avoids a vector copy. |
| Confirm | [1238](https://stack-quality-498.review.lascari.dev/?case=1238) | reject | 0 | 3 | 3 | One reference names the current area but removes the separate stage name. |
| Confirm | [0460](https://stack-quality-498.review.lascari.dev/?case=0460) | reject | 1 | 3 | 3 | The reference rejects interval in the rebirth method. Removal changes instructions there. The frame test concerns the caller that delegates to rebirth. |
| Confirm | [0866](https://stack-quality-498.review.lascari.dev/?case=0866) | reject | 0 | 3 | 3 | A random term is named offset. The name omits the timer unit and the term has a single use. |
| Confirm | [1232](https://stack-quality-498.review.lascari.dev/?case=1232) | accept | 3 | 0 | 0 | The name stageIndex distinguishes the zero-based index from the one-based stage. The subtraction also conveys that conversion. |
| Confirm | [0978](https://stack-quality-498.review.lascari.dev/?case=0978) | accept | 2 | 0 | 0 | The name identifies a switch behind an opaque field. Its only use is a check in the next line. |
| Confirm | [1180](https://stack-quality-498.review.lascari.dev/?case=1180) | reject | 0 | 0 | 2 | One water pointer serves two reads. Another only feeds getEntryRadius once. The raw fields cited by one voter were inherited. |
| Confirm | [1189](https://stack-quality-498.review.lascari.dev/?case=1189) | reject | 0 | 1 | 1 | A position is declared well before the call that fills it. The scope of the drawing data also increases. |
| Confirm | [1236](https://stack-quality-498.review.lascari.dev/?case=1236) | accept | 3 | 3 | 3 | A saved track value avoids repeating a constant. The earlier assignments express the same sequence directly. |
