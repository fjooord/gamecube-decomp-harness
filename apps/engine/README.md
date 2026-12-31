# Worker engine

Run at the repository root on Linux with Bun, rootless Podman and `/usr/bin/setpriv` from util-linux.
One engine process runs a queue and a loopback MCP server. Each active turn uses a host CLI process.
Install Codex CLI for GPT models and Claude Code for Claude models on the host.
The tested versions are Codex 0.180.0 and Claude Code 2.1.358.
Both workers and reviewers use the same runner. The dashboard and the old harness are independent.

## Prepare the game

Use the same filesystem for the prepared game and the working directory.
It must support copy-on-write clones with `cp --reflink=always`.
See [gc](gc/README.md) for the Blood build and compiler requirements, [why](why/README.md) for the recording compiler, [draft](draft/README.md) for the decompiler that workers call, and [search](search/README.md) for the command that tries small edits without a model and for the one that tests an accessor in the whole game.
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

## CLI isolation

A conversation has a private temporary home, an empty working directory and a fresh environment.
Each turn gets a random address on 127.0.0.1. It expires when the CLI exits.
The CLI gets only the engine's MCP tools. The file and shell tools run inside the worker container.
The engine checks the outgoing tool list and forwards model requests to Token Gateway.
Only the engine reads the host gateway credential. The CLI receives no gateway key.
The engine removes the temporary home after write-up or interruption.
If the engine dies, the kernel kills its CLIs. At startup, the engine checks each home's owner PID
and process start time. It removes abandoned homes that belong to the current user.

The engine serializes tool calls per conversation. Workers see all 16 tools throughout the job.
A tool that belongs to the other phase returns a one-sentence refusal.
A reviewer has its own conversation and only six tools. It can call `read`, `grep`, `glob`, `diff`, `draft` and `why`.

## Check with a scripted CLI

The test image provides a tiny checkout and deterministic scorer.
The scripted CLI talks to the real MCP server without a gateway key.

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
The resumed CLI uses the test IDs from coding to save a lesson. Both refusals are normal tool answers.
The isolation tests use the installed CLIs with synthetic provider responses. They skip a missing CLI or test image.
Run `bun apps/engine/tests/bench-cli.ts` on Linux to measure process counts, memory and startup without a live model.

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
The worker gets back the time from its first retry until the next complete reply. The write-up limit stays fixed.
The start event records the prepared game commit when `build/gc-base/revision` exists.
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
Totals include complete replies only. An interrupted stream can consume tokens that the journal cannot count.
Keep databases and exports private. Both contain transcripts and source code.

Workers keep partial gains in the tree and call `finish` for a match or when out of ideas.
Only a passed real check can replace the best patch at `result.check.patch`.
At 100%, an independent CLI session reviews the patch and its source context through Token Gateway.
The reviewer sees the original instruction differences, the worker's claim and both versions of the function.
It can inspect the finished game source read-only. Each attempt allows up to six model calls and 90 seconds.
The reviewer runs Opus 5.6 at medium effort by default. The optional Astra reviewer uses low effort.
Each review records the CLI version, model, effort, time, tokens and verdict.
Scripted jobs use a scripted reviewer. The reviewer never sees the worker conversation.

A natural verdict accepts the match. An unsure verdict accepts it and records a reason for the lead.
A nudge saves the patch and forced lines as a clue. The worker can keep coding in the same session.
If it cannot find a natural match, the job ends as `clue` and retains its best clean partial patch, if any.
The export distinguishes raw compiler `checks`, source `reviews`, and `clues`. Later workers receive clues in their initial history.
The engine buffers each model response until its completion event. It retries the same request on a cut stream, 429 or outage.
Three minutes without headers or another chunk also triggers a retry. Each retry waits a random interval
between 75% and 100% of the current backoff, which doubles up to 30 seconds.
Buffering keeps incomplete tool calls out of the CLI. A killed CLI gets one restart in the same conversation.
If coding fails with unchecked edits, the engine runs the final check once and applies the same review rules.
An unfinished review can outlast the coding deadline.
After three unreadable answers, the engine keeps the patch as `unsure` with reason `no readable verdict`.
It stays out of combined builds. The journal records each raw answer and its usage as `review-unreadable`.
The export includes them in `unreadableReviews`. Gateway errors do not count toward the three answers.

After an early partial pass, the worker can continue if more than a third of the budget remains and the difference goes beyond the stack.
Two consecutive such passes without a new best end coding. A new best resets the count.
The engine keeps the best accepted patch through lower scores, resets and interruptions. It never merges the patch.
When the CLI stops without an accepted finish, the engine sends one reminder. A second stop triggers the final check.
The engine also ends coding at the deadline or 75% of the configured context window.
The remaining context leaves room for write-up without depending on the CLI's automatic compaction.
The engine removes the container and game copy before it resumes the same conversation for write-up.
Write-up has five minutes. A timeout or failure records `write-up-error` and leaves the coding outcome intact.
Astra uses the fast service tier.
Each command has a 120-second limit.

