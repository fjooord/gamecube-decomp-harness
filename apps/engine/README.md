# Worker engine

Run at the repository root on Linux with Bun and rootless Podman.
The engine runs many Pi sessions in one process. It leaves the dashboard and server runtime alone.

## Prepare the game

Use the same filesystem for the prepared game and the working directory.
It must support copy-on-write clones with `cp --reflink=always`.
See [gc](gc/README.md) for the Blood build and compiler requirements, [why](why/README.md) for the recording compiler, and [draft](draft/README.md) for the decompiler that workers call.
Set `ORIG` to the folder that contains your Sunshine `GMSJ01/sys/main.dol` and `GMSJ01/files/mario.MAP`.

```sh
bun install --frozen-lockfile --ignore-scripts --filter @decomp-orchestrator/engine
apps/engine/image/build.sh
apps/engine/image/prepare-game.sh "$PWD/game" 15ffa7ee5fa9a29f19189bc630e52a0c7d056ae4 "$ORIG"
```

Each job gets a private clone under `runtime/gc-engine`.
Podman mounts it at `/work` and mounts the original `build/gc-base` read-only.
Keep the old prepared game until its last job ends. Change `ENGINE_GAME` for new batches.
Each container has four CPUs, 2 GiB of RAM, no network and no gateway key.
Ctrl-C closes all active jobs. After a crash, the next run removes stale containers and copies.

## Check with a scripted model

The test image provides a tiny checkout and deterministic scorer.
The scripted provider runs through the same Pi session without reading a gateway key.

```sh
podman build --network=none --pull=never -t gc-engine-test apps/engine/tests
bun run --cwd apps/engine check
bun test ./apps/engine/tests
ENGINE_IMAGE=gc-engine-test ENGINE_GAME='' node_modules/.bin/engine run --jobs apps/engine/tests/jobs.json --workers 1 --fake apps/engine/tests/fake.json
ENGINE_DB=fake.sqlite node_modules/.bin/engine status
```

The script takes `bad` and `good` arrays of literal edits plus `idea`, `expect` and `lesson`.
Each edit has `path`, `old` and `new`. Use a negative control and a matching candidate for the chosen function.
The script calls `why`, tests both, gets a rejection, restores the changed files, then tests and keeps the match.
It checks that Pi retains the first turn's reasoning and delivers both refusals as normal tool answers.

## Choose jobs and run a batch

The selector reads open functions in order, skips stack-only and exact matches, and keeps one function per source.
[gc/proof/open.py](gc/proof/open.py) writes the list of open functions of a prepared game with their classes.
It resolves missing source paths from the prepared game's `objdiff.json`.
A jobs file is a JSON array. Each job needs `symbol`, `unit` and repository-relative `source`.
Set `budget_minutes` per job to change the 30-minute coding budget.

```sh
node_modules/.bin/engine jobs --from open.json --count 5 --min 90 --max 100
node_modules/.bin/engine run --jobs jobs.json --workers 5 --fake apps/engine/tests/nothing.json
```

These five jobs use the real scorer with a script that makes no edits.
For the 100-container benchmark, run `bun apps/engine/tests/bench.ts`.

**Omitting `--fake` sends requests to Token Gateway.** This example runs one function at Sunshine revision `15ffa7ee`.

```sh
node_modules/.bin/engine run --jobs apps/engine/examples/one.json --workers 1
```

The next free slot takes the oldest job whose file is free. A gateway outage pauses new starts during retries.
Each completion prints one line. The final line reports outcomes, wall time and token totals.

## Read a job

Set `ENGINE_DB=fake.sqlite` for scripted jobs. Use a job ID from the run or status output.

```sh
node_modules/.bin/engine status
node_modules/.bin/engine show "$id"
node_modules/.bin/engine export "$id" --out "$id.json"
```

The export includes job times, token counts, ideas linked to tests, variant patches, checks, lessons, messages, calls and answers.
Times are Unix milliseconds. Each token total separates new input, cached input and output.
Keep databases and exports private. Both contain transcripts and source code.

Workers keep partial gains in the tree and call `finish` for a match or when out of ideas.
Only a passed real check can replace the best patch at `result.check.patch`.
After an early partial pass, the worker can continue if more than a third of the budget remains and the difference goes beyond the stack.
Two consecutive such passes without a new best end coding. A new best resets the count.
The engine keeps the best accepted patch through lower scores, resets and interruptions. It never merges the patch.
The coding deadline and 75% context also end coding. Write-up uses the same Pi session with compaction and cache warming off.
Each command has a 120-second limit.

| Setting | Default |
| --- | --- |
| `ENGINE_GAME` | `./game` |
| `ENGINE_IMAGE` | `gc-worker` |
| `ENGINE_MODEL` | `gpt-6.3-astra` |
| `ENGINE_THINKING` | `high` |
| `ENGINE_CONTEXT` | 272000 tokens |
| `ENGINE_DB` | `engine.sqlite` for live jobs, `fake.sqlite` for scripted jobs |

## Watch workers

Build the browser bundle once on a machine with an installed Codecaine Core checkout.
It uses the pinned Effect UI package and built design tokens. Set `CORE_ROOT` if Core
is outside the usual sibling checkout. The generated `view/dist` directory can travel
with the engine. Serving it needs only the engine dependencies.

```sh
bun run --cwd apps/engine view:build
bun apps/engine/cli.ts view --db engine.sqlite --port 4174
```

Open http://127.0.0.1:4174. Use `--snapshot` for a recording to freeze the clock at
the last event. The server has no login. Keep it on localhost or set `--host` to a
trusted private address. A job includes model messages, source and diffs.

Now marks three minutes without an event as quiet. Older recordings have no queue
length or place numbers. The viewer estimates places from overlapping jobs.
Progress counts completed jobs by end time and tokens by message time. Today
starts at local midnight. The hourly rate uses elapsed time since the later of
the first job and the selected start. All stops at the last finish when idle.
A target is a unit and symbol. A job can reach 100% and still end as a clue.
Only a saved 100% check marked natural counts as a reviewed match.

To demonstrate changes without workers, take a SQLite backup and replay it.
The output file must be new. A partial recording keeps unfinished jobs open.

```sh
sqlite3 -readonly engine.sqlite '.backup recording.sqlite'
python3 apps/engine/view/replay.py recording.sqlite playback.sqlite --speed 20
```

Point the viewer at playback.sqlite while the script runs. Add `--loop` to repeat,
`--places 100` to reschedule, or `--pause-at 120` to inspect the first two minutes.
