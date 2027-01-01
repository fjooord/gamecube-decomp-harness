# Run the engine as lead

Use a prepared checkout on Linux. See [Prepare the game](README.md#prepare-the-game).
A live worker spends model tokens. Start one engine in the repository root on the host.
Use the same journal for the entire run.

```sh
ENGINE_GAME="$PWD/game" bun apps/engine/launch.ts run --db run.sqlite --workers 100
```

The engine waits when empty. Run it in a persistent terminal.
Restart with the same game and journal. Omit `--workers` on restart to keep the last setting, including zero.
Each worker starts from the latest accepted game. The engine publishes the whole-game report after each integration. Until the first report, `game.at` is null and the prepared baseline applies.
To change the prepared folder, follow [the switch procedure](README.md#switch-a-persistent-journal-to-the-shared-game).
Use an empty verdict list to keep all decisions. The baseline revision and report must match.

## Split model lanes

Use one engine process for mixed models. `ENGINE_LANES` is a JSON array with a model, capacity and default effort for each lane.
The engine assigns untagged targets to any lane with free capacity and saves the assignment on the target. A target with `model` set stays on that lane.
The total lane capacity cannot exceed 128. The worker effort applies only to the worker lane. The independent reviewers keep their configured model and effort.

```sh
ENGINE_LANES='[{"model":"gpt-6.3-astra","workers":30,"effort":"high"},{"model":"claude-opus-5-6","workers":20,"effort":"xhigh"}]' \
  ENGINE_GAME="$PWD/game" bun apps/engine/launch.ts run --db run.sqlite
```

The lead MCP has `set_lanes` for a live change. Use `set_workers` with `{"workers":0}` to drain active jobs while retaining the lane configuration.
Positive `set_workers` changes are rejected when lanes are configured. Use `set_lanes` instead.

## Choose the worker backend

The launcher uses private Daytona workers by default. It loads the SDK from the host's cloud sandbox skill and reads the credential from envsync.
Keep the key out of the shell environment, command line and guest. The model CLIs run on the host and need Token Gateway access.

Use a prepared checkout that matches the pinned private image. The builder sends later changes as an update bundle.
`ENGINE_IMAGE` selects the local Podman image for builds, imports and verification. Set `ENGINE_SANDBOX=podman` to run workers locally too.
Each local worker gets one CPU, 512 MiB of memory and a limit of 64 tasks.

The engine shares 100 Daytona slots across runs. A `sandbox-wait` event records a delay before the coding budget starts.
Daytona can stop a box after 30 idle minutes. The next command wakes it.
The engine deletes the box before write-up and sweeps this journal's boxes at startup and shutdown.
Daytona also schedules deletion 40 minutes after the last start or renewal by default. The worker renews this timer halfway through each interval. Allow up to two more minutes for collection.

## Recover boxes after a crash

Stop the engine first. Put the cloud sandbox skill's `scripts` directory on `PATH`.
From the journal directory, preview only this run's boxes. Substitute the journal filename if it differs.

```sh
run=$(sqlite3 -readonly run.sqlite 'SELECT run FROM sandbox_run WHERE id=1') &&
  test -n "$run" &&
  sandboxes sweep --label owner=gc-engine-worker --label run="$run"
```

Check the owner and run labels. To delete the listed boxes, repeat the command with `--yes` on the sweep line.
Confirm cleanup with `sandboxes list --label owner=gc-engine-worker --label run="$run"`.

## Connect the lead

For the lead thread, use this stdio MCP configuration. Replace `engine-host` and `/path/to/repo` with the SSH host and remote checkout.

```json
{
  "command": "ssh",
  "args": ["-T", "engine-host", "cd /path/to/repo && exec node_modules/.bin/engine lead --db run.sqlite"]
}
```

## Keep workers busy

1. Read `status`. Check `online`, `free`, `waiting`, faults and the last report time.
2. Sample `open_targets` with `{"filter":{"tried":"never","min":90,"sort":"nearest"},"limit":10}`. The queue prefers files with fewer workers.
3. Aim for one waiting target per worker. Add up to `free + workers - waiting` when positive. For example, use `add_targets` with `{"filter":{"tried":"never","min":90},"count":128}`. Broaden the score range if needed.
4. Call `wait` with the latest `cursor`, `low` set to half the worker count, and `minutes` within the client timeout. Recheck status on return. An empty waiting queue is a refill point, not a stop. Page `open_targets` and enqueue the next best open functions. Prefer targets supported by new evidence. If no new evidence exists, use the naive fallback described below with a fresh note. Set workers to zero only for an explicit operator pause, an unrecoverable engine or provider fault, or `open_targets.total == 0`.
5. Inspect faults and stalled jobs with `job`. A retry can pause all new starts. Use `stop_job` only for a specific blocked job. Use `remove_targets` for waiting work.

`open_targets` shows `code_errors` outside the stack frame for the last checked edit of that function.
It can include a refused edit. A missing measurement is `null`. The `wrong` estimate and sorting still use the shared game's score.

### Code right, stack open

A result that fixes the code can enter the shared game below 100%. Its target stays in `open_targets`.
`status.lastHour.scores.codeRight` counts these publications. The dashboard counts distinct targets still open and their bytes.
To try again, use `add_targets` with a new note about the remaining stack difference.
The next worker starts from the published text. Only new exact functions count in `gained`. The `lost` count tracks reopened matches after owner-approved imports.
Use [code-right imports](README.md#code-right-stack-open) to check a saved patch. Remove unsupported edits and submit the new diff.

### Better code, not finished

`status.lastHour.scores.codeGain` counts improvements that entered the game below 100%.
The next worker sees the last counts of code errors outside the stack frame and can improve that same function again.
Submit a [code gain](README.md#better-code-not-finished) with `"code_gain": true` to check a saved patch.
The target stays in `open_targets` and adds nothing to the exact count.

### When there are fewer files than workers

Read `status.per_file`. It starts at 1. Use `set_workers` with `{"workers":64,"per_file":2}` to allow two workers per file.
Choose 1, 2 or 3. Each function can have only one active job, including imports.
Changing only `workers` keeps the file limit. Both settings survive restart.
Lowering the limit lets active jobs finish. A later patch still has to pass the shared build.
Inspect `lastHour.latestRefused` for conflicts before increasing the limit again.

## Retry a missing second reading

Use `held` to find the original job. Check its latest retry before requesting another one.
For a supported or plausible first reading with complete evidence and no second reading, call
`retry_held_review` with `{"id":"JOB","reason":"The second reader timed out."}`.
The engine checks the edit on the current game. Both readers start fresh.
The hold stays open until the edit passes both reviews and integrates.
Use the audit process for disagreements or uncertain evidence.

## Settle held patches

`status.held` counts pending decisions. Use `held` to read the patches and both answers when available.
Call `settle_held` with `{"id":"JOB","decision":"accept","reason":"Explain the evidence here."}` for a fresh import on the current game.
Use `refuse` to reopen the target with the reason as a clue. A held patch earns no match.
Read the first page again after settling a batch because those jobs leave the list.

## Continuous target selection

The lead must continue selecting work after every drained round. One round ending, an empty queue, or a batch with no new evidence is not decompilation completion. Continue until the game's open-target count reaches zero or Ford explicitly pauses the run.

After each batch:

1. Read `status` and page `open_targets` again. A publication can change neighboring targets even when the batch report shows no obvious clue.
2. Prefer targets supported by a new fact, a changed mismatch, a resolved sibling, a review nudge, or another recorded lead. Read `job` and `follow_ups` before using a retry. A 100% test can still fail review.
3. If no new evidence exists, choose a naive fallback from the remaining open targets. Prefer an untouched target nearest to 100%, then the target with the largest `wrong` estimate, then the oldest open target. State that this is an exploratory fallback in the note. This keeps exploration moving without claiming that the note is evidence.
4. Never repeat the same idea with different wording. Use a new note, a new tool or a higher effort when retrying a function. Keep held patches held until their review policy allows a fresh reading.

Example for an evidence-led retry with `add_targets`:

```json
{"names":[{"unit":"demo","symbol":"update"}],"note":"The review rejected a forced register. The new compiler trace shows a spill before the call. Test a shorter variable lifetime.","budget_minutes":10}
```

Close resolved requests with `follow_ups` and their numeric `done` id.
Report exact functions and matched code today, hourly outcomes and tokens, capacity, queue depth, faults and open requests.
Count game gains only from the whole-game report. `lastHour.scores.search` counts exact matches integrated without a worker conversation.
Only Ford starts pull requests for game changes.
