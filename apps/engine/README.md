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

Daytona workers start from a private image and install the changes to their assigned revision.
Local Podman workers use private clones under `runtime/gc-engine`.
Both expose the checkout at `/work` and mount `build/gc-base` read-only.
Keep the original prepared game for the lifetime of its journal. The engine uses it to recover accepted commits.
Workers have 512 MiB of RAM, no network and no gateway key. A separate local builder gets four CPUs and 2 GiB.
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

The engine serializes tool calls per conversation. Workers see 16 standard tools and up to two optional tools.
With a valid code index, coding workers can call `related({})` for the target or supply both `unit` and `symbol`.
It shows up to four direct callers and four callees from the original objects.
It also shows up to three shared inlines with two matched examples each.
Source locations and inline observations come from the pinned build in `build/gc-base/people`.
Indirect calls, ambiguous targets and worker edits are outside this index. Check a shared edit with the normal build.

Game preparation builds `<game>.related.sqlite` beside the game. To index an existing clean prepared game,
run `IMAGE=gc-worker apps/engine/image/related.sh "$ENGINE_GAME"` before starting the engine.
The host checks the pinned revision and report hash at startup. A missing or stale index disables only `related`.

Use `library({query})` in either phase for this journal's lessons, facts, links and follow-ups.
It looks up record IDs directly, ranks exact symbols and paths first, then favors evidence and tests that scored 100.
A test score alone does not establish that reviewers accepted the edit.
If no literal phrase matches, all terms must occur in one record. Search by an omitted ID for more detail.
Replies fit in 8,000 characters. A cleared or replaced fact stays in history and disappears from search.

Images with `/opt/gc/accessor` also offer `test_accessor`. Give it a member such as `TPoint::mValue`
or a global name, and an existing getter or setter name without parentheses.
It compares uses across the game in a disposable copy, records one test and stops after 300 seconds.
A tool that belongs to the other phase returns a one-sentence refusal.
The engine builds the worker standards in `prompt.ts` and the review instructions in `review.ts`.
It passes them directly to the CLIs. Neither path loads the old Agent Kernel or Prompt Kit.
The Agents page uses the latest recorded prompts when available. Earlier journals can fall back to the current instructions.

Each reader has a separate conversation with seven read-only tools. It can call `read`, `grep`, `glob`, `diff`, `draft`, `why` and `impact`.
Use `diff({unit, symbol})` to inspect another function. The worker still has only the target diff.
Use `impact({})` for coverage and counts. Page through `users`, `gaps`, `edits`, `warnings` or other sections by passing the returned `next` object.
The list covers recorded measurements. An unchanged score can hide a change to data or instructions. Check headers and callers in source.
The review records tool names and destinations separately for each reader. It does not copy tool results into that record.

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

The selector reads open functions in order, skips exact matches, and keeps one function per source.
Functions with only a stack frame difference count as open until the score reaches 100%.
[gc/proof/open.py](gc/proof/open.py) writes the list of open functions of a prepared game with their classes.
It resolves missing source paths from the prepared game's `objdiff.json`.
A jobs file is a JSON array. Each job needs `symbol`, `unit` and repository-relative `source`.
Set `budget_minutes` per job to change the 30-minute coding budget.
The lead can set `effort` in `add_targets` to `low`, `medium`, `high`, `xhigh` or Claude-only `max`, defaulting to `ENGINE_THINKING`.
For mixed worker models, set `ENGINE_LANES` to a JSON array of `{model,workers,effort}` entries. The lead can also change it with `set_lanes`. Untagged targets use the lane with available capacity, while `add_targets` accepts an optional `model` to pin a target to one lane.
Use `open_targets` with `{"filter":{"min_wrong":3,"sort":"hardest"}}` to see estimated wrong instructions and `highestEffort`.
A retry needs a new note or effort above every previous try, for example `{"names":["update"],"effort":"max","budget_minutes":60}`.
The engine renews the Daytona cleanup timer during work and gateway pauses.

```sh
node_modules/.bin/engine jobs --from open.json --count 5 --min 90 --max 100
node_modules/.bin/engine run --jobs jobs.json --workers 5 --fake apps/engine/tests/nothing.json
```

