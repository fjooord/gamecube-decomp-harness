# Binary source quality

The decision is whether a C++ maintainer should keep the rewrite with the score hidden. True means accept. False means reject. No abstention is a valid answer. A malformed answer fails execution and cannot count toward accuracy. This task does not authorize unattended publication.

Freeze the 747 checked targets independently of the new Opus runs. Use a blind majority of three council members for every previous deferral and every other row with a deferred displayed prediction. Preserve other checked targets and give explicit owner decisions priority. Keep vote splits visible. Never infer a target from the model under test.

Use Opus 5.6 low because it led the earlier 12-setting comparison. Run each real parent patch three times in fresh sessions. Use the previous 36-case model panel for development. Reserve 48 fresh patches for one final comparison. Before seeing council votes, select 16 from each historical class without overlapping files, units or jobs with earlier source-quality tests. Do not tune against held results. Both splits contain measured stack rewrites. No historical class or quality outcome goes to the reader.

Use exact single-response accuracy across all attempts as the primary measure. Target at least 90% on the fresh set. Also report false approvals, useful rewrites lost, accuracy by repetition, and majority accuracy by patch. Repeats are correlated. Choose the best tuning prompt by accuracy, then fewer false approvals, then simpler wording. Do not change labels in response to mistakes. The independent human verification count is separate.

## Independent confirmation

After the primary test, retain those results. Use the remaining 34 independent units for [confirmation](confirm.json). These also use the held designation inside the engine. Exclude all previously tested files, jobs and units. Allow longer patches and inputs from the early classification pilots. Shuffle candidates with seed 4980302. Take one accepted example per unit where possible, then one rejection in each remaining unit. The set has ten accepts and 24 rejects. This check samples deliberately and does not estimate the approval rate of the entire PR.

Measure the frozen baseline and v2. Have an independent Opus author write one more candidate using only development cases. Use it unchanged. Run it on development, the primary test and confirmation. Retain v2 unless the independent proposal matches or improves tuning accuracy without more tuning false approvals. Publish both outcomes. Require 90% on each separate test to claim success.

## Reproduce the comparison

Start with the [private Linux setup](../../README.md#5-running). Use a private frozen archive, the original game, the local image, and an isolated Git object database. Keep all output outside the repository. The manifests list job IDs. The separate labels file never goes to Opus. The selection excluded earlier pilots and tests by job, unit and touched paths. The fresh pool required measured frame parts and patches shorter than 4,000 characters. Sampling used seed 4980301, with one job per unit on the fresh split. Reuse the published manifests to keep that exact draw.

The replay passes the original engine input, facts, removal experiments and seven inspection tools to one fresh Opus 5.6 session at low effort. It uses the engine's conversation and inspection budget. Two synthetic holds close the disabled publishing path. They run no model and contribute no votes. A missing, malformed or failed reader response invalidates the run. The scorer checks the archived parent, tool probes, case identity, request and response records, repeats, and file separation.

Set `IMAGE` and `ARCHIVE` as in the setup. In Bash, with this branch's engine in `engine/`, prepare all three splits first.

```bash
set -euo pipefail
umask 077
mkdir -p tmp results
export TMPDIR="$PWD/tmp"
ev=engine/stack-eval
args=(--game original --objects objects.git --image "$IMAGE" --archive "$ARCHIVE" --all)
for split in tune held confirm; do
  bun "$ev/cli.ts" "${args[@]}" --cases "$ev/quality/binary/$split.json" \
    --parallel 36 --rubric binary-base --out "results/$split-preflight"
done
```

Inspect preflight results and check for leakage. Run development first. Freeze the candidate before opening the fresh results. Use a fresh directory for each experiment. Substitute the selected version name for `candidate` to match a recorded run.

```bash
for split in tune held confirm; do
  parallel=36
  if [[ $split == confirm ]]; then parallel=12; fi
  for arm in base candidate; do
    rubric=binary
    if [[ $arm == base ]]; then rubric=binary-base; fi
    bun "$ev/cli.ts" "${args[@]}" --parallel "$parallel" --cases "$ev/quality/binary/$split.json" \
      --rubric "$rubric" --repeat 3 --run --out "results/$split-$arm"
    python3 -B "$ev/binary_score.py" results --split "$split" --arm "$arm" > "$split-$arm.json"
  done
done
```

The active [binary.ts](../../binary.ts) contains the short baseline and the selected v2 prompt. To reproduce source hashes, use the [baseline file](base.ts.txt) for preflight and baseline. Only its baseline export runs. Use [v1](v1.ts.txt) for the first development candidate and [v3](v3.ts.txt) for the independent candidate. Put the chosen file at `stack-eval/binary.ts` in an isolated engine copy and select `--rubric binary` for each candidate. The v1 experiment covered development only.

The recorded run used Bun 1.5.0 and Claude Code 2.1.358. Keep the same compiler image, archive and CLI versions in every arm. The base prompt is a short binary instruction. Historical three-way votes cannot serve as its baseline. Use `--labels` with a separate, updated copy to rescore owner corrections. Keep the original results and record the corrected run separately.
