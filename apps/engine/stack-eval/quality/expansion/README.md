# Does the source review transfer?

This test compares the advisory reviewer at `43cbfaf75` with a change to its general decision rules. It leaves unattended review alone. The primary test is the new held split. The previous 24 examples are regression checks. They cannot count as new evidence of transfer.

## Design fixed before scoring

- Add 48 cases, each from a different unit, file and job, outside the original 24. Use 12 for development and reserve 36 for testing. Each split has equal counts of accept, review and reject. Include both initially stack-only repairs and the last stack step after code repairs.
- Draw from archived, replayable cases with checked PR labels. Select deliberately for contrast, including single-use and reused values, short loops, thresholds, copies, arithmetic, mixed changes and interface decisions. This sample cannot estimate the frequency of good rewrites in the PR.
- Give neither reader the labels, the later PR, the contrasts or earlier decisions. Replay the historical patch against its own parent. Use the same facts, source access, model settings, CLI versions and three independent repetitions per arm. The harness records hashes. Inference has no approval or publication path.
- Freeze both the case labels and wording before scoring the new test split. A separate blind review of the patches measures uncertainty in the provisional labels. Report the full set even on disagreement. Do not select labels from reviewer output.
- Score exact agreement with the three possible decisions for each repetition. Report each reader and their joint decision. A disagreement or an engine hold goes to review. Count a direct accept/reject reversal separately from a referral. For a case summary use the majority decision, with a three-way tie sent to review. Count each case once and report how many vary.
- A contrast passes only when both decisions are correct in the same repetition. The last contrast crosses into the earlier regression set. Report it separately. Combining repeated observations of the same patch does not increase the number of independent cases.

The primary comparison uses strict three-way accuracy. Check the rate of good edits retained and bad edits accepted separately. A gain that sacrifices either needs explicit review. Do not treat agreement on these cases as proof about all projects or as human approval.