These five jobs use the real scorer with a script that makes no edits.
For the 100-container benchmark, run `bun apps/engine/tests/bench.ts`.

**Omitting `--fake` sends requests to Token Gateway.** This example runs one function at Sunshine revision `15ffa7ee`.

```sh
bun apps/engine/launch.ts run --jobs apps/engine/examples/one.json --workers 1
```

The next free slot takes the oldest job whose file is free. A gateway outage pauses new starts during retries.
The worker gets back the time from its first retry until the next complete reply. The write-up limit stays fixed.
The start event records the prepared game commit when `build/gc-base/revision` exists.
Each completion prints one line. The final line reports outcomes, wall time and token totals.

## Search before starting a worker

By default, the engine runs `/opt/gc/search` in the worker sandbox before opening a model conversation.
Set `ENGINE_SEARCH=false` to skip it. Imports already have a patch and skip this step.
The job records the elapsed time and result in a `search` event. A later attempt on the same target
reuses that result while the source file contents stay the same.

A search can report `matched` when the stack frame still differs. Only a score of 100% qualifies.
The engine applies the candidate and requires the usual compiler check, natural verdict and shared build.
Only a successful integration counts toward `engine status` and the viewer's search total.
The reviewer still uses a model. No worker conversation is needed for that job.
Otherwise the worker gets the search notes, candidate score, patch and any review objection in its first message.
The patch stays out of the worker's checkout.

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

Workers keep partial gains in the tree and call `finish` for a match, a frame-only partial or when out of ideas.
Only a passed real check can replace the best patch at `result.check.patch`.
For exact results and eligible partial results, the judge reviews the whole patch. The engine shows edits marked `clearFake` first.
The flag warns that removing an invented helper at that site changed only the stack.
Another use of the same helper can change instructions or registers. The judge decides whether to refuse the patch.
Older journal entries with `by: "rule"` still identify refusals from the former rule.
For an exact result, a `dead` edit goes to the judge. For each new function absent from the linker map, `edits.sites` lists where
the edit does nothing and where the same function changes instructions or registers.
When `helps` is false, removing the edit improves that function. The judge sees this direction even in a summary.
Those losses give the form no support in `edits.sites`.
A local read once with only a stack difference adds a warning to the judge's edit facts.
An independent CLI session reviews the patch and its source context through Token Gateway.
The facts report records `lineOrigins` as one-based patch rows paired with `people` or the worker commit.
Both readers see tags only on the corresponding lines. Quotes lose the tags before storage.
We count copies in the same file and function in `15ffa7ee`, ignoring spaces and tabs.
An addition must stay within that count. A removal must come from a surplus and trace to an engine commit.
Ambiguous, renamed or moved definitions get no tag. The lookup has an 800 ms limit. A tag gives no verdict.
The reviewer sees the initial instruction differences, stack-only status, worker claim and both versions of the function.
It gets up to eight distinct sets of changed lines from exact tests on the same job and revision.
Each test may start on a different intermediate tree. Changes over 1,200 characters are omitted in full.
`exactTestsOmitted` counts distinct changes left out. The evidence kit also counts skipped examples over 400 characters or beyond three per group.
When the scorer supplies `warnings` and `evidence`, each list in the judge's `facts` keeps up to 12 complete messages within 2,400 characters.
The judge also gets the full `falls` list, including the `frame` or `code` change when available.
Both judges see `frame_parts` first when only the stack supports individual edits.
This list includes each full hunk from the compiler, outside the evidence limit.
A repeated edit needs a separate answer at each site supported only by the stack.
The readers can cite a site in `same_edit_proved_in` if the two sites do the same job.
Both the worker and the builder require a checker that reports `parts_measured`.
The engine refuses new submissions without a completed measurement. Old journal entries remain readable.
For each id, cite an independent fact that supports the edit at that site. Use `fact: "none"` and `where: ""` for an unresolved choice.
A loop that only changes the frame needs evidence beyond its bounds and order. Hold unproved copies, padding and invented helpers.
An extra unread local used as padding fails the compiler check before review.
An import's support text is a claim to check. It cannot supply that fact.
When the scorer supports `gc check --tries N`, the engine counts every test for the unit and symbol across jobs.
External imports use the scorer's default for this number. The shared text rule separately counts bodies from the miner's log.
`warningsOmitted` and `evidenceOmitted` count any messages left out. The worker receives all warnings even on a clue.
It can inspect the finished game source read-only. Each judge gets up to 40 inspections, 50 model calls and five minutes per attempt. After 30 inspections the engine asks for a decision.
By default Claude Code runs Opus 5.6 at high effort. Set `ENGINE_MODEL=gpt-6.3-astra` for Astra at high effort.
Opus 5.6 at high effort reads first. `ENGINE_REVIEWER_MODEL` overrides the first reader.
If it accepts, GPT-6.3 Astra at high effort reads the same input in a fresh session without the first answer.
This also applies to imports and shared repairs. Only agreement sends a patch to publication.
Normally a first refusal gives the worker a clue. A second refusal puts the job on hold without feedback or a match.
When the compiler lists frame parts, both readers answer even if the first refuses.
An uncertain verdict holds the patch and names the missing check. Missing or malformed part evidence also puts the patch on hold.
Two explicit trick findings can return the forced lines and a fix to the worker even when both report no supporting fact.
One fact against one `none` puts the patch on hold. The held list gives the hunk and both answers in `disputedParts`.
An audit covers only the parts it saw. A new frame part on a later game revision needs two fresh readings.
Each engine process runs at most 16 second readers at once. A waiting job keeps its worker slot and its patch.
The journal saves the first verdict in `review-pending` before the wait. The `review-started` event records the wait in milliseconds.
Astra has ten minutes from that event for up to two attempts, including backoff. A slow first attempt may use the full time.
If the deadline expires, both attempts fail or the engine stops before the answer, the job stays held with reason `no second reading`.
The journal saves the patch and available answers. The target stays closed while the hold is open.
The lead can use `retry_held_review` for a missing second reading after a positive first reading.
The engine checks the same edit on the current game and requests two independent readings from scratch.
Only successful integration after both readers agree clears the hold. The original job then shows `retried`.
The new job owns the result. The original retains the first reading and its retry history.