| Setting | Default |
| --- | --- |
| `ENGINE_GAME` | `./game` |
| `ENGINE_IMAGE` | `gc-worker` |
| `ENGINE_MODEL` | `gpt-6.3-astra` |
| `ENGINE_REVIEWER_MODEL` | `claude-opus-5-6` |
| `ENGINE_THINKING` | `high` |
| `ENGINE_CONTEXT` | 272000 tokens |
| `ENGINE_DB` | `engine.sqlite` for live jobs, `fake.sqlite` for scripted jobs |

## Watch workers in the dashboard

Build the existing frontend from the repository root with the linked Codecaine Core checkout.
The engine serves that bundle from `apps/frontend/dist` with a read-only data source.
The regular dashboard server keeps its current workflows.

```sh
bun run ui:build
bun apps/engine/cli.ts view --db engine.sqlite --port 4174
```

Open http://127.0.0.1:4174. The server has no login. Keep the default loopback address.
Use `--host` only on a trusted private network. Anyone who can reach it can read
the private messages, source code and diffs in a trace. Use `--snapshot` for a
backup to freeze the worker clock at its last event. If you replace the backup
with a new file, the next poll opens it and resets the viewer's history.

Harness shows the open jobs, the saved results and the changes in combined builds.
A worker stays active until its closing event. The quiet filter includes three
minutes without an event or three minutes without a tool while replies continue.
Open a function for every test, compiler check, gate decision, saved patch and
other attempts on the same unit and symbol. Older journals may lack initial scores,
queue depth, slot numbers or a gate. Inferred slots are never worker identities.

The period selects finished jobs by closing time and builds by measurement time.
Tokens use message time. Today starts at local midnight. Open jobs remain visible.
A test can reach 100% more than once. A compiler check can pass and still yield a
nudge or an uncertain review. Only the build report moves the chart.

## Measure combined progress

On a Linux engine host, point `ENGINE_GAME` at the clean prepared Sunshine game
and `ENGINE_IMAGE` at the installed worker image. Start after the first job starts.

```sh
bun apps/engine/cli.ts measure --db engine.sqlite --follow
```

Omit `--follow` for a single pass. The optional `--from open.json` verifies the
input scores against the original report and records the initial non-stack target
count. This is a historical selector input, separate from the report denominator.

The collector reads the journal without writing to it. It creates a private
`engine.sqlite.builds.sqlite` beside it. Keep these files together. Use one
collector per journal. On restart it rebuilds the baseline in a disposable copy,
reapplies the previously measured patches and checks the last report digest.

A closed job qualifies only with a saved, passed 100% check and a natural review
on that check. A failed write-up can leave a valid saved check. Every changed
file must be a source or header that Ninja lists as a build input or a valid
compiler dependency. Renames and deletions are refused. Repeated successful
unit/symbol pairs and identical patches are skipped. A conflict, failed build,
missing or incomparable report, missed target, or any drop in a function score leaves
the last measurement intact. History records refusals and lists each function
that lost ground. A new job can retry a refused patch.

Each step applies one more qualifying patch in the same private game copy, runs
the default Ninja build and regenerates the whole GMSJ01 objdiff report. Exact
counts functions scored at 100%. Matched code divides matched code bytes by total
code bytes. Neither metric is a fuzzy average, a count of selected jobs or proof
of a byte-identical game image. The report includes collateral changes. The chart also shows any decline
in previously recorded measurements. Measurements reflect the combined copy at build time, independent of the
worker timestamps and the upstream repository.

## Replay a recording

Take a SQLite backup. The output file must be new. A partial recording keeps
unfinished jobs open. Replay does not run workers or show future build measurements.

```sh
sqlite3 -readonly engine.sqlite '.backup recording.sqlite'
python3 apps/engine/view/replay.py recording.sqlite playback.sqlite --speed 20
```

Point the dashboard at playback.sqlite while the script runs. Add `--loop` to repeat,
`--places 100` to reschedule, or `--pause-at 120` to inspect the first two minutes.

Add `--builds` to copy the recording's matching `.builds.sqlite` history and
reveal each combined report when the replay clock reaches it. Use the original
worker schedule. Changing the pool size can change the order of the patches.
For a copy with reviews and builds added after the run, set `afterRun: true` in
the start events. The viewer labels that recording and shows run times. Keep
the actual measurements separately. For a serial rebuild, each report appears
at the later of job completion and the prior report, plus its measured duration.
