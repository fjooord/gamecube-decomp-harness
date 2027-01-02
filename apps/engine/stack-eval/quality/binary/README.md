# Binary source quality

See [the latest test results](FOLLOWUP.md) for the expanded dataset and the Low and Medium effort comparison.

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

## Follow-up on false rejections

See the [follow-up results](FOLLOWUP.md) for the decision. Keep the original [scores](scores.json) and [report](RESULTS.md). The [new scores](followup.json) add runs without replacing earlier data. The same [targets](labels.json) apply. All scores measure agreement with those provisional targets. The quality rubric can credit a useful rewrite without evidence of its original spelling. The unattended reviewer enforces a different rule.

### Split and selection plan

Keep the 36 tuning jobs and add [28 practice jobs](practice.json). They come from tuning units and include 16 accepts and 12 rejects. Use both sets for development. Count one answer per session, with three fresh sessions on each of 64 patches. Freeze the selection before opening any new test predictions.

Treat the earlier 48 and 34 as regression tests. Their results were already visible. Use [55 additional jobs](reserve.json) for a separate test. They cover the remaining eligible jobs in units and changed files outside prior replay patches. This set contains 13 accepts and 42 rejects. Its 12 units were cited as reference material in earlier notes. It tests different patches within the same game. The repeats and the jobs within a file can be correlated. Seed 4980401 fixed the draw and order. Preserve the manifests even when a result looks doubtful.

Start with [v2](v2.ts.txt) on Opus 5.6 Low. Compare [v4](v4.ts.txt) with [Neon's v5](v5.ts.txt). Allow one synthesis using development findings if both need improvement. Consider medium effort only if Low misses the development goal. Use accuracy to rank prompts with fewer false rejections and at most the original false approvals over the 192 development answers. Break ties by fewer false approvals and then lower effort. If none qualifies, keep v2 and measure the strongest challenger for diagnosis. Require over 90% and no increase in false approvals on each test before recommending replacement.

### What the prompts test

- [Extract Variable](https://refactoring.com/catalog/extractVariable.html) gives an expression a name. A single use can justify the name if the consumer confirms its role. Check units, signedness and the actual calculation.
- [Copy propagation](https://gcc.gnu.org/onlinedocs/gcc/Optimize-Options.html) suggests a way to check whether a name explains anything. Substitute the original expression mentally. Preserve conversions, evaluation order, side effects, aliasing and lifetime. A saved value can be necessary across a mutation. A sole argument with side effects may have no ordering problem.
- [The C++ Core Guidelines](https://isocpp.github.io/CppCoreGuidelines/CppCoreGuidelines) discuss small scopes and initialization in ES.5 and ES.20. These are review concepts. The source remains C++98 and the replay uses the original compiler.
- [Matching decompilation](https://www.decomp.wiki/) checks compiled output. The removal tests help identify the necessary change. A whole diff hunk can include both that change and an independent cleanup. The question here is what a maintainer gains from the necessary change.

### Replaying the additional runs

Use the private setup above. Keep the three original preflights. Add the practice and reserve preflights with the v2 source and the binary rubric. Use the real archived parent for each patch. Keep `ev` in a disposable engine copy. The scorer requires five preflights with `--extended`. It rejects repeated jobs and any overlap of units or changed files across groups. Tuning and practice share one group.

```bash
cp "$ev/quality/binary/v2.ts.txt" "$ev/binary.ts"
for split in practice reserve; do
  parallel=28
  if [[ $split == reserve ]]; then parallel=20; fi
  bun "$ev/cli.ts" "${args[@]}" --cases "$ev/quality/binary/$split.json" \
    --parallel "$parallel" --rubric binary --out "results/$split-preflight"
done
```

Check the new preflights for leakage before inference. Set `arm` to the prompt version and `split` to the manifest name. Run development first. Use the archived prompts unchanged. Keep the original three v2 runs if available.

```bash
case "$split" in
  tune|held) parallel=36 ;;
  practice) parallel=28 ;;
  confirm) parallel=12 ;;
  reserve) parallel=20 ;;
esac
cp "$ev/quality/binary/$arm.ts.txt" "$ev/binary.ts"
bun "$ev/cli.ts" "${args[@]}" --parallel "$parallel" --cases "$ev/quality/binary/$split.json" \
  --rubric binary --repeat 3 --run --out "results/$split-$arm"
python3 -B "$ev/binary_score.py" results --extended --split "$split" --arm "$arm" > "$split-$arm.json"
```

### Testing the combined prompt at Medium

The [combined prompt](v6.ts.txt) applies Neon's check for separable cleanup and the distinction between naming a value and separating real operations. Its development accuracy exceeded 90%, but too many wrong approvals remained. That triggered one effort comparison before test selection.

For Medium only, prepare a separate disposable copy from the original Low engine. Its [v6m file](v6m.ts.txt) differs from v6 only in the effort constant. Keep the Low preflights. Change the two matching effort literals in that copy and type-check it. This changes the recorded model configuration and the corresponding TypeScript type. Leave the original engine untouched.

```bash
cp "$ev/quality/binary/v6m.ts.txt" "$ev/binary.ts"
python3 - "$ev" <<'PY'
from pathlib import Path
import sys
for name in ("cli.ts", "replay.ts"):
    path = Path(sys.argv[1]) / name
    src = path.read_bytes()
    assert src.count(b'effort: "low"') == 1
    path.write_bytes(src.replace(b'effort: "low"', b'effort: "medium"'))
PY
bunx tsc --noEmit -p "$ev"
```

Run inference with `arm=v6m` as above. Score it **from the original Low checkout** with `--effort medium`. The scorer verifies the hash of each original and transformed file against the manifests. It requires the requested effort in all reader events. Tests check that the Low and Medium prompts and inputs are identical.