Use `engine held` to list pending jobs and `engine settle JOB accept "reason"` or `engine settle JOB refuse "reason"`.
Both commands take `--db PATH`. Acceptance queues an import from that job on the current game.
Use `engine index` first for a batch journal. Changed edits require two new readings.
Refusal reopens the target and leaves the audit reason as a clue.
Each review records the CLI version, model, effort, time, tokens and verdict.
The [frame review evaluation](stack-eval/README.md) replays archived checks in isolated copies.
The judge gives a class and states the evidence in its reason. Supported means natural. Plausible can pass instruction work. It holds any measured frame part. It also holds a stack-only target unless a separate code gain, code-right check or repair applies.
A trick from the first reader is a nudge. Its forced lines and required hint go to the worker. The lead can see the classes in `status` and the evidence in `job`.
The same stack rules apply to scripted replies. A bare natural verdict cannot replace a supported class on a stack edit.
At 100%, incomplete stack removal tests hold an otherwise accepted patch.
When only caller coverage is missing, a completed single-line edit can proceed if the compiler lists that file and line as a frame part.
Both readers must still support the part. A different location or one line in a group cannot cover the missing measurement.
Scripted jobs use a scripted reviewer. The reviewer never sees the worker conversation.

Set `ENGINE_REVIEW_FACTS` to the folder containing the match evidence kit (`facts.py`, `edits.py`, `source.py` and the
slot-reporting `gc` binary). The local builder image needs the searcher's Python packages and the matching recorder.
Before review, a one-core offline copy of that job's game version compares the checked patch to its parent.
For matches, code gains, code-right results and shared repairs the kit receives every affected unit, function and both scores.
This includes improvements, losses and permitted falls, so the kit can check shared inlines in other units.
The temporary commit exists only in that copy. A `facts` event saves the report and time, or the failed step.
The reviewer gets a shorter `facts` field with slot alignment, possible callees and other exact edits.
It shows up to 12 edit effects, prioritizing clear fakes, side and dead edits, then stack-only changes. The judge sees only pre-run form counts.
Each remaining edit gets a summary with its location, function when known and undo effects. Stack differences come first in the summaries.
`onlyThisRun` marks forms without an earlier example. A changed callee carries its origin.
When a quoted or inspected file changed in this run, the engine lists the functions affected by its published patches.
These changes cannot independently support another match. The list follows the worker's pinned commit through refreshes and audits.
Workers see a label once per changed file on read, grep or diff. Library entries identify their origin.
The shell returns raw output because an arbitrary command can combine or transform several files.
Draft and compiler examples use the prepared game’s original sources in `build/gc-base/people`.
The local game and private Daytona image must both contain that directory. The shared update leaves it untouched.
A name and argument count can select the wrong overload. A matching alternative need not be good source.
The facts tool runs at normal priority with a 300-second limit. This time does not use the coding budget.
After missing, empty or incomplete measurements, the engine tries once more in a fresh sandbox.
A second failure refuses the patch with the reason. Neither judge sees it. A repair returns to the queue once.
Disabling the kit blocks new reviews.

