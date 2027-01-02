# Source-quality replay

Use [binary source quality](binary/README.md) and its [results](binary/RESULTS.md) for current decisions. The separate unattended gate still requires evidence.

## Archived three-way experiments

See the [three-way rules and referral counts](rules/RESULTS.md) and the [earlier comparison of 12 settings](expansion/RESULTS.md).
The last three-way round added 36 held-out patches to the previous 72. The same 12 tuning cases are counted once.
The candidate scored lower on fresh cases. The historical command retains its prior wording.

This offline review asks which edits a C++ maintainer would keep at an unchanged match score. The unattended evidence gate and its dashboard preview keep their existing rules.

The [first experiment](RESULTS.json) compared two different tasks on 24 cases. It asked for historical evidence in one arm and source quality in the other. Keep these cases for regression testing. The [expansion](expansion/README.md) adds 12 tuning and 36 held-out cases from separate files and jobs. The new comparison asks for source quality in **both** arms. The labels are provisional.

## Reproduce the comparison

Use the [isolated Linux setup](../README.md#5-running) in a private scratch directory. Set `DB` to the read-only archive source and `IMAGE` to the local compiler image. Use two independent copies of this branch's engine with their dependencies. For this historical comparison, use `61a591b00` for both copies. Name the candidate `engine` and the other `baseline`. In the baseline copy, restore only `stack-eval/quality.ts` from commit `43cbfaf75`. Do not replace the worker or unattended reviewer.

Create one archive for all four files so the history and facts stay fixed. Keep all outputs outside the game and the repository. Choose a concurrency cap that fits the host. Run the commands in the same Bash shell.

```bash
set -euo pipefail
umask 077
eval_dir=engine/stack-eval
cases=$eval_dir/quality
mkdir -p tmp regression matrix
export TMPDIR="$PWD/tmp"
python3 - "$cases" <<'PY' | python3 -IS "$eval_dir/archive.py" "$DB" > archive.json
import json, pathlib, sys
base = pathlib.Path(sys.argv[1])
print(json.dumps([c["job"] for folder in (base, base / "expansion")
                  for split in ("held","tune")
                  for c in json.loads((folder / (split + ".json")).read_bytes())]))
PY
common=(--game original --objects objects.git --image "$IMAGE" --archive archive.json
        --all --parallel 6 --rubric quality)
for part in regression expansion; do
  folder=$cases out=regression
  if [[ $part == expansion ]]; then folder=$cases/expansion out=.; fi
  for split in tune held; do
    bun "$eval_dir/cli.ts" "${common[@]}" --cases "$folder/$split.json" --out "$out/$split-preflight"
  done
done
```

Check the preflight inputs, patch attribution and all seven probes before inference. The historical directory suffix `-evidence` denotes the **original quality prompt** here. The suffix `-quality` denotes the revised prompt. Process tuning first. Freeze the wording before testing the held cases.

```bash
for split in tune held; do
  for part in regression expansion; do
    folder=$cases out=regression
    if [[ $part == expansion ]]; then folder=$cases/expansion out=.; fi
    args=("${common[@]}" --cases "$folder/$split.json" --run --repeat 3)
    bun baseline/stack-eval/cli.ts "${args[@]}" --out "$out/$split-evidence"
    bun "$eval_dir/cli.ts" "${args[@]}" --out "$out/$split-quality"
  done
done
python3 -B "$eval_dir/generalization.py" . > generalization.json
for panel in low medium xhigh sol-low sol-high; do
  bun "$eval_dir/cli.ts" "${common[@]}" --cases "$cases/expansion/held.json" \
    --run --repeat 3 --panel "$panel" --out "matrix/$panel"
done
python3 -B "$eval_dir/matrix_score.py" . > matrix.json
```

Each panel supplies two independent sessions. The default high-effort run supplies Opus and Astra at high. The low, medium and xhigh panels use those models at the specified effort. The two Sol panels pair low with medium and high with xhigh. Score individuals separately. Timing depends on reader position, retry policy and load.

## Historical run

The saved comparison used the CLI from `43cbfaf75` for both arms. The grid subsequently added panel selection in `cli.ts`, `replay.ts` and `matrix.ts`. The scorer checks that only these sources differ, plus the expected prompt change from preflight. Use `generalization.py --historical` only to rescore the archived runs. It checks the regression scheduling limits of 12 and 3. The primary comparison still requires the same limit on both arms.

The scorer checks the actual parent, facts, inputs, CLI versions, model settings and completed answers. It never fills a missing answer. A natural vote means accept, unsure means review, and nudge means reject. Disagreement or an engine hold sends a case to review. This advisory rule cannot authorize publication.

## Incomplete model panels

The default scorer requires all results. If a model request times out, keep the failed directory. Rerun all three repetitions for that case with the same case file, panel, archive and environment. Replace `--all` with `--id "$id"` and use `--out "matrix/$panel-$id"`. Then score with `matrix_score.py . --use-reruns`. The report records the failed repetitions. This mode never substitutes a different setting, a single vote or an already complete case.
