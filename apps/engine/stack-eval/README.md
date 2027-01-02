# Replay a checked frame edit

## Source-quality advisory

Use [binary source quality](quality/binary/README.md) to test whether a maintainer would keep a rewrite. See the [201-patch comparison](quality/binary/FOLLOWUP.md) for the latest results. The isolated `--rubric binary` replay asks Opus for Accept or Reject. The older `quality` mode reproduces [historical comparisons](quality/README.md). Neither mode can publish a patch.

See the [measured results](RESULTS.md) for the frozen PR #498 sample.

## 1. Subject under test

Run the engine version beside this folder. The first reader uses the default in
`review.ts` (Opus 5.6, high). The second uses `secondModel` in `pair.ts`
(Astra, high). Each uses `cliReviewer` with the engine prompt, schema, CLI,
gateway, inspection budget and fresh conversation. The engine's
`tools.ts` builds the input and calls `reviewPair`. The replay supplies the
archived compiler check and facts, a private journal sink and a disabled publisher.
It never starts an engine worker.

## 2. Evidence

`archive.py` opens the journal with SQLite `mode=ro`. It joins the saved patch
to a review by patch and commit, then checks the preceding check, facts, job,
version and scores. Only the identity fields of the historical review are read.
Exact tests stop at the check time. Prior build hashes bind the file history
used by `RunChanges`.

`prepare.py` rebuilds the checked parent in an offline copy of the original
prepared game. It checks the full parent report hash, applies the patch with
the Git index and reproduces the temporary facts commit ID from the tree,
parent and check time window. It checks both target diffs against the archive.
The integration parent can differ from the checked parent.

## 3. Cases

Supply a JSON array in `cases.json` or use `--cases FILE`. Every row requires
`id` (unique string or integer), `job` (journal ID), `unit`, `symbol`,
`label` (integer 1 to 4), `split` (`tune` or `held`), `checked` (true for lead review)
and `verified` (whether Ford confirmed the label). Select the job's actual target.
Use one row per job. Keep each unit in a single split. Keep provisional labels
separate when scoring. Every row must pass the archived evidence checks.

## 4. Baselines

Use only passed exact checks with measured frame parts, complete edit facts
and no approval override. These cases require both readers even on a first
refusal. A missing reading is an execution error. Keep `held`, `natural` and
`nudge` as distinct engine outcomes. Score against independently checked labels
outside the runner. Keep the held split out of tuning.

## 5. Running

Use Linux with Bun, Python 3, Git, Ninja in the engine image, rootless Podman
and the engine dependencies and CLIs in [the engine guide](../README.md).
Work from an isolated scratch directory on a filesystem with reflinks.
Keep the original engine files under `engine/`. Use a clean prepared game
with the original people's tree, an isolated Git object database containing
the checked parents and the local engine image. Never use the final PR tree.
The current directory holds disposable sandbox copies under `runtime/`.

Set `IMAGE` to the local engine image and `DB` to the journal path.
The following example assumes the other inputs are in this directory.

```sh
mkdir -p tmp
export TMPDIR="$PWD/tmp"
bun engine/stack-eval/cli.ts --game original --objects objects.git --image "$IMAGE" \
  --cases cases.json --db "$DB" --split tune --out tune-preflight
```

Without `--run` the CLI only checks CLI versions, rebuilds the case, exercises
the seven read-only tools and passes synthetic answers through the pair.
It sends no model requests. Check `results.json` before enabling inference.
Use `--id ID` for one case or `--all` for both splits. Choose exactly one selector.

After a clean preflight, run against the frozen archive. Use a fresh output directory
for every run. The directory name labels the run.

```sh
bun engine/stack-eval/cli.ts --game original --objects objects.git --image "$IMAGE" \
  --cases cases.json --archive tune-preflight/archive.json --split tune \
  --repeat 3 --parallel 2 --out baseline-tune --run
```

For a candidate, point the command at the candidate engine copy. Keep the same
archive, cases, image, CLI versions, parallelism and repeats. Both counts
default to one. Parallelism applies to cases. Each repeat gets a fresh copy of
the staged game. A 30-minute outer timeout bounds retries per pair.

## 6. Results

`manifest.json` records the cases, source hashes, prompt hash, image, model
settings and run mode. `runtime.json` records the CLI versions and archive hash.
Each case has an `identity.json` after preparation. Each repeat saves its
input, schema, reader events and result. Inference saves raw responses and
the engine's full `decision.json` when available. Preflight saves tool hashes
and synthetic events only. Never count those events as readings.

Watch stdout or inspect `case-*/repeat-*/result.json`. Interrupt with Ctrl-C.
Treat unfinished attempts and runs without a complete `results.json` as incomplete.
A failed attempt makes the command exit nonzero. Inspect `failure.json` and
the attempt events. Compare individual input hashes and decisions before
aggregating repeats. Keep errors separate from completed decisions.

## 7. Private

Keep all outputs private. They include source, worker claims and label metadata.
The readers get the engine input and the seven tools only. The case list,
archived answers, journal and outputs stay outside the sandbox. Check the
preflight input for any historical verdict quoted in a worker's own words.

## 8. Reports

Keep run directories with the experiment. This CLI produces evidence only.
It does not publish a report or change engine state.

## 9. Known deviations

The harness targets exact frame cases in the current archived build generation.
It cannot recover missing compiler evidence, unrecorded parent objects or
the provider's internal model revision. Sampling can vary between repeats.

## 10. Compare the readers

For a full comparison run all three commands with `--all` and the same cases
file. Use the preflight archive for both inference runs. Keep one engine copy
at the baseline and put this evaluation folder beside its sources. Supply
a new output directory for each command. Run the following with Python 3.10+
after all attempts complete.

```sh
python3 engine/stack-eval/score.py cases.json preflight baseline candidate > scores.json
```

The scorer checks input hashes, parent identity, CLI versions, model effort,
changed files across splits, and every decision. It refuses partial runs.
Use the baseline alone to validate it before starting the candidate. Only use
`--allow-schema-change` after inspecting a difference in the input schema and
confirming the selected cases have the same meaning.

Each reader passes a patch on `natural`. The combined score uses the engine's
decision, including its checks for disputed or missing evidence. For label 1
a pass is correct. For labels 2 to 4 a block is correct. The `correct` array
counts correct cases in repeat order. Divide its sum by `total` for the
rate. `changed` counts cases where pass or block changed across repeats.
The per-case arrays retain the distinction between uncertainty and a nudge.
Cases with `verified: false` remain provisional. Confirm the labels before
using the numbers for a release decision.