A natural verdict submits the match to the shared game. An unsure verdict saves the patch for the lead and skips integration.
A nudge saves the patch and forced lines as a clue. The worker can keep coding in the same session.
If it cannot find a natural match, the job ends as `clue` and retains its best clean partial patch, if any.
The export distinguishes raw compiler `checks`, source `reviews`, and `clues`. Later workers receive clues in their initial history.
The engine buffers each model response until its completion event. It retries the same request on a cut stream, 429 or outage.
Three minutes without headers or another chunk also triggers a retry. Each retry waits a random interval
between 75% and 100% of the current backoff, which doubles up to 30 seconds.
Buffering keeps incomplete tool calls out of the CLI. A killed CLI gets one restart in the same conversation.
If coding fails with unchecked edits, the engine runs the final check once and applies the same review rules.
An unfinished review can outlast the coding deadline.
After three unreadable answers from the first reader, the engine holds the patch with reason `no readable verdict`.
It stays out of combined builds. The journal records each raw answer and its usage as `review-unreadable`.
The export includes them in `unreadableReviews`. Gateway errors do not count toward the three answers.

If only the stack frame differs, the engine tries [code right](#code-right-stack-open) before extracting a shared repair.
Publication ends coding. If the check names unsupported edits, remove them and call `finish` again.
Outside the shared game, the engine saves a frame-only partial when the turn ends. It sends no extra coding request.
For other partial passes, the worker can continue if more than a third of the budget remains.
Two consecutive such passes without a new best end coding. A new best resets the count.
The engine keeps the best accepted patch through lower scores, resets and interruptions. A match requires 100% in the shared build.
When the CLI stops without an accepted finish, the engine sends one reminder. A second stop triggers the final check.
The engine also ends coding at the deadline or 75% of the configured context window.
The engine checks any remaining unchecked edits once, including at both limits. An exact result still needs review and integration.
The remaining context leaves room for write-up without depending on the CLI's automatic compaction.
A worker sees the best earlier checked partial patch for its target if it beats the starting score. The worker decides whether to apply it.
The engine removes the container and game copy before it resumes the same conversation for write-up.
Write-up has five minutes. A timeout or failure records `write-up-error` and leaves the coding outcome intact.
Workers and reviewers use normal service priority, including resumed turns. Reasoning effort is independent of priority.
Commands normally have a 120-second limit. The low-priority Bash tool stops after 20 seconds.
The sandbox kills and reaps background jobs before returning. If a process limit prevents the final check,
the engine restarts that container with the same edits and retries the check once.
Use `test_variants` for experiments so each test reaches the journal.

| Setting | Default |
| --- | --- |
| `ENGINE_GAME` | `./game` |
| `ENGINE_IMAGE` | `gc-worker` |
| `ENGINE_MODEL` | `claude-opus-5-6` |
| `ENGINE_REVIEWER_MODEL` | `claude-opus-5-6` |
| `ENGINE_REVIEW_FACTS` | `./facts-tool` (directory, or `false` to disable) |
| `ENGINE_SEARCH` | `true` |
| `ENGINE_SANDBOX` | `daytona` for live workers, `podman` for scripted runs through the local CLI |
| `ENGINE_THINKING` | `high` |
| `ENGINE_CONTEXT` | 1000000 tokens for Opus 5.6, 272000 for Astra |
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

To mark full-build counts as provisional, set `ENGINE_JUDGE_PENDING_FILE` to a
marker file path when starting the viewer. Create the marker while the final
judge checks matches. Move it aside when the review finishes. The label follows
the file on the next poll without restarting the viewer or changing the journal.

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

## Shared game

Each journal has one writer. Reads and the dashboard stay available. Start a new journal to change the upstream revision.
The engine records the starting commit of every job, test and check. The latest accepted commit becomes the base of the next job.
A running job keeps its original read-only base until it changes checkout or ends coding.
When the last worker releases an old version, the engine removes its copy.

After a natural review, `finish` waits for its turn to apply the patch to the latest commit in a private builder.
If a clean merge changes the added or removed lines, the engine checks and reviews the new diff again.
If only the parent moved, the publisher repeats `gc check` for an ordinary exact match.
For a pinned game and a checker advertising `--source-review`, an exact result with only a frame objection can reach both readers.
The clean check must reproduce the patch, measure the frame edits and report no losses. Partial results keep their own requirements.
At publication a new affected function or source warning requires fresh review. A lost frame vote alone does not reverse the review. A new wrong name or value at 100%, a map error or a code loss blocks publication.
Corrections log how many ordinary matches moved to a different parent without another compiler check.
Ninja builds and links the game. The engine compares all functions and rejects unused files, conflicts, failed builds,
incomparable reports and missed targets. Only an [owner-approved import](#import-outside-patches) can reopen an exact function.
For matches and repairs, an unfinished function may lose points only if the passed check for this patch lists its unit and symbol in `falls`.
When the worker reports any falls, the engine checks the same patch and try count in a fresh sandbox on its pinned game.
Only the fresh result supplies the decision, evidence and permitted falls. A different patch or a failed recheck cannot authorize a loss.
The new score must reach `to - 0.05` or the drop must be at most `from - to + 0.05` points.
Clean builds and corrections enforce the same limits.
A refusal leaves the latest version intact.
The worker receives the reason and a fresh checkout with its changes applied where possible. It keeps its remaining coding time.
A successful build updates the baseline sources, objects and report. Similarity and inline examples keep the original prepared game's indices.
Every waiting target that reaches 100% becomes done. A correction that removes that match reopens the waiting entry.
The lead's `status` and `job` show how many functions
the published job made exact in `gained`, including functions that were never queued.

For a worker on another machine, the pinned checkout offers a lazy `bundle` effect shared by workers on that revision.
It returns `bytes` and an `install` command. Run the command with those bytes on standard input in a fresh, writable copy
of the original prepared snapshot. Keep the snapshot's file timestamps. Check that the printed commit matches the pinned
commit before making `build/gc-base` read-only and starting the worker. Discard the copy if installation fails.
The archive carries the Git commits and changed objects, report, Ninja state and hint files. The next check can relink
the game without recompiling the original sources. Local Podman, imports and verification do not need this transfer.

Keep the journal and its `.builds.sqlite` history together. The writer uses an adjacent `.writer.sqlite` lock.
Restart replays successful commits in order and checks the final revision and report digest.
The journal saves the decision and accepted patch together. Startup repairs a missing trailing history entry after a crash.
The dashboard reads the same build sequence as before. Each row records one attempt, so a job can appear more than once.
Pass `--from open.json` to the first batch to record the optional initial target count.

## Switch a persistent journal to the shared game

Use this once for a journal that ran with a separate measurement process.
Set `ENGINE_GAME` and `ENGINE_IMAGE` to the new prepared game and image.
The starting revision and baseline report must match the old game.
Supply a JSON array of review corrections in `verdicts.json`. Each entry has `job`, `verdict` and `why`.
Use `natural`, `nudge` or `unsure`. Use `[]` to keep every existing verdict.

While the old engine runs, take a snapshot and build a plan from its natural exact matches.

```sh
sqlite3 -readonly run.sqlite '.backup snapshot.sqlite'
node_modules/.bin/engine prepare-switch --db snapshot.sqlite --verdicts verdicts.json --out plan.json
```

Stop the old engine and its measurement process. Back up the journal and build history together.
Start the new engine on the original journal. This example keeps workers paused until the lead raises the count.

```sh
bun apps/engine/launch.ts run --db run.sqlite --verdicts verdicts.json --prepared plan.json --workers 0
```

The engine verifies the shared prefix of the plan, then builds the remaining patches in completion order.
It queues changed diffs for a fresh check and review. It gives each conflict or score regression one new attempt
with the earlier patch as text, leaving the checkout clean. It skips solved, reserved and already retried targets.
On later restarts, omit `--verdicts` and `--prepared`.

### Apply a later review audit

Use the same commands with a fresh backup and the updated verdicts file.
An audit can withdraw matches, shared repairs, code gains and code-right results. It never revives refused patches or earlier clues.
The engine replays accepted changes in publication order, including saved matches still in write-up.
A new nudge becomes a clue. Later patches that no longer fit stay out, with individual refusal reasons in the journal.
On a different parent, an ordinary match must pass the compiler gate again.
If the checker finds new frame parts, the engine queues the patch as an import for both readers.
A rejected frame vote needs a completed measurement before an earlier review can cover it.
On a different parent, a code-right result must pass the compiler gate and stock stack comparison again.
Its target must still improve without any loss elsewhere. The journal marks a failed replay as `code-right gate failed`.
On a different parent, a repair must pass the compiler gate again and keep three independent code gains or a repaired size or value.
An earlier gain can disappear when its prerequisite is withdrawn. The same limits on losses still apply.
The file can include `class`, `evidence` and `hint` in each verdict. Use `supported` or `plausible` with `natural`,
and `trick` with `nudge`. Only a nudge can have a hint.

Audit retries are off by default. Add `--requeue-nudges` to this run or a later persistent restart
to queue withdrawn nudges and dependent refusals once. Workers receive the reason, any hint and the old patch
as text. Already solved, reserved or retried targets stay out of the queue.

To reduce downtime, refresh the plan while the engine runs. Use a new backup and a new output path.

```sh
node_modules/.bin/engine prepare-switch --db newer.sqlite --verdicts audit.json --prepared plan.json --out newer.json
```

Pass `--prepared newer.json` with `--verdicts audit.json` at restart.
The engine checks the common prefix and measures later changes. Inspect any refusals in the plan
before restarting. A clean check in progress or a blocked game prevents the switch.
The previous build series stays in `before_switch`. Old verification results cannot cover the new game.

### Code right, stack open

A worker can publish an improvement below 100% when only the stack differs.
The worker's diff is a hint. A fresh checkout checks the same patch with `gc check`.
The builder runs `gc diff` from a private folder without the optional compiler port. This selects stock MWCC.
The score must agree, with no instruction, register or operand difference outside stack locations.
No other function can lose points, even from a frame change. Other functions may improve.

The private builder runs `gc check --parts` to test each change separately.
When removal breaks compilation, the compiler groups the change with the edits it needs, such as a declaration, definition and call.
It restores any edit that can stand alone and tests it separately.
Removing each unit must make instructions or registers worse in at least one function.
A frame movement, map change or unchanged code cannot qualify a unit.
An incomplete measurement blocks publication. The engine returns the file, line and hunk for unsupported parts.
Remove them and submit the revised patch for all checks again.
Both readers get the whole patch and a reminder that a stack argument gives no support here.
They examine scorer warnings closely. A warning alone cannot refuse a patch.

The shared build repeats the stock comparison. The journal records `check.code_right` and the build records `codeRight` with the target and its size.
The dashboard shows **Code right, stack open** under Gains. Its count and bytes cover distinct open targets in the current game.
The target stays open and the next worker starts with the published source. A later exact result removes it from that count.
Only functions that actually reach 100% add to the exact total, including other functions finished by the same patch.

### Better code, not finished

When coding ends below 100%, the engine checks the best saved patch before the write-up.
The compiler reports the target's code errors outside the stack frame in `code_errors_before` and `code_errors_after`.
It counts missing and extra instructions and wrong registers. Replacing one wrong immediate with another leaves the count unchanged.
The patch must remove at least three code errors, or at least half when fewer than six remain.
The linked score must also improve and stay below 100%.

The target must improve by code. Each part that compiles on its own must prove a code benefit under `gc check --parts`.
Edits that compile only together count as one part. A frame-only part or one without effect blocks the patch.
No other score can fall, including a frame score. The patch cannot lose a size, value or name.
Both judges read the complete patch with the same rules as a repair.
The shared build repeats the gate and stock MWCC comparison on the current parent.
A correction repeats these checks when it replays the patch.

The journal records `check.code_gain` and the build stores the integer code error counts in `codeGain.before` and `codeGain.after`.
The dashboard shows **Better code, not finished** and both counts. The target stays open.
The next worker sees the remaining count in history and starts from the improved text.

## Import outside patches

Supply a JSON array. Each entry has `symbol`, `unit`, `source`, `patch` (a Git diff) and `note` (the claim for review).
An import can also include `support` with up to 1,500 characters of outside evidence.

To use the shared text rule, set `ENGINE_TRIES_LOG` on the engine to the miner's append-only JSON Lines file.
Only the miner writes this file. Include every body it tried, even when the body did not compile.
An import can name a linker symbol or a source line with `"fact": "include/Example.h:42"`. Explain the fact in `support`.
The compiler looks it up. The import cannot supply the log or its path.

The engine saves the byte length and SHA-256 in the import event. It mounts that prefix read-only for the private check and shared build.
A retry, settlement or correction uses the original prefix. Appending lines is safe. A missing, shorter or changed log stops the check.
Without a configured log, new journals can run ordinary imports without the shared text rule. A named fact requires the log.
The engine passes it to `gc check --support` in the private import sandbox and saves it with the check.
The judge must verify the lead's claim in the tree. Workers cannot set this field.

An owner can approve a frame loss on a match or repair. Add this field to that import entry only.

```json
"allow": {"by":"Owner","words":"Accept this frame loss.","rows":[{"unit":"demo","function":"helper","to":99.9,"change":"frame"}]}
```

The engine records the decision and shows it to both judges. They still judge the code.
The private compiler must confirm a frame change and a score at least `to` minus 0.05 on the publication parent.
Corrections repeat that check. Clean verification checks the recorded evidence against the parent and the linked scores.
The function becomes available again. Status reports `lost` alongside `gained`.

An audit can remove a forced edit from a published patch without withdrawing the rest.
Use `cli.ts import` with the usual target, source, note and patch. Add only this field for an audit removal.

```json
"takeout": {"by":"audit","reason":"Remove an unnecessary temporary.","rows":[{"unit":"demo","function":"helper","from":100,"to":99.9}]}
```

Use an empty list when no function loses points. The private builder compiles the whole game and checks the current parent.
Only listed frame losses may pass. Both scores must be within 0.05 points of the listed scores.
The removal must preserve code, map sizes, values and names. Only audit removals skip the per-part check with `--no-parts`. They need no gain and call no judge.
The journal records the audit decision. Each affected function reopens with the reason in its history.

Add `"code_gain": true` to submit [better code below 100%](#better-code-not-finished). Use it alone, without a repair or approval.
Add `"code_right": true` to submit a saved patch under [code right](#code-right-stack-open).
Supply the target source and one patch per entry. Omit `repair`. Untagged partial imports do not enter this path.
Use `bun cli.ts import --from patches.json --db run.sqlite` from the engine directory.
For a queued import, read the job's check reasons in the journal. A batch import prints the rejected lines.

Use `"repair": true` for a shared header and its callers that improve the game while the target stays below 100%.
This import requires `support`. Supply the target's source or an edited header. The engine looks up the target unit in `objdiff.json`.
An import can also change only `.cpp` files if every change improves code or is an owner-approved frame loss.
A repaired size or value also proves a repair, without any gain in score and in any file: `gc check` passes, `sizes` or `values` has a row
with the state `repaired`, and nothing falls. See [the size in the linker map](gc/README.md#the-size-in-the-linker-map) and
[what a function uses](gc/README.md#what-a-function-uses). The target must still be below 100%, so name any unfinished function of the file.
The compiler report omits functions whose score stays the same, so inspect those edits when preparing the import.
The private check, facts kit and judge examine the whole patch. Three separate functions must improve by code.
Each vote needs a higher score, a code change and fewer code errors outside the stack frame. Copies of a template count once.
Restoring published history keeps the original votes. A changed parent requires fresh counts.
The scorer decides which falls the support permits. The shared build, correction and clean check enforce the same limits as for matches.
If the game moves after review, the publisher runs `gc check` on the new build.
It reuses the review only for the identical patch, with every reviewed code gain or every reviewed size and value still present.
No new or deeper fall is allowed. A code fall must cost at most 0.5 points and requires three independent new matches.
Otherwise the engine sends the patch back for a fresh check and review.
The engine compares code falls by unit and function. Both scores must agree within 0.05 points.
If a worker and a clean check disagree, the engine retries once only when the base changed.
A mismatch with the clean check counts as a failed measurement.
The journal counts a repair separately. Each function that reaches 100% counts in `gained`. The unfinished target remains available.
If the import finishes its own target, the engine reviews the whole patch as a normal match with its support and permitted falls.

For a mixed worker patch the engine tests the shared header in a separate job. No worker repair can lower a score.
A worker patch with a repaired size or value goes out whole, as one such job. The worker then goes on from the new base.
After a loss it adds one changed caller file at a time. After a compile error it adds the named callers,
or tries all caller files once if the error names none. The target file always stays private.
Each finish runs at most four new extraction checks and reuses earlier results on the same revision.
After publication the same worker continues with its remaining edits on the new game.

```sh
node_modules/.bin/engine import --from patches.json --workers 5
```

Every entry becomes a job with its source filename and note. It runs the real check, review and shared build without a worker conversation.
With a persistent engine on the same journal, the command queues the file and returns. Its worker count and review mode apply.
Use the same `--fake` setting. Up to four online imports can run together.
They share the lead's `per_file` limit with workers. It defaults to 1 and can go up to 3 through `set_workers`.
The persistent queue takes settled imports first, other imports second and worker targets last.
Within each group it prefers the least busy files. Batch mode keeps one worker per file.
Distinct patches for the same function wait for each other. The queue skips pending duplicates and targets that already match.
A nudge saves a clue. An unsure verdict saves a patch for inspection. A rejected import ends with the reason in its journal.
Only the reviewer contacts Token Gateway. For an offline test, use a separate journal and `--fake apps/engine/tests/nothing.json`.
This replaces review with a scripted natural verdict. Never mix that test journal with a live run.

To replay the 47 accepted patches of the first recording in random order, set `ENGINE_GAME` and `ENGINE_IMAGE`.
Use a copy of the recording and a new output path. The test uses 20 scripted CLI workers and the real compiler.

```sh
bun apps/engine/tests/replay-matches.ts recording.db proof.db
```

To measure concurrent matches in the same file, use up to 128 distinct targets in the import format.
Choose fewer than 20 files with several matches each. Use the same ordered input and prepared game for each limit.

```sh
bun apps/engine/tests/replay-files.ts matches.json two.sqlite 2
bun apps/engine/tests/replay-files.ts matches.json three.sqlite 3
```

These tests use the persistent queue with 20 slots, scripted CLIs and the real shared build.
`missed` counts saved patches that did not apply before checking. `submitted` counts jobs that reached integration.
`stale` counts first submissions after another job for that source file published a match on a newer revision.
`collisions` counts refusals among those first submissions. The list of all refusals includes any rechecks.

## Verify the shared game

```sh
node_modules/.bin/engine verify --db engine.sqlite
```

The command pins the last published version and reconstructs it in a disposable sandbox.
It removes `build/GMSJ01` there, runs `ninja -j 6`, and compares every function score and the code totals
with the recorded history. Workers and integrations can continue while it builds.

The engine runs this check automatically after a new match, at most once per hour.
It checks for new matches every 30 seconds and once at the end of a batch.
The `verification` table in `.builds.sqlite` stores the build number, revision, start time, duration and result.
A failed clean build or a score difference blocks new matches immediately.
An incomplete check retries after 30 seconds. Three consecutive incomplete checks block integration across restarts.
Inspect the recorded differences,
correct the cause and run `engine verify` again. Only an explicit successful check at the same or a later
version clears the block. Existing accepted patches stay in the history.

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
